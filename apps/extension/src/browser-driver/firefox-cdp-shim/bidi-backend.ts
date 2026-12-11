/**
 * Extension-side WebDriver BiDi backend bridge (R-11).
 *
 * Routes `bidi.send` RPC requests through the existing daemon WebSocket
 * transport (daemon owns the exclusive BiDi connection per 7.13 & AMO 4.2)
 * and subscribes to daemon-forwarded `bidi.event` frames.
 */

import type { Transport } from "@/transport/transport";
import type { ProtocolFrame, ResponseFrame } from "@/transport/types";
import { isResponseFrame } from "@/transport/types";

export interface BidiEventMessage {
  session_id: string;
  tab_id?: number;
  method: string;
  params: Record<string, unknown>;
}

export class FirefoxBidiBackend {
  private enhanced = false;
  private bidiMode: string | null = null;
  private readonly pending = new Map<
    string,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private readonly eventListeners = new Set<(event: BidiEventMessage) => void>();
  private readonly pressedKeysByTab = new Map<string, Set<string>>();
  private transportSub: { dispose(): void } | null = null;

  constructor(private readonly transport: Transport) {
    this.transportSub = transport.onMessage((frame: ProtocolFrame) => {
      this.onFrame(frame);
    });
  }

  isEnhanced(): boolean {
    return this.enhanced;
  }

  currentMode(): string | null {
    return this.bidiMode;
  }

  setEnhancedState(enhanced: boolean, bidiMode?: string | null): void {
    this.enhanced = enhanced;
    this.bidiMode = enhanced ? (bidiMode ?? "restart_remote_agent") : null;
  }

  onEvent(listener: (event: BidiEventMessage) => void): { dispose(): void } {
    this.eventListeners.add(listener);
    return {
      dispose: () => {
        this.eventListeners.delete(listener);
      },
    };
  }

  async send(
    sessionId: string,
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    const id = `bidi-${crypto.randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`BiDi command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.transport.send({
          id,
          method: "bidi.send",
          params: {
            session_id: sessionId,
            tab_id: tabId,
            method,
            params,
          },
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async dispatchTrustedMouse(
    sessionId: string,
    tabId: number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const type = String(params.type ?? "");
    const x = Math.round(Number(params.x) || 0);
    const y = Math.round(Number(params.y) || 0);
    const button = params.button === "right" ? 2 : params.button === "middle" ? 1 : 0;
    const modifiers = decodeModifierKeys(params.modifiers);

    if (type === "mouseWheel") {
      const wheelSteps: Array<Record<string, unknown>> = [
        {
          type: "scroll",
          x,
          y,
          deltaX: Math.round(Number(params.deltaX) || 0),
          deltaY: Math.round(Number(params.deltaY) || 0),
          duration: 0,
        },
      ];
      await this.send(sessionId, tabId, "input.performActions", {
        actions: withModifierSources(
          { type: "wheel", id: "bsk-wheel", actions: wheelSteps },
          modifiers,
        ),
      });
      return;
    }

    const pointerActions: Array<Record<string, unknown>> = [];
    if (type === "mouseMoved") {
      pointerActions.push({ type: "pointerMove", x, y, duration: 0 });
    } else if (type === "mousePressed") {
      pointerActions.push({ type: "pointerMove", x, y, duration: 0 });
      pointerActions.push({ type: "pointerDown", button });
    } else if (type === "mouseReleased") {
      pointerActions.push({ type: "pointerMove", x, y, duration: 0 });
      pointerActions.push({ type: "pointerUp", button });
    }
    if (pointerActions.length === 0) return;

    await this.send(sessionId, tabId, "input.performActions", {
      actions: withModifierSources(
        {
          type: "pointer",
          id: "bsk-mouse",
          parameters: { pointerType: "mouse" },
          actions: pointerActions,
        },
        modifiers,
      ),
    });
  }

  async dispatchTrustedKey(
    sessionId: string,
    tabId: number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const type = String(params.type ?? "");
    const key = mapCdpKeyToWebDriverKey(String(params.key ?? params.text ?? ""));
    if (!key) return;
    const modifiers = decodeModifierKeys(params.modifiers).filter((mod) => mod !== key);
    const bucketKey = `${sessionId}:${tabId}`;
    let pressed = this.pressedKeysByTab.get(bucketKey);

    const actions: Array<Record<string, unknown>> = [];
    if (type === "keyDown" || type === "rawKeyDown") {
      if (!pressed) {
        pressed = new Set<string>();
        this.pressedKeysByTab.set(bucketKey, pressed);
      }
      pressed.add(key);
      for (const mod of modifiers) {
        actions.push({ type: "keyDown", value: mod });
      }
      actions.push({ type: "keyDown", value: key });
    } else if (type === "keyUp") {
      if (pressed) {
        pressed.delete(key);
        if (pressed.size === 0) this.pressedKeysByTab.delete(bucketKey);
      }
      actions.push({ type: "keyUp", value: key });
      for (const mod of [...modifiers].reverse()) {
        actions.push({ type: "keyUp", value: mod });
      }
    } else if (type === "char") {
      // WebDriver BiDi `keyDown` already inserts printable characters and activates
      // Space/Tab; skip the CDP follow-up `char` step when `rawKeyDown` already fired
      // for this key so we never double-type.
      if (pressed?.has(key)) return;
      for (const mod of modifiers) {
        actions.push({ type: "keyDown", value: mod });
      }
      actions.push({ type: "keyDown", value: key }, { type: "keyUp", value: key });
      for (const mod of [...modifiers].reverse()) {
        actions.push({ type: "keyUp", value: mod });
      }
    }
    if (actions.length === 0) return;

    await this.send(sessionId, tabId, "input.performActions", {
      actions: [{ type: "key", id: "bsk-key", actions }],
    });
  }

  async dispatchTrustedInsertText(sessionId: string, tabId: number, text: string): Promise<void> {
    const actions: Array<Record<string, unknown>> = [];
    for (const ch of text) {
      actions.push({ type: "keyDown", value: ch }, { type: "keyUp", value: ch });
    }
    if (actions.length === 0) return;
    await this.send(sessionId, tabId, "input.performActions", {
      actions: [{ type: "key", id: "bsk-key", actions }],
    });
  }

  dispose(): void {
    this.transportSub?.dispose();
    this.transportSub = null;
    this.pressedKeysByTab.clear();
    for (const entry of this.pending.values()) {
      entry.reject(new Error("BiDi backend disposed"));
    }
    this.pending.clear();
  }

  private onFrame(frame: ProtocolFrame): void {
    if (isResponseFrame(frame)) {
      const resp = frame as ResponseFrame;
      const waiter = this.pending.get(resp.id);
      if (!waiter) return;
      this.pending.delete(resp.id);
      if ("error" in resp) {
        const err = new Error(resp.error.message) as Error & { rpcError?: unknown };
        err.rpcError = resp.error;
        waiter.reject(err);
      } else {
        const result =
          (resp.result as { result?: Record<string, unknown> } | undefined)?.result ?? {};
        waiter.resolve(result);
      }
      return;
    }

    if ("event" in frame && frame.event === "bidi.event") {
      const payload = frame.payload as BidiEventMessage | undefined;
      if (!payload) return;
      for (const listener of this.eventListeners) {
        try {
          listener(payload);
        } catch {
          // Ignore listener exceptions.
        }
      }
    }
  }
}

/** Map W3C WebDriver special key codepoints per WebDriver Classic / BiDi spec. */
function mapCdpKeyToWebDriverKey(key: string): string {
  const table: Record<string, string> = {
    Cancel: "\uE001",
    Help: "\uE002",
    Backspace: "\uE003",
    Tab: "\uE004",
    Clear: "\uE005",
    Return: "\uE006",
    Enter: "\uE007",
    Shift: "\uE008",
    Control: "\uE009",
    Alt: "\uE00A",
    Pause: "\uE00B",
    Escape: "\uE00C",
    Space: "\uE00D",
    " ": "\uE00D",
    PageUp: "\uE00E",
    PageDown: "\uE00F",
    End: "\uE010",
    Home: "\uE011",
    ArrowLeft: "\uE012",
    ArrowUp: "\uE013",
    ArrowRight: "\uE014",
    ArrowDown: "\uE015",
    Insert: "\uE016",
    Delete: "\uE017",
    F1: "\uE031",
    F2: "\uE032",
    F3: "\uE033",
    F4: "\uE034",
    F5: "\uE035",
    F6: "\uE036",
    F7: "\uE037",
    F8: "\uE038",
    F9: "\uE039",
    F10: "\uE03A",
    F11: "\uE03B",
    F12: "\uE03C",
    Meta: "\uE03D",
  };
  return table[key] ?? ([...key].length === 1 ? key : "");
}

/** Decode CDP modifier bitmask (1=Alt, 2=Control, 4=Meta, 8=Shift) into WebDriver key codepoints. */
function decodeModifierKeys(modifiers: unknown): string[] {
  const bits = Number(modifiers) || 0;
  const keys: string[] = [];
  if ((bits & 1) !== 0) keys.push("\uE00A"); // Alt
  if ((bits & 2) !== 0) keys.push("\uE009"); // Control
  if ((bits & 4) !== 0) keys.push("\uE03D"); // Meta
  if ((bits & 8) !== 0) keys.push("\uE008"); // Shift
  return keys;
}

/** Synchronize modifier keyDown/keyUp ticks around a pointer or wheel action source. */
function withModifierSources(
  source: {
    type: string;
    id: string;
    parameters?: Record<string, unknown>;
    actions: Array<Record<string, unknown>>;
  },
  modifiers: string[],
): Array<Record<string, unknown>> {
  if (modifiers.length === 0) return [source];
  const pause = () => ({ type: "pause", duration: 0 });
  const leadPauses = modifiers.map(pause);
  const trailPauses = modifiers.map(pause);
  const midPauses = source.actions.map(pause);
  const keyActions: Array<Record<string, unknown>> = [
    ...modifiers.map((value) => ({ type: "keyDown", value })),
    ...midPauses,
    ...[...modifiers].reverse().map((value) => ({ type: "keyUp", value })),
  ];
  return [
    { type: "key", id: "bsk-mod", actions: keyActions },
    { ...source, actions: [...leadPauses, ...source.actions, ...trailPauses] },
  ];
}

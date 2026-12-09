/**
 * D10 (Plan B) controlled-tab-only MAIN world dialog & console hooks (S-09).
 *
 * Strictly injected ONLY into BrowserSkill-controlled tabs (Agent Window tabs
 * and actively borrowed tabs) via `chrome.scripting.executeScript({ world: "MAIN",
 * injectImmediately: true })`. Restores original window functions when a tab is
 * returned or its session ends.
 */

export const BSK_HOOK_EVENT_TO_ISOLATED = "__bsk_ff_hook_event__";
export const BSK_HOOK_EVENT_FROM_ISOLATED = "__bsk_ff_hook_cmd__";
export const BSK_HOOK_BRIDGE_MSG = "bsk-ff-hook-bridge";

export interface HookDialogOpenedPayload {
  kind: "dialog_opened";
  dialogId: string;
  dialogType: "alert" | "confirm" | "prompt";
  message: string;
  defaultPrompt: string;
  url: string;
  timestamp: number;
}

export interface HookConsolePayload {
  kind: "console";
  entryKind: "console" | "exception" | "log";
  level: string;
  text: string;
  url?: string;
  line?: number;
  column?: number;
  timestamp: number;
}

export type HookBridgePayload = HookDialogOpenedPayload | HookConsolePayload;

/**
 * Self-contained function executed in the controlled tab's MAIN world via
 * `chrome.scripting.executeScript({ world: "MAIN", injectImmediately: true, func })`.
 * Zero remote code / zero eval.
 */
export function installMainWorldHooksInPage(
  eventToIsolated: string,
  eventFromIsolated: string,
): number {
  const scope = globalThis as unknown as {
    __bskFfHooks?: {
      startedAt: number;
      restore: () => void;
    };
  };
  if (scope.__bskFfHooks) {
    return scope.__bskFfHooks.startedAt;
  }

  const startedAt = Date.now();
  const origAlert = window.alert.bind(window);
  const origConfirm = window.confirm.bind(window);
  const origPrompt = window.prompt.bind(window);
  const origConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };

  let nextDialogSeq = 1;
  const emit = (detail: Record<string, unknown>) => {
    try {
      window.dispatchEvent(new CustomEvent(eventToIsolated, { detail }));
    } catch {
      // Ignore detached window.
    }
  };

  const formatArgs = (args: unknown[]): string =>
    args
      .map((a) => {
        if (typeof a === "string") return a;
        if (a instanceof Error) return a.stack || a.message || String(a);
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");

  // Note: JS alert/confirm/prompt are synchronous in web APIs. In pure extension
  // mode (without BiDi), we record the dialog synchronously, emit the event to
  // the extension, and return the safe default (false/null for confirm/prompt)
  // unless an explicit pre-configured decision was posted via eventFromIsolated.
  let pendingDecision: { accept: boolean; promptText?: string } | null = null;

  const onCommand = (evt: Event) => {
    const detail = (evt as CustomEvent<{ cmd?: string; accept?: boolean; promptText?: string }>)
      .detail;
    if (!detail) return;
    if (detail.cmd === "restore") {
      restore();
    } else if (detail.cmd === "next_dialog_decision") {
      pendingDecision = {
        accept: Boolean(detail.accept),
        promptText: detail.promptText,
      };
    }
  };
  window.addEventListener(eventFromIsolated, onCommand);

  const consumeDecision = () => {
    const d = pendingDecision;
    pendingDecision = null;
    return d;
  };

  window.alert = (message?: unknown): void => {
    const text = message === undefined ? "" : String(message);
    emit({
      kind: "dialog_opened",
      dialogId: `ff-dlg-${startedAt}-${nextDialogSeq++}`,
      dialogType: "alert",
      message: text,
      defaultPrompt: "",
      url: location.href,
      timestamp: Date.now(),
    });
    consumeDecision();
  };

  window.confirm = (message?: string): boolean => {
    const text = message === undefined ? "" : String(message);
    emit({
      kind: "dialog_opened",
      dialogId: `ff-dlg-${startedAt}-${nextDialogSeq++}`,
      dialogType: "confirm",
      message: text,
      defaultPrompt: "",
      url: location.href,
      timestamp: Date.now(),
    });
    const decision = consumeDecision();
    return decision ? decision.accept : false;
  };

  window.prompt = (message?: string, defaultValue?: string): string | null => {
    const text = message === undefined ? "" : String(message);
    const def = defaultValue === undefined ? "" : String(defaultValue);
    emit({
      kind: "dialog_opened",
      dialogId: `ff-dlg-${startedAt}-${nextDialogSeq++}`,
      dialogType: "prompt",
      message: text,
      defaultPrompt: def,
      url: location.href,
      timestamp: Date.now(),
    });
    const decision = consumeDecision();
    if (!decision || !decision.accept) return null;
    return decision.promptText ?? def;
  };

  const levels = ["log", "info", "warn", "error", "debug"] as const;
  for (const level of levels) {
    console[level] = (...args: unknown[]) => {
      emit({
        kind: "console",
        entryKind: "console",
        level: level === "log" ? "log" : level,
        text: formatArgs(args),
        url: location.href,
        timestamp: Date.now(),
      });
      origConsole[level](...args);
    };
  }

  const onError = (evt: ErrorEvent) => {
    emit({
      kind: "console",
      entryKind: "exception",
      level: "error",
      text: evt.message || String(evt.error ?? "Uncaught error"),
      url: evt.filename || location.href,
      line: evt.lineno || undefined,
      column: evt.colno || undefined,
      timestamp: Date.now(),
    });
  };
  const onRejection = (evt: PromiseRejectionEvent) => {
    const reason = evt.reason;
    const text =
      reason instanceof Error
        ? reason.stack || reason.message
        : `Unhandled rejection: ${String(reason)}`;
    emit({
      kind: "console",
      entryKind: "exception",
      level: "error",
      text,
      url: location.href,
      timestamp: Date.now(),
    });
  };
  const onCsp = (evt: SecurityPolicyViolationEvent) => {
    emit({
      kind: "console",
      entryKind: "log",
      level: "error",
      text: `CSP violation: ${evt.violatedDirective} blocked ${evt.blockedURI || "inline"}`,
      url: evt.sourceFile || location.href,
      line: evt.lineNumber || undefined,
      column: evt.columnNumber || undefined,
      timestamp: Date.now(),
    });
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("securitypolicyviolation", onCsp);

  const restore = () => {
    window.alert = origAlert;
    window.confirm = origConfirm;
    window.prompt = origPrompt;
    for (const level of levels) {
      console[level] = origConsole[level];
    }
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("securitypolicyviolation", onCsp);
    window.removeEventListener(eventFromIsolated, onCommand);
    delete scope.__bskFfHooks;
  };

  scope.__bskFfHooks = { startedAt, restore };
  return startedAt;
}

/**
 * Isolated-world bridge injected into controlled tabs to forward CustomEvents
 * from the MAIN world hook to the background event page via `chrome.runtime.sendMessage`.
 */
export function installIsolatedHookBridgeInPage(
  eventToIsolated: string,
  bridgeMsgType: string,
): void {
  const scope = globalThis as unknown as {
    __bskFfHookBridgeInstalled?: boolean;
    __bskFfHookBridgeRestore?: () => void;
  };
  if (scope.__bskFfHookBridgeInstalled) return;
  scope.__bskFfHookBridgeInstalled = true;
  const onEvent = (evt: Event) => {
    const detail = (evt as CustomEvent).detail;
    if (!detail) return;
    try {
      void chrome.runtime.sendMessage({ kind: bridgeMsgType, payload: detail }).catch(() => {});
    } catch {
      // Extension context invalidated.
    }
  };
  window.addEventListener(eventToIsolated, onEvent);
  scope.__bskFfHookBridgeRestore = () => {
    window.removeEventListener(eventToIsolated, onEvent);
    delete scope.__bskFfHookBridgeInstalled;
    delete scope.__bskFfHookBridgeRestore;
  };
}

const HOOK_INJECT_TIMEOUT_MS = 3_000;
const HOOK_RESTORE_TIMEOUT_MS = 2_000;

function raceHookTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export async function injectControlledTabHooks(
  tabId: number,
  frameIds?: number[],
): Promise<number> {
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  // Inject isolated bridge first so no early events are dropped.
  await raceHookTimeout(
    chrome.scripting.executeScript({
      target,
      world: "ISOLATED",
      injectImmediately: true,
      func: installIsolatedHookBridgeInPage,
      args: [BSK_HOOK_EVENT_TO_ISOLATED, BSK_HOOK_BRIDGE_MSG],
    } as chrome.scripting.ScriptInjection<[string, string], void>),
    HOOK_INJECT_TIMEOUT_MS,
    undefined,
  );
  const results = await raceHookTimeout(
    chrome.scripting.executeScript({
      target,
      world: "MAIN",
      injectImmediately: true,
      func: installMainWorldHooksInPage,
      args: [BSK_HOOK_EVENT_TO_ISOLATED, BSK_HOOK_EVENT_FROM_ISOLATED],
    } as chrome.scripting.ScriptInjection<[string, string], number>),
    HOOK_INJECT_TIMEOUT_MS,
    [],
  );
  const startedAt = results?.[0]?.result;
  return typeof startedAt === "number" ? startedAt : Date.now();
}

export async function restoreControlledTabHooks(tabId: number): Promise<void> {
  await Promise.all([
    raceHookTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        injectImmediately: true,
        func: (eventFromIsolated: string) => {
          window.dispatchEvent(new CustomEvent(eventFromIsolated, { detail: { cmd: "restore" } }));
        },
        args: [BSK_HOOK_EVENT_FROM_ISOLATED],
      }),
      HOOK_RESTORE_TIMEOUT_MS,
      undefined,
    ),
    raceHookTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "ISOLATED",
        injectImmediately: true,
        func: () => {
          const scope = globalThis as unknown as { __bskFfHookBridgeRestore?: () => void };
          scope.__bskFfHookBridgeRestore?.();
        },
      }),
      HOOK_RESTORE_TIMEOUT_MS,
      undefined,
    ),
  ]);
}

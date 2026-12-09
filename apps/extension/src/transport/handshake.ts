import { browserEngine, firefoxBrowserApi, isFirefoxRuntime } from "../lib/browser-runtime";
import {
  EXTENSION_CLIENT_ID,
  MIN_COMPATIBLE_PROTOCOL,
  PROTOCOL_VERSION,
} from "./generated/methods";
import { decodeHandshakeResult } from "./protocol";
import type { Transport } from "./transport";
import type {
  HandshakeParams,
  HandshakeResult,
  ProtocolFrame,
  RequestFrame,
  ResponseFrame,
  RpcError,
} from "./types";
import { isResponseFrame } from "./types";

export { MIN_COMPATIBLE_PROTOCOL, PROTOCOL_VERSION } from "./generated/methods";
/**
 * Extension semver, injected at build time from `package.json` via
 * Vite's `define` (see `wxt.config.ts` and `vitest.config.ts`).
 */
export const EXTENSION_VERSION: string =
  typeof __BSK_EXT_VERSION__ === "string" ? __BSK_EXT_VERSION__ : "0.0.0-unset";
/**
 * **Deprecated** — legacy app-semver floor for wire compat with old
 * daemons. New code sends `"0.0.0"`; compat decisions ignore this.
 */
export const MIN_COMPATIBLE_PEER = "0.0.0";
export const CLIENT_ID = EXTENSION_CLIENT_ID;

export interface BrowserMeta {
  name: string;
  version: string;
}

export interface HandshakeInput {
  auditEnabled?: boolean;
  instanceId: string;
  browser: BrowserMeta;
  label: string;
  engine?: "chromium" | "firefox";
  enhanced?: boolean;
  bidiMode?: string;
  /**
   * Used to make the handshake's RPC id stable in tests. Defaults to a
   * random short string.
   */
  rpcId?: string;
}

export interface HandshakeOutcome {
  params: HandshakeParams;
  result: HandshakeResult;
}

/** A daemon rejection retains its structured compatibility diagnostics. */
export class HandshakeRejectedError extends Error {
  readonly code: RpcError["code"];
  readonly data: RpcError["data"];

  constructor(error: RpcError) {
    super(`[handshake] daemon rejected handshake: ${error.code} — ${error.message}`);
    this.name = "HandshakeRejectedError";
    this.code = error.code;
    this.data = error.data;
  }
}

function ridToString(): string {
  return `hs-${Math.random().toString(36).slice(2, 10)}`;
}

/** Minimum compatible daemon protocol required by the current browser engine (D11). */
export function localMinCompatibleProtocol(engine = browserEngine()): string {
  return engine === "firefox" ? PROTOCOL_VERSION : MIN_COMPATIBLE_PROTOCOL;
}

/**
 * Send the mandatory first frame on a fresh connection: `system.handshake`.
 */
export function performHandshake(
  transport: Transport,
  input: HandshakeInput,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Runs synchronously before rejection handlers, so an immediate close cannot hide diagnostics. */
    onRejected?: (error: HandshakeRejectedError) => void;
  } = {},
): Promise<HandshakeOutcome> {
  const id = input.rpcId ?? ridToString();
  const engine = input.engine ?? browserEngine();
  // D11: Firefox extension requires daemon >= 0.5 (protocol 2.1); Chromium keeps floor 2.0.
  const minCompatibleProtocol = localMinCompatibleProtocol(engine);
  const params: HandshakeParams = {
    ...(input.auditEnabled !== undefined ? { audit_enabled: input.auditEnabled } : {}),
    ...(engine === "firefox" ? { engine } : {}),
    ...(input.enhanced !== undefined ? { enhanced: input.enhanced } : {}),
    ...(input.bidiMode !== undefined ? { bidi_mode: input.bidiMode } : {}),
    client: CLIENT_ID,
    version: EXTENSION_VERSION,
    protocol_version: PROTOCOL_VERSION,
    instance_id: input.instanceId,
    browser: input.browser,
    label: input.label,
    min_compatible_peer: MIN_COMPATIBLE_PEER,
    min_compatible_protocol: minCompatibleProtocol,
  };

  const req: RequestFrame = { id, method: "system.handshake", params };
  const timeoutMs = options.timeoutMs ?? 10_000;

  return new Promise<HandshakeOutcome>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      const err = new Error("[handshake] aborted because the connection changed");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("[handshake] timed out waiting for daemon response"));
    }, timeoutMs);

    const sub = transport.onMessage((msg: ProtocolFrame) => {
      if (!isResponseFor(msg, id)) return;
      cleanup();
      const r = msg as ResponseFrame;
      if ("error" in r) {
        const error = new HandshakeRejectedError(r.error);
        reject(error);
        options.onRejected?.(error);
        return;
      }
      try {
        resolve({ params, result: decodeHandshakeResult(r.result) });
      } catch (error) {
        reject(error);
      }
    });

    function cleanup() {
      clearTimeout(timer);
      sub.dispose();
      options.signal?.removeEventListener("abort", onAbort);
    }

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      transport.send(req);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function isResponseFor(msg: ProtocolFrame, id: string): boolean {
  return isResponseFrame(msg) && msg.id === id;
}

/**
 * Best-effort browser meta detection from `navigator.userAgent`.
 */
export function detectBrowserMeta(ua: string = navigator.userAgent): BrowserMeta {
  const probes: Array<[RegExp, string]> = [
    [/YaBrowser\/([0-9.]+)/, "yandex"],
    [/Edg\/([0-9.]+)/, "edge"],
    [/OPR\/([0-9.]+)/, "opera"],
    [/Brave\/([0-9.]+)/, "brave"],
    [/Arc\/([0-9.]+)/, "arc"],
    [/Firefox\/([0-9.]+)/, "firefox"],
    [/Chrome\/([0-9.]+)/, "chrome"],
  ];
  for (const [re, name] of probes) {
    const m = re.exec(ua);
    if (m) return { name, version: m[1] };
  }
  return { name: isFirefoxRuntime() ? "firefox" : "chromium", version: "unknown" };
}

/**
 * Prefer `browser.runtime.getBrowserInfo()` on Firefox for accurate version reporting
 * (including ESR and Developer Edition) and fall back to UA detection elsewhere.
 */
export async function detectBrowserMetaAsync(): Promise<BrowserMeta> {
  try {
    const info = await firefoxBrowserApi()?.runtime?.getBrowserInfo?.();
    if (info?.name && info?.version) {
      return {
        name: info.name.toLowerCase().includes("firefox") ? "firefox" : info.name.toLowerCase(),
        version: info.version,
      };
    }
  } catch {
    // Fall back to UA detection.
  }
  return detectBrowserMeta();
}

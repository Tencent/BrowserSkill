/**
 * Production WebExtension transport for `createFirefoxCdpShim`.
 *
 * Uses `webNavigation.getAllFrames` + `tabs.sendMessage(..., { frameId })`
 * with automatic on-demand `scripting.executeScript` recovery for newly
 * created or lazily loaded frames (V13b lesson: lazy iframes).
 */

import type { PageRuntime } from "./page-runtime";
import type { ShimMessage, ShimReply } from "./protocol";
import type { ShimFrame, ShimTransport } from "./shim";

export const FIREFOX_AGENT_SCRIPT_FILE = "content-scripts/firefox-agent.js";

function isMissingReceiverError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection") ||
    msg.includes("No matching message handler")
  );
}

const DEFAULT_INJECT_TIMEOUT_MS = 3_000;
const DEFAULT_FRAME_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_GET_FRAMES_TIMEOUT_MS = 5_000;
const CHILD_FRAME_IDS_TIMEOUT_MS = 3_000;

function withTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () =>
      finish(() => reject(signal?.reason ?? new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

export async function injectFirefoxAgentScript(
  tabId: number,
  frameIds?: number[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  options?.signal?.throwIfAborted();
  await withTimeoutAndAbort(
    chrome.scripting.executeScript({
      target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true },
      files: [FIREFOX_AGENT_SCRIPT_FILE],
      injectImmediately: true,
    }),
    options?.timeoutMs ?? DEFAULT_INJECT_TIMEOUT_MS,
    `Timed out injecting Firefox agent script into tab ${tabId}`,
    options?.signal,
  );
}

export function createExtensionShimTransport(tabId: number): ShimTransport {
  const callFrameWithTimeout = async <K extends keyof PageRuntime>(
    frameId: string,
    op: K,
    args: Parameters<PageRuntime[K]>,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_FRAME_CALL_TIMEOUT_MS,
  ): Promise<Awaited<ReturnType<PageRuntime[K]>>> => {
    signal?.throwIfAborted();
    const numericFrameId = Number(frameId);
    const payload: ShimMessage = { bskShim: 1, op, args };
    const send = () =>
      withTimeoutAndAbort(
        chrome.tabs.sendMessage<ShimMessage, ShimReply | undefined>(tabId, payload, {
          frameId: numericFrameId,
        }),
        timeoutMs,
        `Timed out calling Firefox content script (${String(op)}) in tab ${tabId} frame ${frameId}`,
        signal,
      );

    let reply: ShimReply | undefined;
    try {
      reply = await send();
    } catch (error) {
      if (signal?.aborted || !isMissingReceiverError(error)) throw error;
      await injectFirefoxAgentScript(tabId, [numericFrameId], { signal });
      reply = await send();
    }
    if (reply === undefined) {
      signal?.throwIfAborted();
      await injectFirefoxAgentScript(tabId, [numericFrameId], { signal });
      reply = await send();
    }
    if (!reply) {
      throw new Error(`No response from Firefox content script in tab ${tabId} frame ${frameId}`);
    }
    if ("error" in reply) {
      throw new Error(reply.error);
    }
    return reply.value as Awaited<ReturnType<PageRuntime[K]>>;
  };

  const callFrame: ShimTransport["call"] = (frameId, op, args, signal) =>
    callFrameWithTimeout(frameId, op, args, signal);

  return {
    async frames(signal?: AbortSignal): Promise<ShimFrame[]> {
      signal?.throwIfAborted();
      const raw =
        (await withTimeoutAndAbort(
          chrome.webNavigation.getAllFrames({ tabId }),
          DEFAULT_GET_FRAMES_TIMEOUT_MS,
          `Timed out querying Firefox frames in tab ${tabId}`,
          signal,
        )) ?? [];
      signal?.throwIfAborted();
      const sorted = [...raw].sort((a, b) => a.frameId - b.frameId);
      const list: ShimFrame[] = sorted.map((f) => ({
        frameId: String(f.frameId),
        ...(f.parentFrameId >= 0 ? { parentFrameId: String(f.parentFrameId) } : {}),
        url: f.url,
      }));
      // Query each parent frame's `window.frames` order via `browser.runtime.getFrameId`.
      const byParent = new Map<string, ShimFrame[]>();
      for (const f of list) {
        if (!f.parentFrameId) continue;
        const group = byParent.get(f.parentFrameId) ?? [];
        group.push(f);
        byParent.set(f.parentFrameId, group);
      }
      await Promise.all(
        [...byParent.entries()].map(async ([parentId, children]) => {
          try {
            const ordered = await callFrameWithTimeout(
              parentId,
              "childFrameIds",
              [],
              signal,
              CHILD_FRAME_IDS_TIMEOUT_MS,
            );
            for (const child of children) {
              const idx = ordered.indexOf(child.frameId);
              if (idx >= 0) child.childIndex = idx;
            }
          } catch (error) {
            if (signal?.aborted) throw error;
            // Unreachable parent frame; leave childIndex unset.
          }
        }),
      );
      return list;
    },
    call: callFrame,
  };
}

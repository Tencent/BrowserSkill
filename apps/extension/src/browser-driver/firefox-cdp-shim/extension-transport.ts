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

export async function injectFirefoxAgentScript(tabId: number, frameIds?: number[]): Promise<void> {
  await chrome.scripting.executeScript({
    target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true },
    files: [FIREFOX_AGENT_SCRIPT_FILE],
  });
}

export function createExtensionShimTransport(tabId: number): ShimTransport {
  const callFrame = async <K extends keyof PageRuntime>(
    frameId: string,
    op: K,
    args: Parameters<PageRuntime[K]>,
  ): Promise<Awaited<ReturnType<PageRuntime[K]>>> => {
    const numericFrameId = Number(frameId);
    const payload: ShimMessage = { bskShim: 1, op, args };
    const send = () =>
      chrome.tabs.sendMessage<ShimMessage, ShimReply | undefined>(tabId, payload, {
        frameId: numericFrameId,
      });

    let reply: ShimReply | undefined;
    try {
      reply = await send();
    } catch (error) {
      if (!isMissingReceiverError(error)) throw error;
      await injectFirefoxAgentScript(tabId, [numericFrameId]);
      reply = await send();
    }
    if (reply === undefined) {
      await injectFirefoxAgentScript(tabId, [numericFrameId]);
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

  return {
    async frames(): Promise<ShimFrame[]> {
      const raw = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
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
            const ordered = await callFrame(parentId, "childFrameIds", []);
            for (const child of children) {
              const idx = ordered.indexOf(child.frameId);
              if (idx >= 0) child.childIndex = idx;
            }
          } catch {
            // Unreachable parent frame; leave childIndex unset.
          }
        }),
      );
      return list;
    },
    call: callFrame,
  };
}

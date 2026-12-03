/** Click-only hit-test suppression; independent of screenshot visibility and hover bypass. */
export const INPUT_PASSTHROUGH = "bsk/input-passthrough";
export const INPUT_PASSTHROUGH_ATTR = "data-bsk-input-passthrough";
/** Bound orphaned click leases even if the background never sends end. */
export const INPUT_PASSTHROUGH_TTL_MS = 5_000;

export interface InputPassthroughMessage {
  type: typeof INPUT_PASSTHROUGH;
  phase: "begin" | "end";
  /** Identifies one click so cleanup after a lost ack cannot release another click. */
  id: string;
}

export interface InputPassthroughAck {
  type: typeof INPUT_PASSTHROUGH;
  ok: true;
}

export function isInputPassthroughMessage(message: unknown): message is InputPassthroughMessage {
  if (!message || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return (
    m.type === INPUT_PASSTHROUGH &&
    (m.phase === "begin" || m.phase === "end") &&
    typeof m.id === "string" &&
    m.id.length > 0
  );
}

export type InputPassthroughSendToTab = (
  tabId: number,
  message: InputPassthroughMessage,
) => Promise<unknown>;

// Self-contained (zero imports) because browser tests load this file as a data: ESM module.
export const sendInputPassthrough: InputPassthroughSendToTab = async (tabId, message) => {
  if (typeof chrome === "undefined" || typeof chrome.tabs?.sendMessage !== "function") {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    void pending?.catch?.(() => {});
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

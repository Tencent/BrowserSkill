import { sendTabMessageBounded } from "./runtime-content-scripts";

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

export const sendInputPassthrough: InputPassthroughSendToTab = (tabId, message) =>
  sendTabMessageBounded(tabId, message, 1_000, { frameId: 0 });

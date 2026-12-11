import { describe, expect, it } from "vitest";
import {
  CdpReadTimeoutError,
  READ_TIMEOUT_MS,
  RENDERER_READ_TIMEOUT,
} from "@/browser-driver/command-deadline";
import type { RpcError } from "@/transport/types";
import { cdpError, classifyCdpError } from "../errors";

const denied = "Cannot access a chrome-extension:// URL of different extension";

describe("CDP extension access errors", () => {
  it("classifies both Chrome Error instances and string failures", () => {
    for (const error of [new Error(denied), denied]) {
      expect(cdpError(error)).toEqual({
        code: "cdp_failed",
        message: denied,
        data: { reason: "cdp_extension_access_denied" },
      });
    }
  });

  it("preserves transfer outcome and cleanup instructions when CDP was denied", () => {
    const error: RpcError = {
      code: "cdp_failed",
      message: denied,
      data: {
        reason: "transfer_outcome_unknown",
        effect_state: "unknown",
        cleanup_state: "failed",
      },
    };
    expect(classifyCdpError(error)).toBe(error);
  });

  it("leaves other error codes and unrelated debugger failures unchanged", () => {
    for (const error of [
      { code: "permission_denied", message: denied },
      { code: "cdp_failed", message: "Another debugger is already attached" },
    ] satisfies RpcError[]) {
      expect(classifyCdpError(error)).toBe(error);
    }
  });

  it("preserves structured renderer_read_timeout metadata on CdpReadTimeoutError", () => {
    const deadline = new CdpReadTimeoutError("DOM.querySelectorAll", 4, READ_TIMEOUT_MS);
    expect(cdpError(deadline)).toEqual({
      code: "cdp_failed",
      message: deadline.message,
      data: {
        reason: RENDERER_READ_TIMEOUT,
        phase: "deadline",
        method: "DOM.querySelectorAll",
        process: "renderer",
      },
    });

    const blocked = CdpReadTimeoutError.stillPending("DOM.getDocument", 4);
    expect(cdpError(blocked)).toEqual({
      code: "cdp_failed",
      message: blocked.message,
      data: {
        reason: RENDERER_READ_TIMEOUT,
        phase: "blocked",
        method: "DOM.getDocument",
      },
    });
  });
});

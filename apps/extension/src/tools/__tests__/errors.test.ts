import { describe, expect, it } from "vitest";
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

  it("keeps specific recovery advice and ignores unrelated policy errors", () => {
    const message = "Host access is restricted by policy.";
    for (const error of [
      { code: "cdp_failed", message, data: { recovery: "Existing guidance" } },
      { code: "cdp_failed", message, data: { reason: "transfer_outcome_unknown" } },
      { code: "permission_denied", message },
      { code: "cdp_failed", message: "Network access is restricted by policy." },
      {
        code: "cdp_failed",
        message: JSON.stringify({
          code: -32000,
          message: "Network access is restricted by policy.",
        }),
      },
    ] satisfies RpcError[]) {
      expect(classifyCdpError(error)).toBe(error);
    }
  });

  it("adds host policy recovery guidance for plain-text and JSON-encoded debugger errors", () => {
    for (const message of [
      "Host access is restricted by policy.",
      "Host access is restricted by policy",
      JSON.stringify({ code: -32000, message: "Host access is restricted by policy." }),
      JSON.stringify({ code: -32000, message: "Host access is restricted by policy" }),
    ]) {
      expect(cdpError(new Error(message))).toMatchObject({
        code: "cdp_failed",
        message,
        data: { recovery: expect.stringContaining("debugger access") },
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
});

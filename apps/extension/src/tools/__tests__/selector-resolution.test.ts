import { describe, expect, it, vi } from "vitest";
import {
  CdpReadTimeoutError,
  READ_TIMEOUT_MS,
  RENDERER_READ_TIMEOUT,
} from "@/browser-driver/command-deadline";
import { resolveMainDocumentSelector } from "../selector-resolution";
import { createStubCdpRunner } from "../shared";

describe("resolveMainDocumentSelector error classification", () => {
  it("preserves renderer_read_timeout metadata when a root CDP read times out", async () => {
    const timeout = new CdpReadTimeoutError("DOM.querySelectorAll", 4, READ_TIMEOUT_MS);
    const cdp = createStubCdpRunner({
      send: vi.fn(async (_tabId: number, method: string) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        throw timeout;
      }) as never,
    });

    const result = await resolveMainDocumentSelector(cdp, 4, "button.submit", {
      toolName: "click",
      multiMatch: "reject",
    });

    expect(result).toEqual({
      code: "cdp_failed",
      message: timeout.message,
      data: {
        reason: RENDERER_READ_TIMEOUT,
        phase: "deadline",
        method: "DOM.querySelectorAll",
        process: "renderer",
      },
    });
  });

  it("preserves renderer_read_timeout metadata when child frame discovery fails on root", async () => {
    const blocked = CdpReadTimeoutError.stillPending("Page.getFrameTree", 4);
    const cdp = createStubCdpRunner({
      send: vi.fn(async (_tabId: number, method: string) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 0 };
        return {};
      }) as never,
      getFrameDocuments: vi.fn(async () => {
        throw blocked;
      }),
    });

    const result = await resolveMainDocumentSelector(cdp, 4, "button.submit", {
      toolName: "hover",
    });

    expect(result).toEqual({
      code: "cdp_failed",
      message: blocked.message,
      data: {
        reason: RENDERER_READ_TIMEOUT,
        phase: "blocked",
        method: "Page.getFrameTree",
      },
    });
  });

  it("classifies foreign extension access errors as cdp_extension_access_denied", async () => {
    const denied = "Cannot access a chrome-extension:// URL of different extension";
    const cdp = createStubCdpRunner({
      send: vi.fn(async () => {
        throw new Error(denied);
      }) as never,
    });

    const result = await resolveMainDocumentSelector(cdp, 4, "button.submit", {
      toolName: "click",
    });

    expect(result).toEqual({
      code: "cdp_failed",
      message: denied,
      data: { reason: "cdp_extension_access_denied" },
    });
  });
});

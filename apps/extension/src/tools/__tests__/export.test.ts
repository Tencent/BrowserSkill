import { describe, expect, it, vi } from "vitest";
import { CAPTURE_SUPPRESS, type CaptureSuppressMessage } from "@/lib/capture-suppress-bridge";
import { SessionManager } from "@/session-manager/manager";
import { createStubCdpRunner } from "@/tools/shared";
import { handlePdf, handleSnapshotMhtml } from "../export";

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  return {
    create: vi.fn(async () => {
      const id = ids[i++];
      if (id === undefined) throw new Error("ran out of fake ids");
      return { windowId: id, initialTabIds: [] };
    }),
    remove: vi.fn(async () => {}),
    ensureActiveTab: vi.fn(async () => 42),
  };
}

function makeTabsApi(tabs: Array<{ id: number; windowId: number; active: boolean; url: string }>) {
  return {
    get: vi.fn(async (tabId: number) => {
      const found = tabs.find((t) => t.id === tabId);
      if (!found) throw new Error(`no tab ${tabId}`);
      return found as chrome.tabs.Tab;
    }),
    query: vi.fn(
      async (q: chrome.tabs.QueryInfo) =>
        tabs.filter(
          (t) =>
            (q.windowId === undefined || t.windowId === q.windowId) &&
            (q.active === undefined || t.active === q.active),
        ) as chrome.tabs.Tab[],
    ),
  };
}

describe("handlePdf (tool.pdf)", () => {
  it("calls Page.printToPDF with default portrait/no-background and returns decoded byte_size", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const { sessionId } = await manager.start("s-pdf-1");
    const tabsApi = makeTabsApi([
      { id: 42, windowId: 100, active: true, url: "https://example.com/report" },
    ]);
    // "%PDF-1.4\n" is 9 bytes -> base64 "JVBERi0xLjQK" (12 chars, 0 padding -> 9 bytes)
    const sampleBase64 = "JVBERi0xLjQK";
    const cdpCalls: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
    const cdp = createStubCdpRunner({
      send: vi.fn(async (tabId, method, params) => {
        cdpCalls.push({ tabId, method, params: (params ?? {}) as Record<string, unknown> });
        return { data: sampleBase64 };
      }),
    });
    const overlayPhases: string[] = [];
    const sendToTab = vi.fn(async (_tabId: number, msg: CaptureSuppressMessage) => {
      if (msg.type === CAPTURE_SUPPRESS) overlayPhases.push(msg.phase);
    });

    const result = await handlePdf(manager, { session_id: sessionId }, { cdp, tabsApi, sendToTab });

    expect(result).toEqual({
      pdf_base64: sampleBase64,
      byte_size: 9,
      tab_id: 42,
    });
    expect(cdpCalls).toEqual([
      {
        tabId: 42,
        method: "Page.printToPDF",
        params: {
          landscape: false,
          printBackground: false,
          transferMode: "ReturnAsBase64",
        },
      },
    ]);
    expect(overlayPhases).toEqual(["begin", "end"]);
  });

  it("maps A4 and Letter paper presets, landscape, and background flags", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const { sessionId } = await manager.start("s-pdf-1");
    const tabsApi = makeTabsApi([
      { id: 42, windowId: 100, active: true, url: "https://example.com/invoice" },
    ]);
    const recorded: Array<Record<string, unknown>> = [];
    // "%PDF-1.4" (8 bytes) -> base64 "JVBERi0xLjQ=" (12 chars, 1 '=' padding -> 8 bytes)
    const cdp = createStubCdpRunner({
      send: vi.fn(async (_tabId, _method, params) => {
        recorded.push((params ?? {}) as Record<string, unknown>);
        return { data: "JVBERi0xLjQ=" };
      }),
    });

    const a4Result = await handlePdf(
      manager,
      { session_id: sessionId, paper: "A4", landscape: true, background: true },
      { cdp, tabsApi },
    );
    expect(a4Result).toEqual({
      pdf_base64: "JVBERi0xLjQ=",
      byte_size: 8,
      tab_id: 42,
    });

    await handlePdf(
      manager,
      { session_id: sessionId, paper: "Letter", landscape: false, background: true },
      { cdp, tabsApi },
    );

    expect(recorded).toEqual([
      {
        paperWidth: 8.27,
        paperHeight: 11.69,
        landscape: true,
        printBackground: true,
        transferMode: "ReturnAsBase64",
      },
      {
        paperWidth: 8.5,
        paperHeight: 11,
        landscape: false,
        printBackground: true,
        transferMode: "ReturnAsBase64",
      },
    ]);
  });

  it("maps unsupported Page.printToPDF browser rejections to unsupported error code", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const { sessionId } = await manager.start("s-pdf-1");
    const tabsApi = makeTabsApi([
      { id: 42, windowId: 100, active: true, url: "https://example.com/" },
    ]);
    const cdp = createStubCdpRunner({
      send: vi.fn(async () => {
        throw new Error("PrintToPDF is not implemented");
      }),
    });

    const result = await handlePdf(manager, { session_id: sessionId }, { cdp, tabsApi });
    expect(result).toMatchObject({
      code: "unsupported",
    });
    expect("message" in result && result.message).toContain("Page.printToPDF");
  });

  it("returns cdp_failed when Page.printToPDF returns empty data or fails", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const { sessionId } = await manager.start("s-pdf-1");
    const tabsApi = makeTabsApi([
      { id: 42, windowId: 100, active: true, url: "https://example.com/" },
    ]);

    const emptyCdp = createStubCdpRunner({
      send: vi.fn(async () => ({ data: "" })),
    });
    const emptyRes = await handlePdf(
      manager,
      { session_id: sessionId },
      { cdp: emptyCdp, tabsApi },
    );
    expect(emptyRes).toEqual({
      code: "cdp_failed",
      message: "Page.printToPDF returned no data",
    });

    const failCdp = createStubCdpRunner({
      send: vi.fn(async () => {
        throw new Error("Printing failed");
      }),
    });
    const failRes = await handlePdf(manager, { session_id: sessionId }, { cdp: failCdp, tabsApi });
    expect(failRes).toEqual({
      code: "cdp_failed",
      message: "Printing failed",
    });
  });

  it("returns cancelled when aborted before dispatch and not_found for unknown session", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const tabsApi = makeTabsApi([]);
    const cdp = createStubCdpRunner({ send: vi.fn(async () => ({})) });

    const controller = new AbortController();
    controller.abort();
    expect(
      await handlePdf(manager, { session_id: "missing" }, { cdp, tabsApi }, controller.signal),
    ).toEqual({ code: "cancelled", message: "pdf aborted" });

    const missing = await handlePdf(manager, { session_id: "missing" }, { cdp, tabsApi });
    expect(missing).toMatchObject({ code: "not_found" });
  });
});

describe("handleSnapshotMhtml (tool.snapshot_mhtml)", () => {
  it("calls Page.captureSnapshot({ format: 'mhtml' }) and returns UTF-8 byte_size", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([200]) });
    const { sessionId } = await manager.start("s-mhtml-1");
    const tabsApi = makeTabsApi([
      { id: 77, windowId: 200, active: true, url: "https://example.com/archive" },
    ]);
    const mhtml = "From: <Saved by Blink>\r\nSubject: Merhaba dünya\r\n\r\n<html></html>";
    const expectedBytes = new TextEncoder().encode(mhtml).length;
    const cdpCalls: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
    const cdp = createStubCdpRunner({
      send: vi.fn(async (tabId, method, params) => {
        cdpCalls.push({ tabId, method, params: (params ?? {}) as Record<string, unknown> });
        return { data: mhtml };
      }),
    });
    const overlayPhases: string[] = [];
    const sendToTab = vi.fn(async (_tabId: number, msg: CaptureSuppressMessage) => {
      if (msg.type === CAPTURE_SUPPRESS) overlayPhases.push(msg.phase);
    });

    const result = await handleSnapshotMhtml(
      manager,
      { session_id: sessionId },
      { cdp, tabsApi, sendToTab },
    );

    expect(result).toEqual({
      data: mhtml,
      byte_size: expectedBytes,
      tab_id: 77,
    });
    expect(cdpCalls).toEqual([
      {
        tabId: 77,
        method: "Page.captureSnapshot",
        params: { format: "mhtml" },
      },
    ]);
    expect(overlayPhases).toEqual(["begin", "end"]);
  });

  it("handles empty response, unsupported error, generic CDP failure, and abort", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([200]) });
    const { sessionId } = await manager.start("s-mhtml-1");
    const tabsApi = makeTabsApi([
      { id: 77, windowId: 200, active: true, url: "https://example.com/archive" },
    ]);

    const emptyCdp = createStubCdpRunner({ send: vi.fn(async () => ({})) });
    expect(
      await handleSnapshotMhtml(manager, { session_id: sessionId }, { cdp: emptyCdp, tabsApi }),
    ).toEqual({
      code: "cdp_failed",
      message: "Page.captureSnapshot returned no data",
    });

    const unsupportedCdp = createStubCdpRunner({
      send: vi.fn(async () => {
        throw new Error("'Page.captureSnapshot' wasn't found");
      }),
    });
    expect(
      await handleSnapshotMhtml(
        manager,
        { session_id: sessionId },
        { cdp: unsupportedCdp, tabsApi },
      ),
    ).toMatchObject({ code: "unsupported" });

    const failCdp = createStubCdpRunner({
      send: vi.fn(async () => {
        throw new Error("Target closed");
      }),
    });
    expect(
      await handleSnapshotMhtml(manager, { session_id: sessionId }, { cdp: failCdp, tabsApi }),
    ).toEqual({
      code: "cdp_failed",
      message: "Target closed",
    });

    const controller = new AbortController();
    controller.abort();
    expect(
      await handleSnapshotMhtml(
        manager,
        { session_id: sessionId },
        { cdp: failCdp, tabsApi },
        controller.signal,
      ),
    ).toEqual({ code: "cancelled", message: "snapshot_mhtml aborted" });
  });
});

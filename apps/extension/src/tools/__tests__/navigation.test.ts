import { describe, expect, it, vi } from "vitest";
import { rootEventSource, type TabEventSource } from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import {
  eventLoaderIsRelevant,
  handleNavigate,
  handleNavigateBack,
  handleNavigateForward,
  handleReload,
  lifecycleAlreadyReached,
  lifecycleMeetsOrExceeds,
  probeMainFrameReadyState,
  shouldTrustReadyStateProbe,
} from "../navigation";

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  return {
    create: vi.fn(async () => {
      const id = ids[i++];
      if (id === undefined) throw new Error("ran out of fake ids");
      return { windowId: id, initialTabIds: [] };
    }),
    remove: vi.fn(async () => {}),
    ensureActiveTab: vi.fn(async () => 1),
  };
}

interface EventListener {
  (source: TabEventSource, method: string, params: unknown): void;
}

/**
 * Fake CDP runner that lets the test fire arbitrary lifecycle events
 * after collecting all the `send` calls. Returns `{cdp, fireLifecycle}`
 * so the test scripts the sequence: kick off navigate → fire load
 * event → assert resolution.
 */
function makeFakeCdp(opts?: {
  navigateFrameId?: string;
  navigateLoaderId?: string;
  initialUrl?: string;
  finalUrl?: string;
  historyEntries?: Array<{ id: number; url: string }>;
  historyIndex?: number;
  fireLifecycleDuringNavigate?: string;
  fireLifecycleDuringNavigateFrameId?: string;
  fireLifecycleDuringReload?: string;
  fireLifecycleDuringNavigateLoaderId?: string;
  beforeLoaderId?: string;
  readyState?: string;
  readyStateSequence?: string[];
  /** Make the readyState probe's `Runtime.evaluate` throw (returns null). */
  evaluateThrows?: boolean;
}) {
  const readyStates = opts?.readyStateSequence ?? (opts?.readyState ? [opts.readyState] : []);
  let readyStateIdx = 0;
  const nextReadyState = () => {
    if (readyStates.length === 0) return "loading";
    const value = readyStates[Math.min(readyStateIdx, readyStates.length - 1)];
    if (readyStateIdx < readyStates.length - 1) readyStateIdx += 1;
    return value;
  };
  const events: EventListener[] = [];
  const sent: Array<{ tabId: number; method: string; params?: object }> = [];
  const methodHandlers: Record<string, (tabId: number, params?: object) => object> = {
    "Page.enable": () => ({}),
    "Network.enable": () => ({}),
    "Page.setLifecycleEventsEnabled": () => ({}),
    "Page.navigate": () => {
      if (opts?.fireLifecycleDuringNavigate) {
        const payload = {
          name: opts.fireLifecycleDuringNavigate,
          frameId: opts.fireLifecycleDuringNavigateFrameId ?? opts.navigateFrameId ?? "frame-1",
          loaderId:
            opts.fireLifecycleDuringNavigateLoaderId ?? opts.navigateLoaderId ?? "loader-after",
        };
        for (const listener of [...events]) {
          listener(rootEventSource(4), "Page.lifecycleEvent", payload);
        }
      }
      return {
        frameId: opts?.navigateFrameId ?? "frame-1",
        loaderId: opts?.navigateLoaderId ?? "loader-after",
      };
    },
    "Page.reload": () => {
      if (opts?.fireLifecycleDuringReload) {
        const payload = {
          name: opts.fireLifecycleDuringReload,
          frameId: opts.navigateFrameId ?? "frame-1",
          loaderId: opts.navigateLoaderId ?? "loader-after",
        };
        for (const listener of [...events]) {
          listener(rootEventSource(4), "Page.lifecycleEvent", payload);
        }
      }
      return {};
    },
    "Runtime.evaluate": () => {
      if (opts?.evaluateThrows) throw new Error("Cannot execute in a destroyed execution context");
      return { result: { value: nextReadyState() } };
    },
    "Page.getNavigationHistory": () => ({
      currentIndex: opts?.historyIndex ?? 1,
      entries: opts?.historyEntries ?? [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    }),
    "Page.navigateToHistoryEntry": () => ({}),
    "Page.getFrameTree": () => ({
      frameTree: {
        frame: {
          id: opts?.navigateFrameId ?? "frame-1",
          loaderId: opts?.beforeLoaderId ?? "loader-before",
        },
      },
    }),
  };

  const sendImpl = async (tabId: number, method: string, params?: object) => {
    sent.push({ tabId, method, params });
    const handler = methodHandlers[method];
    if (handler) return handler(tabId, params);
    throw new Error(`unexpected CDP call ${method}`);
  };
  const send = vi.fn(sendImpl);
  const cdp: CdpRunner = createStubCdpRunner({
    send: send as unknown as <T = unknown>(
      tabId: number,
      method: string,
      params?: object,
    ) => Promise<T>,
    trackSessionTab: vi.fn(),
    onEvent: vi.fn((_tabId: number, handler: EventListener) => {
      events.push(handler);
      return {
        dispose: () => {
          const idx = events.indexOf(handler);
          if (idx >= 0) events.splice(idx, 1);
        },
      };
    }),
  });
  const tabsApi = {
    get: vi.fn(
      async (tabId: number) =>
        ({
          id: tabId,
          windowId: 100,
          active: true,
          url: opts?.finalUrl ?? opts?.initialUrl ?? "https://example.com/",
        }) as chrome.tabs.Tab,
    ),
    query: vi.fn(async () => [
      {
        id: 4,
        windowId: 100,
        active: true,
        url: opts?.initialUrl ?? "https://example.com/",
      } as chrome.tabs.Tab,
    ]),
  };
  return {
    cdp,
    tabsApi,
    sent,
    fireLifecycle(
      name: string,
      frameId = opts?.navigateFrameId ?? "frame-1",
      loaderId = opts?.navigateLoaderId ?? "loader-after",
    ) {
      const payload = { name, frameId, loaderId };
      for (const listener of [...events])
        listener(rootEventSource(4), "Page.lifecycleEvent", payload);
    },
    fireFrameNavigated(
      frameId = opts?.navigateFrameId ?? "frame-1",
      loaderId = opts?.navigateLoaderId ?? "loader-after",
      type?: string,
    ) {
      const payload = {
        frame: { id: frameId, loaderId, url: opts?.finalUrl ?? "https://example.com/" },
        ...(type ? { type } : {}),
      };
      for (const listener of [...events])
        listener(rootEventSource(4), "Page.frameNavigated", payload);
    },
    listeners: events,
  };
}

describe("probeMainFrameReadyState", () => {
  it("evaluates on the default context without enabling Runtime", async () => {
    const send = vi.fn(async (_tabId: number, method: string) => {
      if (method === "Runtime.evaluate") return { result: { value: "complete" } };
      throw new Error(`unexpected CDP call ${method}`);
    });
    const cdp = { send } as unknown as CdpRunner;

    await expect(probeMainFrameReadyState(cdp, 4)).resolves.toBe("complete");
    expect(send.mock.calls.map(([, method]) => method)).toEqual(["Runtime.evaluate"]);
  });
});

describe("lifecycleAlreadyReached", () => {
  it("maps document.readyState to CDP lifecycle phases", () => {
    expect(lifecycleAlreadyReached("loading", "load")).toBe(false);
    expect(lifecycleAlreadyReached("loading", "DOMContentLoaded")).toBe(false);
    expect(lifecycleAlreadyReached("loading", "commit")).toBe(true);
    expect(lifecycleAlreadyReached("interactive", "DOMContentLoaded")).toBe(true);
    expect(lifecycleAlreadyReached("interactive", "load")).toBe(false);
    expect(lifecycleAlreadyReached("complete", "load")).toBe(true);
    expect(lifecycleAlreadyReached("complete", "networkIdle")).toBe(false);
  });
});

describe("lifecycleMeetsOrExceeds", () => {
  it("treats later lifecycle phases as satisfying an earlier wait_until", () => {
    expect(lifecycleMeetsOrExceeds("load", "DOMContentLoaded")).toBe(true);
    expect(lifecycleMeetsOrExceeds("DOMContentLoaded", "load")).toBe(false);
    expect(lifecycleMeetsOrExceeds("networkIdle", "load")).toBe(true);
  });

  it("does not treat paint events as satisfying load", () => {
    expect(lifecycleMeetsOrExceeds("firstPaint", "load")).toBe(false);
    expect(lifecycleMeetsOrExceeds("firstContentfulPaint", "load")).toBe(false);
  });
});

describe("eventLoaderIsRelevant", () => {
  it("rejects events from the pre-navigation loader", () => {
    expect(eventLoaderIsRelevant("loader-before", { beforeLoaderId: "loader-before" })).toBe(false);
    expect(
      eventLoaderIsRelevant("loader-after", {
        beforeLoaderId: "loader-before",
        loaderId: "loader-after",
      }),
    ).toBe(true);
  });
});

describe("shouldTrustReadyStateProbe", () => {
  it("rejects after-navigation complete→complete with no lifecycle events", () => {
    expect(
      shouldTrustReadyStateProbe("complete", "load", {
        mode: "after-navigation",
        beforeReadyState: "complete",
        sawRelevantLifecycle: false,
      }),
    ).toBe(false);
  });

  it("allows after-navigation probe when lifecycle events were observed", () => {
    expect(
      shouldTrustReadyStateProbe("complete", "load", {
        mode: "after-navigation",
        beforeReadyState: "complete",
        sawRelevantLifecycle: true,
      }),
    ).toBe(true);
  });
});

describe("handleNavigate", () => {
  it.each([
    "Page.enable",
    "Page.navigate",
  ])("explains a policy denial during %s without retrying", async (blocked) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const { cdp, tabsApi } = makeFakeCdp();
    const send = cdp.send;
    const calls: string[] = [];
    cdp.send = (async (tabId, method, params) => {
      calls.push(method);
      if (method === blocked) throw new Error("Host access is restricted by policy.");
      return send(tabId, method, params);
    }) as CdpRunner["send"];
    const result = await handleNavigate(
      sm,
      { session_id: "aa11", url: "https://example.com/" },
      { cdp, tabsApi },
    );
    expect(result).toMatchObject({
      code: "cdp_failed",
      message: "Host access is restricted by policy.",
      data: { recovery: expect.stringContaining("debugger access") },
    });
    expect(calls.filter((method) => method === blocked)).toHaveLength(1);
    if (blocked === "Page.enable") expect(calls).not.toContain("Page.navigate");
  });

  it("waits for the beforeunload decision when Page.navigate reports ERR_ABORTED before the close event", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const original = fake.cdp.send;
    fake.cdp.send = vi.fn(async (tabId, method, params) => {
      if (method === "Page.navigate") {
        for (const listener of [...fake.listeners])
          listener(rootEventSource(tabId), "Page.javascriptDialogOpening", {
            type: "beforeunload",
          });
        return { frameId: "frame-1", errorText: "net::ERR_ABORTED" };
      }
      return original(tabId, method, params);
    }) as CdpRunner["send"];
    let finished = false;
    const navigation = handleNavigate(
      sm,
      { session_id: "aa11", url: "https://example.com/leave" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    ).then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() =>
      expect(fake.cdp.send).toHaveBeenCalledWith(
        4,
        "Page.navigate",
        expect.anything(),
        expect.any(AbortSignal),
      ),
    );
    expect(finished).toBe(false);
    for (const listener of [...fake.listeners])
      listener(rootEventSource(4), "Page.javascriptDialogClosed", { result: false });
    expect(await navigation).toMatchObject({
      code: "cancelled",
      message: expect.stringContaining("page was kept"),
    });
    expect(fake.listeners).toHaveLength(0);
  });

  it("defaults wait_until to load and resolves on the load lifecycle", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ finalUrl: "https://example.com/landing" });
    const navP = handleNavigate(
      sm,
      { session_id: "aa11", url: "https://example.com/landing" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    // Wait for Page.navigate to register the listener.
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tab_id).toBe(4);
    expect(res.url).toBe("https://example.com/landing");
    expect(res.final_url).toBe("https://example.com/landing");
    expect(res.reached).toBe("load");
    // Listener cleaned up after success.
    expect(fake.listeners.length).toBe(0);
  });

  it("registers lifecycle listeners before Page.navigate is sent", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      finalUrl: "https://example.com/fast",
      fireLifecycleDuringNavigate: "load",
    });
    const res = await handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/fast",
        wait_until: "load",
        timeout_ms: 20,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("does not treat early subframe lifecycle as direct navigate completion", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      fireLifecycleDuringNavigate: "load",
      fireLifecycleDuringNavigateFrameId: "child-frame",
      navigateLoaderId: "loader-after",
    });
    const res = await handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 20,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
    expect(res.error_text).toMatch(/timed out/);
    expect(fake.listeners.length).toBe(0);
  });

  it("does not complete navigate on stale loader lifecycle with readyState complete", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      readyState: "complete",
      beforeLoaderId: "loader-before",
      navigateLoaderId: "loader-after",
      fireLifecycleDuringNavigate: "load",
      fireLifecycleDuringNavigateLoaderId: "loader-before",
    });
    const res = await handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 20,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
  });

  it("ignores stale loader lifecycle and accepts the new navigation loader", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      beforeLoaderId: "loader-before",
      navigateLoaderId: "loader-after",
      fireLifecycleDuringNavigate: "load",
      fireLifecycleDuringNavigateLoaderId: "loader-before",
    });
    const navP = handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 1_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load", "frame-1", "loader-after");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
  });

  it("returns reached=timeout when no matching lifecycle fires", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const navP = handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 20,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    // Fire an earlier lifecycle so the handler can record "last reached"
    // but still time out before `load`.
    fake.fireLifecycle("commit");
    fake.fireLifecycle("DOMContentLoaded");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
    expect(res.error_text).toMatch(/timed out/);
    // No leftover listener after timeout.
    expect(fake.listeners.length).toBe(0);
  });

  it("aborts when the AbortSignal is fired", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const abort = new AbortController();
    const navP = handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 5_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    const res = await navP;
    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.listeners.length).toBe(0);
  });

  it("resolves wait_until=domcontentloaded when only load fires during navigate", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      fireLifecycleDuringNavigate: "load",
    });
    const res = await handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "domcontentloaded",
        timeout_ms: 1_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("domcontentloaded");
  });

  it("treats Page.frameNavigated as wait_until=commit", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const navP = handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "commit",
        timeout_ms: 1_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    await new Promise((r) => setTimeout(r, 5));
    fake.fireFrameNavigated();
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("commit");
    expect(fake.listeners.length).toBe(0);
  });

  it("resolves wait_until=commit from Page.frameNavigated when the readyState probe fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    // Cross-origin-style navigation: the readyState probe can't read the
    // (already destroyed) old execution context, so commit must come from
    // the Page.frameNavigated event. Before the fix this timed out because
    // the handler dropped the frame's loaderId and the loader guard then
    // rejected the event.
    const fake = makeFakeCdp({ evaluateThrows: true });
    const navP = handleNavigate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "commit",
        timeout_ms: 1_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    await new Promise((r) => setTimeout(r, 5));
    fake.fireFrameNavigated("frame-1", "loader-after");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("commit");
    expect(fake.listeners.length).toBe(0);
  });
});

describe("handleNavigateBack / Forward", () => {
  it("navigates to the previous history entry", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      historyIndex: 1,
      historyEntries: [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    });
    const navP = handleNavigateBack(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const navigateCall = fake.sent.find((c) => c.method === "Page.navigateToHistoryEntry");
    expect(navigateCall?.params).toEqual({ entryId: 11 });
    expect(res.previous_url).toBe("https://b.example/");
  });

  it.each([
    "commit",
    "domcontentloaded",
    "load",
  ] as const)("completes back at %s when Chrome restores the entry from the back/forward cache", async (waitUntil) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", finalUrl: "https://a.example/" });
    const navP = handleNavigateBack(
      sm,
      { session_id: "aa11", wait_until: waitUntil, timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    // A restored document reports only paint/idle phases, never a new load.
    fake.fireFrameNavigated("frame-1", "loader-restored", "BackForwardCacheRestore");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toMatchObject({ reached: waitUntil, final_url: "https://a.example/" });
    expect(fake.listeners.length).toBe(0);
  });

  it("re-enables lifecycle replay and waits for networkidle after a back/forward-cache restore", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete" });
    const navP = handleNavigateBack(
      sm,
      { session_id: "aa11", wait_until: "networkidle", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    const enablesBeforeRestore = fake.sent.filter(
      (c) => c.method === "Page.setLifecycleEventsEnabled",
    ).length;
    fake.fireFrameNavigated("frame-1", "loader-restored", "BackForwardCacheRestore");
    await new Promise((r) => setTimeout(r, 20));
    expect(
      fake.sent.filter((c) => c.method === "Page.setLifecycleEventsEnabled").length,
    ).toBeGreaterThan(enablesBeforeRestore);
    expect(fake.listeners.length).toBe(1);
    fake.fireLifecycle("networkIdle", "frame-1", "loader-restored");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("networkidle");
  });

  it("does not treat an ordinary commit as a completed history load", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete" });
    const res = await (async () => {
      const navP = handleNavigateBack(
        sm,
        { session_id: "aa11", wait_until: "load", timeout_ms: 60 },
        { cdp: fake.cdp, tabsApi: fake.tabsApi },
      );
      await new Promise((r) => setTimeout(r, 5));
      fake.fireFrameNavigated("frame-1", "loader-after", "Navigation");
      return navP;
    })();
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
  });

  it("returns invalid_params when there is no previous history", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ historyIndex: 0 });
    const res = await handleNavigateBack(
      sm,
      { session_id: "aa11" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params", message: /no previous/i });
  });

  it("navigateForward advances by +1 history entry", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      historyIndex: 0,
      historyEntries: [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    });
    const navP = handleNavigateForward(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const navigateCall = fake.sent.find((c) => c.method === "Page.navigateToHistoryEntry");
    expect(navigateCall?.params).toEqual({ entryId: 12 });
  });

  it("navigateForward returns invalid_params at the head of the history", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      historyIndex: 1,
      historyEntries: [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    });
    const res = await handleNavigateForward(
      sm,
      { session_id: "aa11" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params", message: /no forward/i });
  });
});

describe("handleReload", () => {
  it("resolves when reload finishes before the waiter runs (lifecycle during reload)", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      readyState: "complete",
      beforeLoaderId: "loader-before",
      navigateLoaderId: "loader-after",
      fireLifecycleDuringReload: "load",
    });
    const res = await handleReload(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("resolves via readyState probe when reload settles without lifecycle events", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyStateSequence: ["loading", "complete"] });
    const res = await handleReload(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("issues Page.reload with ignoreCache=false by default", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const navP = handleReload(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    const res = await navP;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const reloadCall = fake.sent.find((c) => c.method === "Page.reload");
    expect(reloadCall?.params).toEqual({ ignoreCache: false });
    expect(res.reached).toBe("load");
  });

  it("hard=true sets ignoreCache", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const navP = handleReload(
      sm,
      { session_id: "aa11", hard: true, wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    await navP;
    const reloadCall = fake.sent.find((c) => c.method === "Page.reload");
    expect(reloadCall?.params).toEqual({ ignoreCache: true });
  });
});

it.each([
  "load",
  "networkidle",
] as const)("follows client document succession for %s instead of the initial loader", async (phase) => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await manager.start("aa11");
  const fake = makeFakeCdp();
  let settled = false;
  const work = handleNavigate(
    manager,
    { session_id: "aa11", url: "https://example.com/", wait_until: phase },
    { cdp: fake.cdp, tabsApi: fake.tabsApi },
  ).then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => expect(fake.sent.some((s) => s.method === "Page.navigate")).toBe(true));
  fake.fireFrameNavigated();
  for (const listener of [...fake.listeners])
    listener(rootEventSource(4), "Page.frameRequestedNavigation", {
      frameId: "frame-1",
      disposition: "currentTab",
    });
  fake.fireLifecycle(phase === "load" ? "load" : "networkIdle");
  await Promise.resolve();
  expect(settled).toBe(false);
  fake.fireFrameNavigated("frame-1", "second-loader");
  fake.fireLifecycle(phase === "load" ? "load" : "networkIdle", "frame-1", "loader-after");
  await Promise.resolve();
  expect(settled).toBe(false);
  fake.fireLifecycle(phase === "load" ? "load" : "networkIdle", "frame-1", "second-loader");
  expect(await work).toMatchObject({ reached: phase });
  expect(fake.listeners).toHaveLength(0);
});

it("does not overwrite a successor observed before Page.navigate resolves with its initial loader", async () => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await manager.start("aa11");
  const fake = makeFakeCdp();
  const send = fake.cdp.send.bind(fake.cdp);
  fake.cdp.send = (async (tabId, method, params) => {
    const result = await send(tabId, method, params);
    if (method === "Page.navigate") {
      fake.fireFrameNavigated();
      for (const listener of [...fake.listeners])
        listener(rootEventSource(4), "Page.frameRequestedNavigation", {
          frameId: "frame-1",
          disposition: "currentTab",
        });
      fake.fireLifecycle("load");
      expect(fake.listeners.length).toBeGreaterThan(0);
      fake.fireFrameNavigated("frame-1", "second-loader");
      fake.fireLifecycle("load", "frame-1", "second-loader");
    }
    return result;
  }) as CdpRunner["send"];
  expect(
    await handleNavigate(
      manager,
      { session_id: "aa11", url: "https://example.com/", timeout_ms: 100 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    ),
  ).toMatchObject({ reached: "load" });
  expect(fake.listeners).toHaveLength(0);
});

it.each([
  false,
  true,
])("resumes a cancelled successor without retiring the current loader (request=%s)", async (networkRequest) => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await manager.start("aa11");
  const fake = makeFakeCdp();
  const send = fake.cdp.send.bind(fake.cdp);
  let current = "loader-before";
  fake.cdp.send = (async (tabId, method, params) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "frame-1", loaderId: current } } };
    return send(tabId, method, params);
  }) as CdpRunner["send"];
  const fire = (method: string, params: Record<string, unknown>) => {
    for (const listener of [...fake.listeners]) listener(rootEventSource(4), method, params);
  };
  let settled = false;
  const work = handleNavigate(
    manager,
    { session_id: "aa11", url: "https://example.com/", wait_until: "load", timeout_ms: 1000 },
    { cdp: fake.cdp, tabsApi: fake.tabsApi },
  ).then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => expect(fake.sent.some((s) => s.method === "Page.navigate")).toBe(true));
  current = "loader-after";
  fake.fireFrameNavigated();
  fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
  if (networkRequest)
    fire("Network.requestWillBeSent", {
      frameId: "frame-1",
      type: "Document",
      loaderId: "attempt-loader",
      requestId: "attempt",
    });
  fake.fireLifecycle("load");
  if (networkRequest) {
    await Promise.resolve();
    expect(settled).toBe(false);
    fire("Network.loadingFailed", {
      requestId: "attempt",
      canceled: true,
      errorText: "net::ERR_ABORTED",
    });
  }
  expect(await work).toMatchObject({ reached: "load" });
  expect(fake.listeners).toHaveLength(0);
});

it.each([
  ["domcontentloaded", "DOMContentLoaded"],
  ["load", "load"],
  ["networkidle", "networkIdle"],
] as const)("preserves buffered %s through unrelated lifecycle events and cancellation", async (phase, lifecycle) => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await manager.start("aa11");
  const fake = makeFakeCdp();
  const send = fake.cdp.send.bind(fake.cdp);
  let current = "loader-before";
  fake.cdp.send = (async (tabId, method, params) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "frame-1", loaderId: current } } };
    return send(tabId, method, params);
  }) as CdpRunner["send"];
  const fire = (method: string, params: Record<string, unknown>) => {
    for (const listener of [...fake.listeners]) listener(rootEventSource(4), method, params);
  };
  let settled = false;
  const work = handleNavigate(
    manager,
    { session_id: "aa11", url: "https://example.com/", wait_until: phase, timeout_ms: 1000 },
    { cdp: fake.cdp, tabsApi: fake.tabsApi },
  ).then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => expect(fake.sent.some((s) => s.method === "Page.navigate")).toBe(true));
  current = "loader-after";
  fake.fireFrameNavigated();
  fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
  fire("Network.requestWillBeSent", {
    frameId: "frame-1",
    type: "Document",
    loaderId: "attempt-loader",
    requestId: "attempt",
  });
  fake.fireLifecycle(lifecycle);
  for (const name of ["networkAlmostIdle", "firstMeaningfulPaint", "InteractiveTime"])
    fake.fireLifecycle(name);
  await Promise.resolve();
  expect(settled).toBe(false);
  fire("Network.loadingFailed", {
    requestId: "attempt",
    canceled: true,
    errorText: "net::ERR_ABORTED",
  });
  expect(await work).toMatchObject({ reached: phase });
  expect(fake.listeners).toHaveLength(0);
});

it.each([
  ["load", "DOMContentLoaded", "load"],
  ["networkidle", "load", "networkIdle"],
] as const)("does not reuse a predecessor's buffered %s after the successor commits", async (phase, earlierLifecycle, lifecycle) => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await manager.start("aa11");
  const fake = makeFakeCdp();
  const send = fake.cdp.send.bind(fake.cdp);
  let current = "loader-before";
  let frameReads = 0;
  fake.cdp.send = (async (tabId, method, params) => {
    if (method === "Page.getFrameTree") {
      frameReads += 1;
      return { frameTree: { frame: { id: "frame-1", loaderId: current } } };
    }
    return send(tabId, method, params);
  }) as CdpRunner["send"];
  const fire = (method: string, params: Record<string, unknown>) => {
    for (const listener of [...fake.listeners]) listener(rootEventSource(4), method, params);
  };
  const begin = (loaderId: string) => {
    fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
    fire("Network.requestWillBeSent", {
      frameId: "frame-1",
      type: "Document",
      loaderId,
      requestId: loaderId,
    });
  };
  let settled = false;
  const work = handleNavigate(
    manager,
    { session_id: "aa11", url: "https://example.com/", wait_until: phase, timeout_ms: 1000 },
    { cdp: fake.cdp, tabsApi: fake.tabsApi },
  ).then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() => expect(fake.sent.some((s) => s.method === "Page.navigate")).toBe(true));
  current = "loader-after";
  fake.fireFrameNavigated();
  begin("second-loader");
  fake.fireLifecycle(lifecycle);
  fake.fireLifecycle("firstMeaningfulPaint");

  current = "second-loader";
  fake.fireFrameNavigated("frame-1", current);
  begin("third-loader");
  fake.fireLifecycle(earlierLifecycle, "frame-1", current);
  fake.fireLifecycle("firstMeaningfulPaint", "frame-1", current);
  const beforeCancellation = frameReads;
  fire("Network.loadingFailed", {
    requestId: "third-loader",
    canceled: true,
    errorText: "net::ERR_ABORTED",
  });
  await vi.waitFor(() => expect(frameReads).toBeGreaterThan(beforeCancellation));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);

  fake.fireLifecycle(lifecycle, "frame-1", "loader-after");
  await Promise.resolve();
  expect(settled).toBe(false);
  fake.fireLifecycle(lifecycle, "frame-1", current);
  expect(await work).toMatchObject({ reached: phase });
  expect(fake.listeners).toHaveLength(0);
});

describe("beforeunload dismissal handling across sibling navigation commands", () => {
  it.each([
    ["navigate", handleNavigate, "Page.navigate", 1],
    ["navigate_back", handleNavigateBack, "Page.navigateToHistoryEntry", 1],
    ["navigate_forward", handleNavigateForward, "Page.navigateToHistoryEntry", 0],
    ["reload", handleReload, "Page.reload", 1],
  ] as const)("returns user_cancelled with effect_state=none instead of cdp_failed when %s is blocked and dismissed by beforeunload", async (label, handler, cdpMethod, historyIndex) => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await manager.start("aa11");
    const fake = makeFakeCdp({
      historyIndex,
      historyEntries: [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    });
    const baseSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = (async (tabId, method, params) => {
      if (method === cdpMethod) {
        for (const listener of [...fake.listeners]) {
          listener(rootEventSource(4), "Page.javascriptDialogOpening", {
            type: "beforeunload",
            message: "Unsaved changes",
          });
          listener(rootEventSource(4), "Page.javascriptDialogClosed", { result: false });
        }
        throw new Error("Navigation interrupted by beforeunload");
      }
      return baseSend(tabId, method, params);
    }) as CdpRunner["send"];

    const res =
      label === "navigate"
        ? await handleNavigate(
            manager,
            { session_id: "aa11", url: "https://next.example/", timeout_ms: 500 },
            { cdp: fake.cdp, tabsApi: fake.tabsApi },
          )
        : await (handler as typeof handleReload)(
            manager,
            { session_id: "aa11", timeout_ms: 500 },
            { cdp: fake.cdp, tabsApi: fake.tabsApi },
          );
    expect(res).toMatchObject({
      code: "cancelled",
      data: { reason: "user_cancelled", effect_state: "none" },
    });
    expect(fake.listeners).toHaveLength(0);
  });

  it.each([
    ["navigate", handleNavigate, "Page.navigate", 1],
    ["navigate_back", handleNavigateBack, "Page.navigateToHistoryEntry", 1],
    ["navigate_forward", handleNavigateForward, "Page.navigateToHistoryEntry", 0],
    ["reload", handleReload, "Page.reload", 1],
  ] as const)("returns user_cancelled with effect_state=none when %s command resolves but beforeunload dialog is dismissed afterwards", async (label, handler, cdpMethod, historyIndex) => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await manager.start("aa11");
    const fake = makeFakeCdp({
      historyIndex,
      historyEntries: [
        { id: 11, url: "https://a.example/" },
        { id: 12, url: "https://b.example/" },
      ],
    });
    const baseSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = (async (tabId, method, params) => {
      const result = await baseSend(tabId, method, params);
      if (method === cdpMethod) {
        queueMicrotask(() => {
          for (const listener of [...fake.listeners]) {
            listener(rootEventSource(4), "Page.javascriptDialogOpening", {
              type: "beforeunload",
              message: "Unsaved changes",
            });
            listener(rootEventSource(4), "Page.javascriptDialogClosed", { result: false });
          }
        });
      }
      return result;
    }) as CdpRunner["send"];

    const res =
      label === "navigate"
        ? await handleNavigate(
            manager,
            { session_id: "aa11", url: "https://next.example/", timeout_ms: 500 },
            { cdp: fake.cdp, tabsApi: fake.tabsApi },
          )
        : await (handler as typeof handleReload)(
            manager,
            { session_id: "aa11", timeout_ms: 500 },
            { cdp: fake.cdp, tabsApi: fake.tabsApi },
          );
    expect(res).toMatchObject({
      code: "cancelled",
      data: { reason: "user_cancelled", effect_state: "none" },
    });
    expect(fake.listeners).toHaveLength(0);
  });

  it("aborts handleNavigate immediately when AbortSignal fires during preflight", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await manager.start("aa11");
    const fake = makeFakeCdp();
    const baseSend = fake.cdp.send.bind(fake.cdp);
    let forwardedSignal: AbortSignal | undefined;
    fake.cdp.send = (async (tabId, method, params, signal) => {
      if (method === "Page.enable") {
        forwardedSignal = signal;
        return await new Promise<never>(() => {});
      }
      return baseSend(tabId, method, params, signal);
    }) as CdpRunner["send"];

    const abort = new AbortController();
    const pending = handleNavigate(
      manager,
      {
        session_id: "aa11",
        url: "https://example.com/",
        wait_until: "load",
        timeout_ms: 5_000,
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    await vi.waitFor(() => expect(forwardedSignal).toBeDefined());
    expect(forwardedSignal?.aborted).toBe(false);
    abort.abort();
    expect(forwardedSignal?.aborted).toBe(true);
    const res = await pending;
    expect(res).toMatchObject({ code: "cancelled" });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFrameDocumentInfo,
  rootEventSource,
  StaleFrameHandleError,
  type TabEventSource,
} from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { handleWaitForElement, handleWaitForNavigation, satisfiesState } from "../waits";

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

function makeFakeCdp(
  opts: {
    windowId?: number;
    mainFrameId?: string;
    readyState?: string | null;
    /** Main document `loaderId` reported by `Page.getFrameTree`. */
    loaderId?: string;
    /**
     * Extra method handlers, consulted before the built-ins. `wait_for`
     * probes call `DOM.*` / `Runtime.callFunctionOn`, none of which the
     * built-in set below covers.
     */
    handlers?: Record<string, (params: unknown) => unknown>;
  } = {},
) {
  const events: EventListener[] = [];
  const sent: Array<{ tabId: number; method: string; params?: object }> = [];
  const sendImpl = async (tabId: number, method: string, params?: object) => {
    sent.push({ tabId, method, params });
    const extra = opts.handlers?.[method];
    if (extra) return extra(params);
    if (method === "Page.enable") return {};
    if (method === "Page.setLifecycleEventsEnabled") return {};
    if (method === "Page.getFrameTree") {
      return {
        frameTree: { frame: { id: opts.mainFrameId ?? "frame-1", loaderId: opts.loaderId } },
      };
    }
    if (method === "Runtime.evaluate") {
      if (opts.readyState === null) {
        throw new Error("probe failed");
      }
      return { result: { value: opts.readyState ?? "loading" } };
    }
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
  const windowId = opts.windowId ?? 100;
  const tabsApi = {
    get: vi.fn(async (tabId: number) => ({ id: tabId, windowId, active: true }) as chrome.tabs.Tab),
    query: vi.fn(async () => [{ id: 4, windowId, active: true } as chrome.tabs.Tab]),
  };
  return {
    cdp,
    tabsApi,
    sent,
    fireLifecycle(
      name: string,
      tabId = 4,
      frameId = opts.mainFrameId ?? "frame-1",
      loaderId = "loader-1",
    ) {
      const payload = { name, frameId, loaderId };
      for (const listener of [...events])
        listener(rootEventSource(tabId), "Page.lifecycleEvent", payload);
    },
    fire(method: string, params: unknown, tabId = 4) {
      for (const listener of [...events]) listener(rootEventSource(tabId), method, params);
    },
    /** Simulate the browser committing a new main document. */
    commit(loaderId: string, readyState: string, type = "Navigation") {
      opts.loaderId = loaderId;
      opts.readyState = readyState;
      const frame = { id: opts.mainFrameId ?? "frame-1", loaderId };
      for (const listener of [...events])
        listener(rootEventSource(4), "Page.frameNavigated", { frame, type });
    },
    listeners: events,
  };
}

/** A session whose `@e1` ref points at backendNodeId 555 on tab 4. */
async function sessionWithRef() {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  const ctx = await manager.start("aa11");
  ctx.refStore.set("e1", 555, { tabId: 4 });
  return manager;
}

/** Probe replies: `DOM.resolveNode` succeeds, `callFunctionOn` reports `state`. */
function probeHandlers(state: { attached: boolean; visible: boolean }) {
  return {
    "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
    "Runtime.callFunctionOn": () => ({ result: { value: state } }),
  };
}

describe("handleWaitForNavigation", () => {
  it("resolves after the start grace when a settled page does not navigate", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-1" });
    const started = Date.now();
    const res = await handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 30 },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(fake.listeners.length).toBe(0);
  });

  it("follows a navigation that starts during the grace instead of the settled page", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-old" });
    let done = false;
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 30 },
    ).finally(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
    // Late lifecycle of the document being replaced must not satisfy the wait.
    fake.fireLifecycle("networkIdle", 4, "frame-1", "loader-old");
    await new Promise((r) => setTimeout(r, 60));
    expect(done).toBe(false);
    fake.commit("loader-new", "loading");
    fake.fireLifecycle("DOMContentLoaded", 4, "frame-1", "loader-new");
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    fake.fireLifecycle("load", 4, "frame-1", "loader-new");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("follows a navigation that commits while the baseline frame is being read", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => {
      releaseTree = resolve;
    });
    const state = { loaderId: "loader-old", readyState: "complete" };
    const fake = makeFakeCdp({
      handlers: {
        "Page.getFrameTree": async () => {
          await treeGate;
          return { frameTree: { frame: { id: "frame-1", loaderId: state.loaderId } } };
        },
        "Runtime.evaluate": () => ({ result: { value: state.readyState } }),
      },
    });
    let done = false;
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 20 },
    ).finally(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameStartedLoading", { frameId: "frame-1" });
    state.loaderId = "loader-new";
    state.readyState = "loading";
    fake.fire("Page.frameNavigated", { frame: { id: "frame-1", loaderId: "loader-new" } });
    releaseTree();
    await new Promise((r) => setTimeout(r, 60));
    expect(done).toBe(false);
    fake.fireLifecycle("load", 4, "frame-1", "loader-new");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
  });

  it("does not accept the old document while the browser reports a pending navigation", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-old" });
    fake.tabsApi.get = vi.fn(
      async () =>
        ({
          id: 4,
          windowId: 100,
          active: true,
          pendingUrl: "https://next.test/",
        }) as chrome.tabs.Tab,
    );
    const res = await handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 80 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 10 },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
  });

  it("accepts a committed successor that is already complete, such as a bfcache restore", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-old" });
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 1_000 },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameStartedLoading", { frameId: "frame-1" });
    fake.commit("loader-restored", "complete", "BackForwardCacheRestore");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
  });

  it("returns to the settled page when a started navigation never commits", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-1" });
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 20 },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameStartedLoading", { frameId: "frame-1" });
    fake.fire("Page.frameStoppedLoading", { frameId: "frame-1" });
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
  });

  it("resolves a same-document navigation without waiting for the grace", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-1" });
    const started = Date.now();
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 2_000 },
    );
    await new Promise((r) => setTimeout(r, 5));
    // Chromium wraps same-document navigations in frameStartedNavigating/frameStartedLoading.
    fake.fire("Page.frameStartedNavigating", {
      frameId: "frame-1",
      navigationType: "historySameDocument",
    });
    fake.fire("Page.frameStartedLoading", { frameId: "frame-1" });
    fake.fire("Page.navigatedWithinDocument", { frameId: "frame-1", url: "https://x.test/#b" });
    fake.fire("Page.frameStoppedLoading", { frameId: "frame-1" });
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("does not time out on a settled page when timeout_ms is within the start grace", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-1" });
    const res = await handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 40 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("follows a client redirect started by an intermediate committed page", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete", loaderId: "loader-a" });
    let done = false;
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 30 },
    ).finally(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
    fake.commit("loader-b", "loading");
    fake.fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
    fake.fireLifecycle("DOMContentLoaded", 4, "frame-1", "loader-b");
    fake.fireLifecycle("load", 4, "frame-1", "loader-b");
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false);
    fake.commit("loader-c", "loading");
    fake.fireLifecycle("load", 4, "frame-1", "loader-c");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
  });

  it("replays networkIdle on settled, same-document and bfcache-restored documents while honoring grace", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    let idle = true;
    let activeLoader = "loader-1";
    const fake = makeFakeCdp({
      readyState: "complete",
      loaderId: activeLoader,
      handlers: {
        "Page.setLifecycleEventsEnabled": () => {
          if (idle) {
            queueMicrotask(() => fake.fireLifecycle("networkIdle", 4, "frame-1", activeLoader));
          }
          return {};
        },
      },
    });

    // 1. Settled idle page resolves after grace.
    const settledStart = Date.now();
    const settledRes = await handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "networkidle", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 35 },
    );
    expect(settledRes).toMatchObject({ reached: "networkidle" });
    expect(Date.now() - settledStart).toBeGreaterThanOrEqual(25);

    // 2. Old complete page emitting networkIdle before a scheduled navigation does not return early.
    idle = false;
    let scheduledDone = false;
    const scheduled = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "networkidle", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 60 },
    ).finally(() => {
      scheduledDone = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    fake.fireLifecycle("networkIdle", 4, "frame-1", "loader-1");
    await new Promise((r) => setTimeout(r, 15));
    expect(scheduledDone).toBe(false);
    fake.fire("Page.frameRequestedNavigation", { frameId: "frame-1", disposition: "currentTab" });
    activeLoader = "loader-2";
    fake.commit("loader-2", "complete");
    await new Promise((r) => setTimeout(r, 50));
    expect(scheduledDone).toBe(false);
    fake.fireLifecycle("networkIdle", 4, "frame-1", "loader-2");
    expect(await scheduled).toMatchObject({ reached: "networkidle" });

    // 3. BFCache restore replays networkIdle without timing out.
    idle = true;
    const bfcache = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "networkidle", timeout_ms: 2_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, navigationStartGraceMs: 1_000 },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fire("Page.frameStartedLoading", { frameId: "frame-1" });
    activeLoader = "loader-restored";
    fake.commit("loader-restored", "complete", "BackForwardCacheRestore");
    expect(await bfcache).toMatchObject({ reached: "networkidle" });
  });

  it("resolves on the requested lifecycle event (defaults to load)", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(res.tab_id).toBe(4);
    expect(res.error_text).toBeUndefined();
    expect(fake.listeners.length).toBe(0);
  });

  it("ignores matching lifecycle events from subframes", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ mainFrameId: "main-frame" });
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load", 4, "child-frame");
    await new Promise((r) => setTimeout(r, 5));
    expect(fake.listeners.length).toBe(1);

    fake.fireLifecycle("load", 4, "main-frame");
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(fake.listeners.length).toBe(0);
  });

  it("does not treat readyState complete as networkidle (must wait for event)", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ readyState: "complete" });
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "networkidle", timeout_ms: 20 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("timeout");
  });

  it("returns cancelled immediately when the AbortSignal is already aborted", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp();
    const abort = new AbortController();
    abort.abort();
    const res = await handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );
    expect(res).toMatchObject({ code: "cancelled" });
    // No CDP call should have been issued.
    expect(fake.sent.length).toBe(0);
  });

  it("allows waiting on a borrowed tab moved inside the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const fake = makeFakeCdp();
    fake.tabsApi.get = vi.fn(
      async () => ({ id: 7, windowId: 100, active: true }) as chrome.tabs.Tab,
    );
    const p = handleWaitForNavigation(
      sm,
      { session_id: "aa11", tab_id: 7, timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await new Promise((r) => setTimeout(r, 5));
    fake.fireLifecycle("load", 7);
    const res = await p;
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.reached).toBe("load");
    expect(res.tab_id).toBe(7);
  });
});

describe("satisfiesState", () => {
  it("treats hidden as the opposite of visible while preserving presence", () => {
    // 存在 + 可见
    expect(satisfiesState("visible", true, true)).toBe(true);
    expect(satisfiesState("hidden", true, true)).toBe(false);
    expect(satisfiesState("attached", true, true)).toBe(true);
    expect(satisfiesState("detached", true, true)).toBe(false);
    // 存在但不可见
    expect(satisfiesState("visible", true, false)).toBe(false);
    expect(satisfiesState("hidden", true, false)).toBe(true);
    expect(satisfiesState("attached", true, false)).toBe(true);
    expect(satisfiesState("detached", true, false)).toBe(false);
    // Absence satisfies hidden and detached; attached still distinguishes removal.
    expect(satisfiesState("visible", false, false)).toBe(false);
    expect(satisfiesState("hidden", false, false)).toBe(true);
    expect(satisfiesState("attached", false, false)).toBe(false);
    expect(satisfiesState("detached", false, false)).toBe(true);
  });
});

describe("handleWaitForElement argument validation", () => {
  it("requires exactly one of ref / selector", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp();
    for (const params of [
      { session_id: "aa11", state: "visible" as const },
      { session_id: "aa11", state: "visible" as const, ref: "@e1", selector: "#a" },
      { session_id: "aa11", state: "visible" as const, ref: "  " },
      { session_id: "aa11", state: "visible" as const, selector: "" },
    ]) {
      const res = await handleWaitForElement(manager, params, {
        cdp: fake.cdp,
        tabsApi: fake.tabsApi,
      });
      expect(res).toMatchObject({ code: "invalid_params" });
    }
    // 一个 CDP 调用都不该发生：这些是本地就能判死的用法错误。
    expect(fake.sent).toHaveLength(0);
  });

  it("rejects an unknown state and out-of-range budgets", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp();
    const base = { session_id: "aa11", ref: "@e1" };
    for (const params of [
      { ...base, state: "clickable" as never },
      { ...base, state: "visible" as const, timeout_ms: 0 },
      { ...base, state: "visible" as const, timeout_ms: 300_001 },
      { ...base, state: "visible" as const, poll_ms: 0 },
      { ...base, state: "visible" as const, poll_ms: 5 },
      { ...base, state: "visible" as const, poll_ms: 5_000 },
    ]) {
      const res = await handleWaitForElement(manager, params, {
        cdp: fake.cdp,
        tabsApi: fake.tabsApi,
      });
      expect(res).toMatchObject({ code: "invalid_params" });
    }
    expect(fake.sent).toHaveLength(0);
  });
});

describe("handleWaitForElement outcomes", () => {
  it("returns as soon as the state holds (visible)", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({ handlers: probeHandlers({ attached: true, visible: true }) });
    const res = await handleWaitForElement(
      manager,
      { session_id: "aa11", ref: "@e1", state: "visible", timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      tab_id: 4,
      satisfied: true,
      attached: true,
      visible: true,
      // 线上是不带 `@` 的裸编号（CLI 的 `format_used_target` 负责补），
      // 回显 `@e1` 会让 CLI 打成 `@@e1`。
      used_ref: "e1",
    });
    // 命中一次就返回，不该再探第二次。
    expect(fake.sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(1);
  });

  it("reports the evidence when it times out, not an error", async () => {
    const manager = await sessionWithRef();
    // 一直都在、一直不可见：等 `visible` 必然超时，但「在但不可见」这条
    // 证据要能带回去 —— 它区分「还没出现」与「出来但没显形」。
    const fake = makeFakeCdp({ handlers: probeHandlers({ attached: true, visible: false }) });
    const res = await handleWaitForElement(
      manager,
      { session_id: "aa11", ref: "@e1", state: "visible", timeout_ms: 60, poll_ms: 16 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      tab_id: 4,
      satisfied: false,
      attached: true,
      visible: false,
      used_ref: "e1",
    });
    expect((res as { elapsed_ms: number }).elapsed_ms).toBeGreaterThanOrEqual(50);
    // 轮询确实跑了好几轮，而不是超时后补一次假探测。
    expect(fake.sent.filter((c) => c.method === "Runtime.callFunctionOn").length).toBeGreaterThan(
      1,
    );
  });

  it.each(["hidden", "detached"] as const)("an unmatched selector satisfies %s", async (state) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: 0 }),
      },
    });
    const res = await handleWaitForElement(
      manager,
      { session_id: "aa11", selector: ".el-loading-mask", state, timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      tab_id: 4,
      satisfied: true,
      attached: false,
      visible: false,
      used_selector: ".el-loading-mask",
    });
  });

  it("propagates a real CDP fault instead of calling it detached", async () => {
    const manager = await sessionWithRef();
    // `DOM.getDocument` 没有 root：这是故障，不是「元素不在」。
    // 把它折成 attached=false 会让一次坏掉的探测伪装成「元素确实消失了」。
    const fake = makeFakeCdp({ handlers: { "DOM.getDocument": () => ({ root: {} }) } });
    const res = await handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state: "detached", timeout_ms: 5_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "cdp_failed" });
  });

  it("releases the object group it allocated", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: false }),
        "Runtime.releaseObjectGroup": () => ({}),
      },
    });
    await handleWaitForElement(
      manager,
      { session_id: "aa11", ref: "@e1", state: "visible", timeout_ms: 20, poll_ms: 16 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(fake.sent.some((c) => c.method === "Runtime.releaseObjectGroup")).toBe(true);
  });
});

describe("wait-for-element regression coverage", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const params = { session_id: "aa11", ref: "@e1", state: "detached" as const, timeout_ms: 100 };

  it.each([
    { ref: "@e999", state: "detached" as const },
    { ref: "@e999", state: "hidden" as const },
    { ref: "@e1", tab_id: 7, state: "detached" as const },
    { ref: "@e1", tab_id: 7, state: "hidden" as const },
  ])("preserves ref_not_found for %j", async (target) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp();
    expect(await handleWaitForElement(manager, { ...params, ...target }, fake)).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found" },
    });
    expect(fake.sent).toHaveLength(0);
  });

  it.each([
    "Debugger is not attached to the tab with id: 4.",
    "Session with given id not found.",
    "Cannot access a chrome-extension:// URL of different extension",
    "Cannot find context with specified id",
  ])("propagates resolveNode failure: %s", async (message) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.resolveNode": () => {
          throw new Error(message);
        },
      },
    });
    for (const state of ["detached", "hidden"] as const) {
      expect(await handleWaitForElement(manager, { ...params, state }, fake)).toMatchObject({
        code: "cdp_failed",
        message,
      });
    }
  });

  it.each([
    "No node with given id found",
    JSON.stringify({ code: -32000, message: "No node with given id found" }),
  ])("accepts confirmed removal and retains the target: %s", async (message) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.resolveNode": () => {
          throw new Error(message);
        },
      },
    });
    for (const state of ["detached", "hidden"] as const) {
      expect(await handleWaitForElement(manager, { ...params, state }, fake)).toMatchObject({
        satisfied: true,
        attached: false,
        visible: false,
        used_ref: "e1",
      });
    }
  });

  it.each(["detached", "hidden"] as const)("node removal satisfies %s", async (requestedState) => {
    const manager = await sessionWithRef();
    const state = { attached: true, visible: true };
    const fake = makeFakeCdp({ handlers: probeHandlers(state) });
    setTimeout(() => {
      state.attached = false;
      state.visible = false;
    }, 50);
    const pending = handleWaitForElement(
      manager,
      { ...params, state: requestedState, poll_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: true,
      attached: false,
      visible: false,
      used_ref: "e1",
    });
  });

  it.each([
    "detached",
    "hidden",
  ] as const)("%s preserves ref invalidation after a successful probe", async (state) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({ handlers: probeHandlers({ attached: true, visible: true }) });
    const pending = handleWaitForElement(manager, { ...params, state }, fake);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(1);
    // Navigation and debugger detachment both invalidate refs. Invalidation
    // alone cannot prove removal, even when a previous probe found the node.
    manager.invalidateTabRefs(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found" },
    });
    expect(fake.sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(1);
  });

  it.each([
    "detached",
    "hidden",
  ] as const)("%s preserves a child-frame session failure after a successful probe", async (state) => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "child-frame", loaderId: "child-loader" });
    const fake = makeFakeCdp();
    const handlers = probeHandlers({ attached: true, visible: true });
    let detached = false;
    const message = "Session with given id not found.";
    const sendToFrame = vi.fn(async (_handle, method: string) => {
      if (detached) throw new Error(message);
      return handlers[method as keyof typeof handlers]?.() ?? {};
    });
    fake.cdp.sendToFrame = sendToFrame as CdpRunner["sendToFrame"];
    fake.cdp.getMainFrameHandle = vi.fn(async () => ({
      tabId: 4,
      frameId: "frame-1",
      loaderId: "",
    }));
    fake.cdp.getFrameDocuments = vi.fn(async () => ({
      rootFrameId: "frame-1",
      frames: [],
    }));
    const pending = handleWaitForElement(manager, { ...params, state }, fake);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendToFrame).toHaveBeenCalledWith(
      { tabId: 4, frameId: "child-frame", loaderId: "child-loader", backendNodeId: 555 },
      "Runtime.callFunctionOn",
      expect.any(Object),
      expect.any(Object),
    );
    detached = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ code: "cdp_failed", message });
    expect(fake.sent).toHaveLength(0);
  });

  it.each([
    { method: "DOM.resolveNode", reply: {} },
    { method: "Runtime.callFunctionOn", reply: { result: { value: { attached: true } } } },
    {
      method: "Runtime.callFunctionOn",
      reply: { result: { value: { attached: false, visible: true } } },
    },
    { method: "Runtime.callFunctionOn", reply: { exceptionDetails: { text: "probe threw" } } },
  ])("rejects malformed replies from $method", async ({ method, reply }) => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: { ...probeHandlers({ attached: false, visible: false }), [method]: () => reply },
    });
    expect(await handleWaitForElement(manager, params, fake)).toMatchObject({ code: "cdp_failed" });
  });

  it("reserves a probe when timeout and poll are both 100ms", async () => {
    const manager = await sessionWithRef();
    const state = { attached: true, visible: false };
    const fake = makeFakeCdp({ handlers: probeHandlers(state) });
    setTimeout(() => {
      state.visible = true;
    }, 50);
    const pending = handleWaitForElement(
      manager,
      { ...params, state: "visible", poll_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ satisfied: true, visible: true, elapsed_ms: 50 });
  });

  it.each([
    "DOM.getDocument",
    "DOM.querySelector",
    "DOM.describeNode",
    "DOM.resolveNode",
    "Runtime.callFunctionOn",
  ])("bounds a slow %s and never continues a retired probe", async (method) => {
    const manager = await sessionWithRef();
    const handlers = {
      ...probeHandlers({ attached: true, visible: true }),
      "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
      "DOM.querySelector": () => ({ nodeId: 2 }),
      "DOM.describeNode": () => ({ node: { backendNodeId: 555 } }),
      "Runtime.releaseObjectGroup": () => ({}),
    };
    const reply = handlers[method as keyof typeof handlers]();
    const fake = makeFakeCdp({
      handlers: {
        ...handlers,
        [method]: () => new Promise((resolve) => setTimeout(() => resolve(reply), 500)),
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#result", state: "visible", timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: null,
      visible: null,
      elapsed_ms: 100,
      used_selector: "#result",
    });
    const reads = () => fake.sent.filter((c) => c.method !== "Runtime.releaseObjectGroup");
    const count = reads().length;
    await vi.advanceTimersByTimeAsync(500);
    expect(reads()).toHaveLength(count);
    if (method === "DOM.resolveNode") {
      expect(fake.sent.filter((c) => c.method === "Runtime.releaseObjectGroup")).toHaveLength(2);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the last completed observation when a later probe overruns", async () => {
    const manager = await sessionWithRef();
    let probes = 0;
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: false }),
        "Runtime.callFunctionOn": () =>
          ++probes === 1
            ? { result: { value: { attached: true, visible: false } } }
            : new Promise((resolve) =>
                setTimeout(
                  () => resolve({ result: { value: { attached: true, visible: true } } }),
                  500,
                ),
              ),
      },
    });
    const pending = handleWaitForElement(
      manager,
      { ...params, state: "visible", poll_ms: 16 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: true,
      visible: false,
      elapsed_ms: 100,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(probes).toBe(2);
  });

  it("rejects a late success even when the deadline timer has not run", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: true }),
        "Runtime.callFunctionOn": () => {
          vi.advanceTimersByTime(500);
          return { result: { value: { attached: true, visible: true } } };
        },
      },
    });
    expect(
      await handleWaitForElement(manager, { ...params, state: "visible" }, fake),
    ).toMatchObject({
      satisfied: false,
      attached: null,
      visible: null,
      elapsed_ms: 500,
    });
  });

  it.each([
    "before",
    "sleep",
    "DOM.resolveNode",
    "Runtime.callFunctionOn",
  ])("cancels during %s", async (phase) => {
    const manager = await sessionWithRef();
    const abort = new AbortController();
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: false }),
        ...(phase.startsWith("DOM.") || phase.startsWith("Runtime.")
          ? {
              [phase]: () =>
                new Promise((resolve) =>
                  setTimeout(() => resolve({ object: { objectId: "late" } }), 500),
                ),
            }
          : {}),
      },
    });
    if (phase === "before") abort.abort();
    const pending = handleWaitForElement(
      manager,
      { ...params, state: "visible" },
      { ...fake, signal: abort.signal },
    );
    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    expect(await pending).toMatchObject({ code: "cancelled" });
    const count = fake.sent.filter((c) => c.method !== "Runtime.releaseObjectGroup").length;
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.sent.filter((c) => c.method !== "Runtime.releaseObjectGroup")).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for object-group cleanup", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: true }),
        "Runtime.releaseObjectGroup": () => new Promise(() => {}),
      },
    });
    expect(
      await handleWaitForElement(manager, { ...params, state: "visible" }, fake),
    ).toMatchObject({ satisfied: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases frame-local handles in their own CDP session", async () => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "child-frame", loaderId: "child-loader" });
    const fake = makeFakeCdp();
    const sendToFrame = vi.fn(async (_handle, method) =>
      method === "DOM.resolveNode"
        ? { object: { objectId: "frame-object" } }
        : method === "Runtime.callFunctionOn"
          ? { result: { value: { attached: false, visible: false } } }
          : {},
    );
    fake.cdp.sendToFrame = sendToFrame as CdpRunner["sendToFrame"];
    expect(await handleWaitForElement(manager, params, fake)).toMatchObject({ satisfied: true });
    expect(sendToFrame).toHaveBeenLastCalledWith(
      { tabId: 4, frameId: "child-frame", loaderId: "child-loader" },
      "Runtime.releaseObjectGroup",
      { objectGroup: expect.any(String) },
      { allowReattach: false },
    );
    expect(fake.sent).toHaveLength(0);
  });
  it("does not dispatch a read queued during attachment past the deadline", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp();
    const dispatched = vi.fn();
    fake.cdp.sendToFrame = async (_handle, _method, _params, guard) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      guard?.onDispatch?.();
      dispatched();
      return {} as never;
    };
    const pending = handleWaitForElement(manager, params, fake);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ satisfied: false, attached: null });
    await vi.advanceTimersByTimeAsync(500);
    expect(dispatched).not.toHaveBeenCalled();
  });

  it.each([
    "No node with given id found",
    "Could not find node with given id",
    JSON.stringify({ code: -32000, message: "No node with given id found" }),
    JSON.stringify({ code: -32000, message: "Could not find node with given id" }),
  ])("re-queries a selector after removal during lookup: %s", async (message) => {
    const manager = await sessionWithRef();
    let queries = 0;
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: ++queries === 1 ? 2 : 0 }),
        "DOM.describeNode": () => {
          throw new Error(message);
        },
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state: "hidden", timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: true,
      attached: false,
      visible: false,
      used_selector: "#mask",
    });
    expect(queries).toBe(2);
  });

  it.each([
    "hidden",
    "detached",
  ] as const)("does not satisfy %s when a visible replacement matches the selector", async (state) => {
    const manager = await sessionWithRef();
    let described = 0;
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: true }),
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: 2 }),
        "DOM.describeNode": () => {
          if (++described === 1) throw new Error("Could not find node with given id");
          return { node: { backendNodeId: 556 } };
        },
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state, timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: true,
      visible: true,
      elapsed_ms: 100,
    });
  });

  it.each([
    ["hidden", "resolve"],
    ["detached", "resolve"],
    ["hidden", "probe"],
    ["detached", "probe"],
  ] as const)("rechecks %s selectors after replacement during %s", async (state, phase) => {
    const manager = await sessionWithRef();
    let queries = 0;
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: ++queries + 1 }),
        "DOM.describeNode": () => ({ node: { backendNodeId: 555 + queries } }),
        "DOM.resolveNode": () => {
          if (queries === 1 && phase === "resolve") {
            throw new Error("No node with given id found");
          }
          return { object: { objectId: `obj-${queries}` } };
        },
        "Runtime.callFunctionOn": () => ({
          result: { value: { attached: queries !== 1, visible: queries !== 1 } },
        }),
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state, timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: true,
      visible: true,
      elapsed_ms: 100,
    });
    expect(queries).toBeGreaterThan(1);
  });

  it.each([
    "resolve",
    "probe",
  ] as const)("confirms selector absence after a stale %s", async (phase) => {
    const manager = await sessionWithRef();
    let queries = 0;
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: false, visible: false }),
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: ++queries === 1 ? 2 : 0 }),
        "DOM.describeNode": () => ({ node: { backendNodeId: 555 } }),
        "DOM.resolveNode": () => {
          if (phase === "resolve") {
            throw new Error(
              JSON.stringify({ code: -32000, message: "No node with given id found" }),
            );
          }
          return { object: { objectId: "obj-1" } };
        },
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state: "detached", timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: true,
      attached: false,
      visible: false,
      used_selector: "#mask",
    });
    expect(queries).toBe(2);
  });

  it.each([
    ["resolve", false],
    ["resolve", true],
    ["probe", false],
    ["probe", true],
  ] as const)("bounds stale %s probes and retains prior evidence (%s)", async (phase, initialProbe) => {
    const manager = await sessionWithRef();
    let queries = 0;
    const stale = () => !initialProbe || queries > 1;
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: ++queries + 1 }),
        "DOM.describeNode": () => ({ node: { backendNodeId: 555 + queries } }),
        "DOM.resolveNode": () => {
          if (stale() && phase === "resolve") throw new Error("Could not find node with given id");
          return { object: { objectId: `obj-${queries}` } };
        },
        "Runtime.callFunctionOn": () => ({
          result: { value: { attached: !stale(), visible: !stale() } },
        }),
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state: "hidden", timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: initialProbe ? true : null,
      visible: initialProbe ? true : null,
      elapsed_ms: 100,
    });
  });

  it.each([
    false,
    true,
  ])("bounds repeated stale lookups and preserves evidence (initial probe=%s)", async (initialProbe) => {
    const manager = await sessionWithRef();
    let described = 0;
    const fake = makeFakeCdp({
      handlers: {
        ...probeHandlers({ attached: true, visible: true }),
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: 2 }),
        "DOM.describeNode": () => {
          if (++described === 1 && initialProbe) return { node: { backendNodeId: 555 } };
          throw new Error("Could not find node with given id");
        },
      },
    });
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", selector: "#mask", state: "hidden", timeout_ms: 100 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      satisfied: false,
      attached: initialProbe ? true : null,
      visible: initialProbe ? true : null,
      elapsed_ms: 100,
    });
    expect(fake.sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(
      initialProbe ? 1 : 0,
    );
  });

  it("reports an invalid selector as an error, never as a detached element", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => {
          throw new Error("DOM Error while querying");
        },
      },
    });
    expect(
      await handleWaitForElement(
        manager,
        { session_id: "aa11", selector: "[", state: "detached" },
        fake,
      ),
    ).toMatchObject({ code: "invalid_params", message: "Invalid CSS selector: [" });
  });
  it("ignores a late failure when the deadline callback is delayed", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.resolveNode": () => {
          vi.spyOn(performance, "now").mockReturnValue(500);
          throw new Error("Debugger connection lost");
        },
      },
    });
    expect(await handleWaitForElement(manager, params, fake)).toMatchObject({
      satisfied: false,
      attached: null,
      visible: null,
      elapsed_ms: 500,
    });
  });

  it.each([
    { phase: "query", error: () => new Error("Execution context was destroyed.") },
    { phase: "resolve", error: () => new StaleFrameHandleError(4, "") },
    { phase: "probe", error: () => new Error("Could not find object with given id: h-1") },
  ] as const)(
    "retries selector polls across main-frame navigation errors during $phase",
    async ({ phase, error }) => {
      const manager = await sessionWithRef();
      let attempts = 0;
      const fake = makeFakeCdp({
        handlers: {
          "DOM.getDocument": () => ({ root: { nodeId: ++attempts } }),
          "DOM.querySelector": () => {
            if (attempts === 1 && phase === "query") throw error();
            return { nodeId: 10 + attempts };
          },
          "DOM.describeNode": () => ({ node: { backendNodeId: 500 + attempts } }),
          "DOM.resolveNode": () => {
            if (attempts === 1 && phase === "resolve") throw error();
            return { object: { objectId: `obj-${attempts}` } };
          },
          "Runtime.callFunctionOn": () => {
            if (attempts === 1 && phase === "probe") throw error();
            return { result: { value: { attached: true, visible: true } } };
          },
        },
      });
      const pending = handleWaitForElement(
        manager,
        { session_id: "aa11", selector: ".react-code-lines", state: "visible", timeout_ms: 300 },
        fake,
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(await pending).toMatchObject({
        satisfied: true,
        attached: true,
        visible: true,
        used_selector: ".react-code-lines",
      });
      expect(attempts).toBe(2);
    },
  );

  it("still fails immediately on main-frame Target closed for selectors", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
        "DOM.querySelector": () => ({ nodeId: 2 }),
        "DOM.describeNode": () => ({ node: { backendNodeId: 555 } }),
        "DOM.resolveNode": () => {
          throw new Error("Target closed");
        },
      },
    });
    expect(
      await handleWaitForElement(
        manager,
        { session_id: "aa11", selector: ".react-code-lines", state: "visible", timeout_ms: 300 },
        fake,
      ),
    ).toMatchObject({ code: "cdp_failed", message: "Target closed" });
  });

  it("still fails immediately on main-frame navigation error for ref targets", async () => {
    const manager = await sessionWithRef();
    const fake = makeFakeCdp({
      handlers: {
        "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
        "Runtime.callFunctionOn": () => {
          throw new Error("Execution context was destroyed.");
        },
      },
    });
    expect(await handleWaitForElement(manager, params, fake)).toMatchObject({
      code: "cdp_failed",
      message: "Execution context was destroyed.",
    });
  });

  it("bounds a hanging ensureCdpReady during wait_for_navigation on timeout and abort", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    fake.cdp.ensureAttachedToUrl = vi.fn(() => new Promise<never>(() => {}));

    const timedOut = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 100 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await timedOut).toMatchObject({
      tab_id: 4,
      reached: "timeout",
      error_text: expect.stringContaining("100ms"),
    });

    const abort = new AbortController();
    const cancelled = handleWaitForNavigation(
      sm,
      { session_id: "aa11", wait_until: "load", timeout_ms: 1_000 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );
    await vi.advanceTimersByTimeAsync(20);
    abort.abort();
    expect(await cancelled).toMatchObject({ code: "cancelled" });
  });

  it("reports visible: false when an element inside a child frame has a hidden iframe owner", async () => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "child-frame", loaderId: "child-loader" });
    const fake = makeFakeCdp();
    let ownerVisible = false;
    fake.cdp.getFrameDocuments = vi.fn(async () => ({
      rootFrameId: "root-frame",
      frames: [
        createFrameDocumentInfo({ tabId: 4, frameId: "root-frame" }),
        createFrameDocumentInfo({
          tabId: 4,
          frameId: "child-frame",
          parentFrameId: "root-frame",
          ownerBackendNodeId: 77,
          loaderId: "child-loader",
        }),
      ],
    }));
    fake.cdp.sendToFrame = vi.fn(async (handle, method) => {
      if (method === "DOM.resolveNode") {
        return { object: { objectId: handle.frameId === "child-frame" ? "child-el" : "owner-el" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const visible = handle.frameId === "child-frame" ? true : ownerVisible;
        return { result: { value: { attached: true, visible } } };
      }
      return {};
    }) as CdpRunner["sendToFrame"];

    setTimeout(() => {
      ownerVisible = true;
    }, 60);
    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", ref: "e1", state: "visible", timeout_ms: 200, poll_ms: 20 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(40);
    // Still hidden because iframe owner is hidden; once ownerVisible flips at 60ms it satisfies.
    await vi.advanceTimersByTimeAsync(40);
    expect(await pending).toMatchObject({
      satisfied: true,
      attached: true,
      visible: true,
      elapsed_ms: 60,
    });
  });

  it("does not leak an unhandled rejection when an in-flight probe rejects after timeout", async () => {
    const manager = await sessionWithRef();
    let rejectLate!: (err: Error) => void;
    const fake = makeFakeCdp({
      handlers: {
        "DOM.resolveNode": () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const pending = handleWaitForElement(manager, { ...params, timeout_ms: 50 }, fake);
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toMatchObject({ satisfied: false, attached: null, visible: null });
      rejectLate(new Error("late failure after deadline"));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("skips whole-tab getFrameDocuments when a ref carries the explicit root frameId", async () => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "root-frame", loaderId: "root-loader" });
    const fake = makeFakeCdp({
      mainFrameId: "root-frame",
      handlers: probeHandlers({ attached: true, visible: true }),
    });
    const getFrameDocuments = vi.fn(() => new Promise<never>(() => {}));
    fake.cdp.getFrameDocuments = getFrameDocuments as CdpRunner["getFrameDocuments"];

    expect(
      await handleWaitForElement(
        manager,
        { session_id: "aa11", ref: "e1", state: "visible", timeout_ms: 100 },
        fake,
      ),
    ).toMatchObject({ satisfied: true, attached: true, visible: true });
    expect(getFrameDocuments).not.toHaveBeenCalled();
  });

  it("does not report visible: true when a child iframe disappears before ancestor verification", async () => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "vanishing-child", loaderId: "child-loader" });
    const fake = makeFakeCdp({
      mainFrameId: "root-frame",
      handlers: probeHandlers({ attached: true, visible: true }),
    });
    fake.cdp.getFrameDocuments = vi.fn(async () => ({
      rootFrameId: "root-frame",
      frames: [createFrameDocumentInfo({ tabId: 4, frameId: "root-frame" })],
    }));

    const pending = handleWaitForElement(
      manager,
      { session_id: "aa11", ref: "e1", state: "visible", timeout_ms: 80, poll_ms: 20 },
      fake,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ satisfied: false });
  });

  it("does not run ancestor-frame visibility probes when waiting for state: attached", async () => {
    const manager = await sessionWithRef();
    manager
      .get("aa11")
      ?.refStore.set("e1", 555, { tabId: 4, frameId: "child-frame", loaderId: "child-loader" });
    const fake = makeFakeCdp({
      mainFrameId: "root-frame",
      handlers: probeHandlers({ attached: true, visible: true }),
    });
    const getFrameDocuments = vi.fn(() => new Promise<never>(() => {}));
    fake.cdp.getFrameDocuments = getFrameDocuments as CdpRunner["getFrameDocuments"];

    expect(
      await handleWaitForElement(
        manager,
        { session_id: "aa11", ref: "e1", state: "attached", timeout_ms: 100 },
        fake,
      ),
    ).toMatchObject({ satisfied: true, attached: true });
    expect(getFrameDocuments).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWindowCreateOptions } from "@/session-manager/agent-window";
import { createDisconnectCleanup } from "@/session-manager/disconnect-cleanup";
import { SessionManager } from "@/session-manager/manager";
import * as humanLoop from "../human-loop";
import * as recording from "../record";
import { handleSessionStart, handleSessionStop } from "../session";
import type { ChromeTabsApi } from "../shared";
import { type AgentOverlayResetApi, type ChromeWindowsApi, type TabMutationApi } from "../tabs";

/** Build a read-only query api over a FakeState. */
function makeQuery(state: FakeState): ChromeTabsApi {
  return {
    get: vi.fn(async (id) => {
      const t = state.tabs.get(id);
      if (!t) throw new Error(`tab ${id} not found`);
      return t;
    }),
    query: vi.fn(async (q: chrome.tabs.QueryInfo) => {
      const w = q.windowId;
      return Array.from(state.tabs.values()).filter(
        (t) => typeof w !== "number" || t.windowId === w,
      );
    }),
  };
}

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  const create = vi.fn(async (_url: string, options: AgentWindowCreateOptions = {}) => {
    const id = ids[i++];
    if (id === undefined) throw new Error("ran out of fake ids");
    return { windowId: id, initialTabIds: [], incognito: options.incognito ?? false };
  });
  const remove = vi.fn(async (_windowId: number) => {});
  const ensureActiveTab = vi.fn(async () => 0);
  return { create, remove, ensureActiveTab };
}

describe("controller session identity", () => {
  it("accepts nullable optional protocol fields", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    expect(
      await handleSessionStart(manager, { session_id: "null", controller: null }),
    ).not.toHaveProperty("code");
    expect(manager.get("null")?.controller).toBeUndefined();
    expect(
      await handleSessionStart(manager, {
        session_id: "info",
        controller: { name: "Codex", project: null, color: null },
      }),
    ).not.toHaveProperty("code");
    expect(manager.get("info")?.controller?.color).toMatch(/^#[0-9a-f]{6}$/);
  });
  it("allocates distinct stable colors to six concurrent starts", async () => {
    const manager = new SessionManager({
      agentWindow: fakeAgentWindow([100, 200, 300, 400, 500, 600]),
    });
    const ids = ["aaaa", "aaag", "aaam", "aaas", "aaay", "aabf"];
    await Promise.all(
      ids.map((session_id) =>
        handleSessionStart(manager, {
          session_id,
          controller: { name: "Codex", project: session_id },
        }),
      ),
    );
    const colors = ids.map((id) => manager.get(id)?.controller?.color);
    expect(new Set(colors).size).toBe(6);
    manager.release(ids[0]);
    expect(ids.slice(1).map((id) => manager.get(id)?.controller?.color)).toEqual(colors.slice(1));
  });
  it("keeps independent identities and removes them with their sessions", async () => {
    const windows = fakeAgentWindow([100, 200, 300]);
    const manager = new SessionManager({ agentWindow: windows });
    const first = { name: "Codex", project: "Search", color: "#2563eb" };
    const second = { name: "Claude", project: "Payments" };
    for (const [session_id, controller] of [
      ["aaaa", first],
      ["aaab", second],
    ] as const) {
      expect(await handleSessionStart(manager, { session_id, controller })).not.toHaveProperty(
        "code",
      );
    }
    expect(manager.get("aaaa")?.controller).toEqual(first);
    expect(manager.get("aaab")?.controller).toMatchObject(second);
    // Do not leak display-only fields into chrome.windows.create options.
    expect(windows.create.mock.calls[0][1]).not.toHaveProperty("controller");
    first.name = "Changed by caller";
    expect(manager.get("aaaa")?.controller?.name).toBe("Codex");
    manager.release("aaaa");
    expect(manager.get("aaaa")).toBeNull();
    expect(manager.get("aaab")?.controller).toMatchObject(second);
    await handleSessionStart(manager, { session_id: "aaaa" });
    expect(manager.get("aaaa")?.controller).toBeUndefined();
  });

  it.each([
    {},
    { name: "" },
    { name: "Codex", color: "red" },
  ])("rejects invalid controller before window creation: %j", async (controller) => {
    const windows = fakeAgentWindow([100]);
    const manager = new SessionManager({ agentWindow: windows });
    const result = await handleSessionStart(manager, {
      session_id: "aaaa",
      controller,
    } as Parameters<typeof handleSessionStart>[1]);
    expect(result).toMatchObject({ code: "invalid_params" });
    expect(windows.create).not.toHaveBeenCalled();
  });
});

interface FakeState {
  tabs: Map<number, chrome.tabs.Tab>;
  windowsClosed: Set<number>;
  moves: Array<{ tabId: number; windowId: number; index: number }>;
}

function makeApis(
  state: FakeState,
  opts?: { moveThrowsFor?: Set<number> },
): {
  tabs: TabMutationApi;
  windows: ChromeWindowsApi;
} {
  const tabs: TabMutationApi = {
    create: vi.fn(),
    remove: vi.fn(async (id: number) => {
      state.tabs.delete(id);
    }),
    update: vi.fn(async (_id, _p) => undefined),
    get: vi.fn(async (id) => {
      const t = state.tabs.get(id);
      if (!t) throw new Error(`tab ${id} not found`);
      return t;
    }),
    move: vi.fn(async (id, props) => {
      if (opts?.moveThrowsFor?.has(id)) throw new Error("simulated move failure");
      state.moves.push({
        tabId: id,
        windowId: typeof props.windowId === "number" ? props.windowId : -1,
        index: typeof props.index === "number" ? props.index : 0,
      });
      const t = state.tabs.get(id);
      if (t && typeof props.windowId === "number") {
        (t as { windowId?: number }).windowId = props.windowId;
      }
      return t!;
    }),
  };
  const windows: ChromeWindowsApi = {
    get: vi.fn(async (windowId: number) => {
      if (state.windowsClosed.has(windowId)) {
        throw new Error(`window ${windowId} closed`);
      }
      return { id: windowId } as chrome.windows.Window;
    }),
    getLastFocused: vi.fn(async () => ({ id: 500 }) as chrome.windows.Window),
    create: vi.fn(async () => ({ id: 999 }) as chrome.windows.Window),
    remove: vi.fn(async () => {}),
  };
  return { tabs, windows };
}

describe("handleSessionStop with auto-return", () => {
  it.each([
    false,
    true,
  ])("preserves recording cleanup order across a failed return (remote=%s)", async (remote) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]), remote: () => remote });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const state: FakeState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      windowsClosed: new Set(),
      moves: [],
    };
    const failures = new Set([7]);
    const { tabs, windows } = makeApis(state, { moveThrowsFor: failures });
    const clear = vi.spyOn(recording, "clearRecordingForSession").mockImplementation(() => {});
    const clearHelp = vi.spyOn(humanLoop, "clearHelpForSession").mockImplementation(() => {});
    try {
      const result = await handleSessionStop(
        sm,
        { session_id: "aa11" },
        { tabManagement: { tabs, windows } },
      );
      expect(result).toHaveProperty("return_failures");
      expect(sm.has("aa11")).toBe(true);
      expect(clear).toHaveBeenCalledTimes(remote ? 1 : 0);
      expect(clearHelp).toHaveBeenCalledTimes(remote ? 1 : 0);
      failures.clear();
      clear.mockClear();
      clearHelp.mockClear();
      const move = tabs.move;
      tabs.move = vi.fn(async (id, options) => {
        expect(clear).toHaveBeenCalledTimes(remote ? 1 : 0);
        expect(clearHelp).toHaveBeenCalledTimes(remote ? 1 : 0);
        return move(id, options);
      });
      await handleSessionStop(sm, { session_id: "aa11" }, { tabManagement: { tabs, windows } });
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clearHelp).toHaveBeenCalledTimes(1);
      expect(sm.has("aa11")).toBe(false);
    } finally {
      clear.mockRestore();
      clearHelp.mockRestore();
    }
  });
  it("leaves the session untouched when cancellation arrived before teardown", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    await sm.start("aa11");
    const cdp = { detachSession: vi.fn(async () => {}) };
    const controller = new AbortController();
    controller.abort();

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { cdp, signal: controller.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(sm.has("aa11")).toBe(true);
    expect(cdp.detachSession).not.toHaveBeenCalled();
    expect(aw.remove).not.toHaveBeenCalled();
  });

  it("does not close the Agent Window when cancellation lands during CDP detach", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    await sm.start("aa11");
    const controller = new AbortController();
    let finishDetach: () => void = () => {};
    const detach = new Promise<void>((resolve) => {
      finishDetach = resolve;
    });
    const cdp = { detachSession: vi.fn(() => detach) };

    const stopping = handleSessionStop(
      sm,
      { session_id: "aa11" },
      { cdp, signal: controller.signal },
    );
    await vi.waitFor(() => expect(cdp.detachSession).toHaveBeenCalledWith("aa11"));
    controller.abort();
    finishDetach();

    const res = await stopping;
    expect(res).toMatchObject({ code: "cancelled" });
    expect(sm.has("aa11")).toBe(true);
    expect(aw.remove).not.toHaveBeenCalled();
  });

  it("returns every borrowed tab and closes the Agent Window in the right order", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(1, { tabId: 1, originalWindowId: 200, originalIndex: 0 });
    ctx.borrowedTabs.set(2, { tabId: 2, originalWindowId: 200, originalIndex: 1 });
    ctx.borrowedTabs.set(3, { tabId: 3, originalWindowId: 201, originalIndex: 2 });

    const state: FakeState = {
      tabs: new Map([
        [1, { id: 1, windowId: 100 } as chrome.tabs.Tab],
        [2, { id: 2, windowId: 100 } as chrome.tabs.Tab],
        [3, { id: 3, windowId: 100 } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const cdp = { detachSession: vi.fn(async () => {}) };
    const order: string[] = [];
    aw.remove.mockImplementation(async () => {
      order.push("remove-window");
    });
    cdp.detachSession.mockImplementation(async () => {
      order.push("cdp-detach");
    });

    // Wrap move to record when each tab was moved.
    const baseMove = tabs.move;
    tabs.move = vi.fn(async (id: number, p: chrome.tabs.MoveProperties) => {
      order.push(`move-${id}`);
      return baseMove(id, p);
    }) as unknown as TabMutationApi["move"];

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { cdp, tabManagement: { tabs, windows } },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_tab_ids?.sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(res.return_failures).toBeUndefined();
    expect(ctx.borrowedTabs.size).toBe(0);
    expect(sm.has("aa11")).toBe(false);

    // Order: every tab move happens before cdp.detach and window remove.
    const detachIdx = order.indexOf("cdp-detach");
    const removeIdx = order.indexOf("remove-window");
    for (const id of [1, 2, 3]) {
      const moveIdx = order.indexOf(`move-${id}`);
      expect(moveIdx).toBeGreaterThanOrEqual(0);
      expect(moveIdx).toBeLessThan(detachIdx);
      expect(moveIdx).toBeLessThan(removeIdx);
    }
    expect(detachIdx).toBeLessThan(removeIdx);
  });

  it("resets agent overlays for tabs returned during session_stop auto-cleanup", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 3 });

    const state: FakeState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const agentOverlayReset = {
      resetAgentOverlays: vi.fn(async () => {}),
    } satisfies AgentOverlayResetApi;

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      {
        tabManagement: { tabs, windows, agentOverlayReset },
      },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(agentOverlayReset.resetAgentOverlays).toHaveBeenCalledWith(7, "aa11");
  });

  it.each([
    false,
    true,
  ])("completes stop using a normal fallback (last incognito=%s)", async (incognito) => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 3 });

    const state: FakeState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      windowsClosed: new Set([200]),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    vi.mocked(windows.getLastFocused).mockResolvedValue({
      id: 500,
      type: "normal",
      incognito,
    } as chrome.windows.Window);
    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows } },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_tab_ids).toEqual([7]);
    expect(res.return_failures).toBeUndefined();
    expect(state.moves).toEqual([
      { tabId: 7, windowId: incognito ? 999 : 500, index: incognito ? 0 : -1 },
    ]);
    if (incognito) {
      expect(windows.create).toHaveBeenCalledExactlyOnceWith({
        url: "chrome://newtab/",
        focused: false,
        incognito: false,
      });
    } else {
      expect(windows.create).not.toHaveBeenCalled();
    }
    expect(sm.has("aa11")).toBe(false);
    expect(aw.remove).toHaveBeenCalledWith(100);
  });

  it("keeps the session open when any borrowed tab cannot be returned", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(1, { tabId: 1, originalWindowId: 200, originalIndex: 0 });
    ctx.borrowedTabs.set(2, { tabId: 2, originalWindowId: 200, originalIndex: 1 });

    const state: FakeState = {
      tabs: new Map([
        [1, { id: 1, windowId: 100 } as chrome.tabs.Tab],
        [2, { id: 2, windowId: 100 } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state, { moveThrowsFor: new Set([1]) });
    const cdp = {
      detachSession: vi.fn(async () => {}),
      releaseSessionTab: vi.fn(async () => {}),
    };

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { cdp, tabManagement: { tabs, windows } },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.return_failures?.map((f) => f.tab_id)).toEqual([1]);
    expect(res.returned_tab_ids).toEqual([2]);
    expect(sm.has("aa11")).toBe(true);
    expect(ctx.borrowedTabs.has(1)).toBe(true);
    expect(ctx.borrowedTabs.has(2)).toBe(false);
    expect(cdp.releaseSessionTab).toHaveBeenCalledExactlyOnceWith("aa11", 2);
    expect(cdp.detachSession).not.toHaveBeenCalled();
    expect(aw.remove).not.toHaveBeenCalled();
  });

  it("clears the RefStore before window teardown", async () => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    // Insert a fake ref so we can verify clear() ran.
    ctx.refStore.set("e1", 123, { tabId: 7 });
    const state: FakeState = {
      tabs: new Map(),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    await handleSessionStop(sm, { session_id: "aa11" }, { tabManagement: { tabs, windows } });
    expect(ctx.refStore.isEmpty()).toBe(true);
  });

  it.each([
    "before teardown",
    "during its return",
    "after its return failed",
    "before its turn in the return loop",
  ])("finishes stopping when a borrowed tab closes %s", async (timing) => {
    const aw = fakeAgentWindow([100]);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(1, { tabId: 1, originalWindowId: 200, originalIndex: 0 });
    ctx.borrowedTabs.set(2, { tabId: 2, originalWindowId: 200, originalIndex: 1 });
    const state: FakeState = {
      tabs: new Map([
        [1, { id: 1, windowId: 100 } as chrome.tabs.Tab],
        [2, { id: 2, windowId: 100 } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const cdp = { detachSession: vi.fn(async () => {}) };
    const closeTab = (tabId: number) => {
      state.tabs.delete(tabId);
      sm.forgetClosedTab(tabId);
    };
    const baseMove = tabs.move;
    tabs.move = vi.fn(async (tabId, props) => {
      if (tabId === 1 && timing === "during its return") closeTab(1);
      if (tabId === 1 && timing === "after its return failed") {
        throw new Error("simulated move failure");
      }
      if (tabId === 2 && timing === "after its return failed") closeTab(1);
      if (tabId === 1 && timing === "before its turn in the return loop") closeTab(2);
      if (!state.tabs.has(tabId)) throw new Error(`tab ${tabId} not found`);
      return baseMove(tabId, props);
    });
    if (timing === "before teardown") closeTab(1);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      {
        cdp,
        tabManagement: {
          tabs,
          windows,
          agentOverlayReset: { resetAgentOverlays: vi.fn(async () => {}) },
        },
        tabsQuery: makeQuery(state),
      },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const closedTabId = timing === "before its turn in the return loop" ? 2 : 1;
    expect(res.returned_tab_ids).toEqual([closedTabId === 1 ? 2 : 1]);
    expect(res.return_failures).toBeUndefined();
    expect(ctx.borrowedTabs.size).toBe(0);
    expect(sm.has("aa11")).toBe(false);
    expect(cdp.detachSession).toHaveBeenCalledWith("aa11");
    expect(aw.remove).toHaveBeenCalledWith(100);
    if (timing === "before teardown" || timing === "before its turn in the return loop") {
      expect(tabs.move).not.toHaveBeenCalledWith(closedTabId, expect.anything());
    }
  });
});

describe("handleSessionStop last-tab window cleanup (issues #272, #826)", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function setup(tabIds: number[], userTabIds: number[] = []) {
    const aw = fakeAgentWindow([100]);
    aw.ensureActiveTab = vi.fn(async () => tabIds[0]);
    const manager = new SessionManager({ agentWindow: aw });
    const ctx = await manager.start("aa11");
    for (const id of tabIds) ctx.agentCreatedTabs.add(id);
    const state: FakeState = {
      tabs: new Map(
        [...tabIds, ...userTabIds].map((id) => [id, { id, windowId: 100 } as chrome.tabs.Tab]),
      ),
      windowsClosed: new Set(),
      moves: [],
    };
    aw.remove.mockImplementation(async (windowId) => {
      state.windowsClosed.add(windowId);
      for (const [id, tab] of state.tabs) {
        if (tab.windowId === windowId) state.tabs.delete(id);
      }
    });
    const { tabs, windows } = makeApis(state);
    const query = makeQuery(state);
    const deps = {
      tabManagement: {
        tabs,
        windows,
        agentOverlayReset: { resetAgentOverlays: vi.fn(async () => {}) },
      },
      tabsQuery: query,
    };
    return { aw, manager, ctx, state, tabs, query, deps };
  }

  it.each([
    {
      browser: "Chrome",
      userAgent: "Chrome/150.0.0.0 Safari/537.36",
      tabIds: [10],
    },
    {
      browser: "Edge",
      userAgent: "Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0",
      tabIds: [10, 11],
    },
    {
      browser: "Yandex",
      userAgent: "Chrome/150.0.0.0 YaBrowser/26.8.0.0",
      tabIds: [10, 11, 12],
    },
    {
      browser: "360 Extreme Browser X",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
      tabIds: [10],
    },
  ])("closes the final owned tab through its window on $browser ($tabIds)", async ({
    userAgent,
    tabIds,
  }) => {
    vi.stubGlobal("navigator", { userAgent });
    const f = await setup(tabIds);
    const result = await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps);
    expect(result).toEqual({});
    expect(vi.mocked(f.tabs.remove).mock.calls.map(([id]) => id)).toEqual(tabIds.slice(0, -1));
    expect(f.aw.remove).toHaveBeenCalledWith(100);
    expect(f.state.tabs.size).toBe(0);
    expect(f.manager.has("aa11")).toBe(false);
  });

  it.each([
    { operation: "session stop", tabIds: [10] },
    { operation: "session stop", tabIds: [10, 11] },
    { operation: "disconnect cleanup", tabIds: [10] },
  ])("destroys the Agent Window on $operation when removing the last tab would spawn a replacement New Tab (issue #826, tabs=$tabIds)", async ({
    operation,
    tabIds,
  }) => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    });
    const f = await setup(tabIds);
    let nextReplacementTabId = 900;
    // Simulate browsers (e.g. 360 Extreme Browser X) that keep the window open
    // by spawning a fresh "New Tab" page whenever tabs.remove closes the final tab.
    vi.mocked(f.tabs.remove).mockImplementation(async (id: number) => {
      const removed = f.state.tabs.get(id);
      f.state.tabs.delete(id);
      if (removed) {
        const remainingInWindow = [...f.state.tabs.values()].filter(
          (t) => t.windowId === removed.windowId,
        );
        if (remainingInWindow.length === 0) {
          const replacementId = nextReplacementTabId++;
          f.state.tabs.set(replacementId, {
            id: replacementId,
            windowId: removed.windowId,
            url: "chrome://newtab/",
            title: "新标签页",
          } as chrome.tabs.Tab);
        }
      }
    });

    if (operation === "disconnect cleanup") {
      const cleanup = createDisconnectCleanup({ manager: f.manager, sessionStopDeps: f.deps });
      expect(await cleanup()).toEqual({ stoppedSessionIds: ["aa11"], failures: [] });
    } else {
      const result = await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps);
      expect(result).toEqual({});
    }
    expect(vi.mocked(f.tabs.remove).mock.calls.map(([id]) => id)).toEqual(tabIds.slice(0, -1));
    expect(f.aw.remove).toHaveBeenCalledExactlyOnceWith(100);
    expect(f.state.tabs.size).toBe(0);
    expect(f.manager.has("aa11")).toBe(false);
  });

  it("still releases the window when the user opened a New Tab or about:blank tab alongside the agent tab", async () => {
    const f = await setup([10], [99]);
    f.state.tabs.set(99, {
      id: 99,
      windowId: 100,
      url: "chrome://newtab/",
    } as chrome.tabs.Tab);
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toEqual({
      window_released: true,
    });
    expect(f.tabs.remove).toHaveBeenCalledExactlyOnceWith(10);
    expect([...f.state.tabs.keys()]).toEqual([99]);
    expect(f.aw.remove).not.toHaveBeenCalled();

    const blank = await setup([10], [98]);
    blank.state.tabs.set(98, {
      id: 98,
      windowId: 100,
      url: "about:blank",
    } as chrome.tabs.Tab);
    expect(await handleSessionStop(blank.manager, { session_id: "aa11" }, blank.deps)).toEqual({
      window_released: true,
    });
    expect(blank.tabs.remove).toHaveBeenCalledExactlyOnceWith(10);
    expect([...blank.state.tabs.keys()]).toEqual([98]);
    expect(blank.aw.remove).not.toHaveBeenCalled();
  });

  it("removes only agent tabs when a user tab remains", async () => {
    const f = await setup([10, 11], [99]);
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toEqual({
      window_released: true,
    });
    expect(vi.mocked(f.tabs.remove).mock.calls.map(([id]) => id)).toEqual([10, 11]);
    expect([...f.state.tabs.keys()]).toEqual([99]);
    expect(f.aw.remove).not.toHaveBeenCalled();
  });

  it.each([
    "session stop",
    "disconnect cleanup",
  ])("finishes %s when a user tab is opened after the final agent tab was deferred", async (operation) => {
    const f = await setup([10]);
    const query = f.query.query;
    let calls = 0;
    f.query.query = vi.fn(async (params) => {
      if (++calls === 2) f.state.tabs.set(99, { id: 99, windowId: 100 } as chrome.tabs.Tab);
      return query(params);
    });
    if (operation === "disconnect cleanup") {
      const cleanup = createDisconnectCleanup({ manager: f.manager, sessionStopDeps: f.deps });
      expect(await cleanup()).toEqual({ stoppedSessionIds: ["aa11"], failures: [] });
    } else {
      expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toEqual({
        window_released: true,
      });
    }
    expect(f.tabs.remove).toHaveBeenCalledExactlyOnceWith(10);
    expect([...f.state.tabs.keys()]).toEqual([99]);
    expect(f.aw.remove).not.toHaveBeenCalled();
    expect(f.manager.has("aa11")).toBe(false);
  });

  it("preserves user tabs and session ownership if removing a deferred tab fails", async () => {
    const f = await setup([10]);
    const query = f.query.query;
    let calls = 0;
    f.query.query = vi.fn(async (params) => {
      if (++calls === 2) f.state.tabs.set(99, { id: 99, windowId: 100 } as chrome.tabs.Tab);
      return query(params);
    });
    vi.mocked(f.tabs.remove).mockRejectedValueOnce(new Error("remove failed"));
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toMatchObject({
      code: "protocol_error",
      data: { reason: "cleanup_failed" },
    });
    expect(f.aw.remove).not.toHaveBeenCalled();
    expect([...f.state.tabs.keys()]).toEqual([10, 99]);
    expect(f.manager.has("aa11")).toBe(true);
    expect(f.ctx.agentCreatedTabs.has(10)).toBe(true);
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toEqual({
      window_released: true,
    });
    expect([...f.state.tabs.keys()]).toEqual([99]);
    expect(f.aw.remove).not.toHaveBeenCalled();
    expect(f.manager.has("aa11")).toBe(false);
  });

  it("keeps a failed window close retryable", async () => {
    const f = await setup([10]);
    f.aw.remove.mockRejectedValueOnce(new Error("window close failed"));
    await expect(handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).rejects.toThrow(
      "window close failed",
    );
    expect(f.manager.has("aa11")).toBe(true);
    expect(f.ctx.agentCreatedTabs.has(10)).toBe(true);
    expect(f.tabs.remove).not.toHaveBeenCalled();
    await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps);
    expect(f.state.tabs.size).toBe(0);
    expect(f.manager.has("aa11")).toBe(false);
  });

  it("preserves a mixed window when the last-tab query fails and allows retry", async () => {
    const f = await setup([10], [99]);
    vi.mocked(f.query.query).mockRejectedValueOnce(new Error("query failed"));
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toMatchObject({
      code: "protocol_error",
    });
    expect(f.tabs.remove).not.toHaveBeenCalled();
    expect(f.aw.remove).not.toHaveBeenCalled();
    expect([...f.state.tabs.keys()]).toEqual([10, 99]);
    expect(f.manager.has("aa11")).toBe(true);
    expect(await handleSessionStop(f.manager, { session_id: "aa11" }, f.deps)).toEqual({
      window_released: true,
    });
    expect([...f.state.tabs.keys()]).toEqual([99]);
    expect(f.aw.remove).not.toHaveBeenCalled();
    expect(f.manager.has("aa11")).toBe(false);
  });
});

describe("handleSessionStop window release (issue #57)", () => {
  const agentWindowId = 100;

  it.each([
    false,
    true,
  ])("releases the window when user-created tabs remain (incognito=%s)", async (incognito) => {
    const aw = fakeAgentWindow([agentWindowId]);
    // ensureActiveTab returns the home tab id (10). We override the fake to
    // return a known id.
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11", { incognito });
    ctx.agentCreatedTabs.add(11);
    ctx.agentCreatedTabs.add(12);
    // user tab 99 (created via Chrome UI, NOT in agentCreatedTabs)
    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab],
        [12, { id: 12, windowId: agentWindowId } as chrome.tabs.Tab],
        [99, { id: 99, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const query = makeQuery(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.window_released).toBe(true);
    // agent tabs + home removed, user tab 99 kept
    expect((tabs.remove as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).sort()).toEqual([
      10, 11, 12,
    ]);
    expect(state.tabs.has(99)).toBe(true);
    // window released (dropOnly), not closed
    expect(aw.remove).not.toHaveBeenCalled();
    expect(sm.has("aa11")).toBe(false);
  });

  it.each([
    false,
    true,
  ])("closes the window when no user tabs remain (incognito=%s)", async (incognito) => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11", { incognito });
    ctx.agentCreatedTabs.add(11);
    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const query = makeQuery(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.window_released).toBeFalsy();
    expect(aw.remove).toHaveBeenCalledWith(agentWindowId);
    expect(sm.has("aa11")).toBe(false);
  });

  it("is non-fatal when an agent tab is already gone", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(11); // no longer in state → remove throws
    const state: FakeState = {
      tabs: new Map([[10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab]]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    (tabs.remove as ReturnType<typeof vi.fn>).mockImplementation(async (id: number) => {
      if (id === 11) throw new Error("tab 11 already closed");
      state.tabs.delete(id); // home (10) removed normally
    });
    const query = makeQuery(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    // user tab 10? no — 10 is home, removed. window would be empty → close.
    expect(res.window_released).toBeFalsy();
    expect(aw.remove).toHaveBeenCalled();
  });

  it("degrades to close-window when tabsQuery is missing", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(11);
    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows } }, // no tabsQuery
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    // No query available → conservatively close the window.
    expect(res.window_released).toBeFalsy();
    expect(aw.remove).toHaveBeenCalledWith(agentWindowId);
  });

  it("degrades to close-window when tabsQuery.query throws", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(11);
    const state: FakeState = {
      tabs: new Map([[11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab]]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const query = makeQuery(state);
    (query.query as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      throw new Error("query failed");
    });

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.window_released).toBeFalsy();
    expect(aw.remove).toHaveBeenCalled();
  });

  it("tracks agentCreatedTabs across tab_create / tab_close", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    // Simulate handleTabCreate adding, then handleTabClose removing.
    ctx.agentCreatedTabs.add(11);
    expect(ctx.agentCreatedTabs.has(11)).toBe(true);
    ctx.agentCreatedTabs.delete(11); // as handleTabClose does on success
    expect(ctx.agentCreatedTabs.has(11)).toBe(false);
    // Unknown id delete is a safe no-op (user-closed tab).
    expect(() => ctx.agentCreatedTabs.delete(999)).not.toThrow();
  });

  it("closes the window (not release) when an agent tab fails to close", async () => {
    // Regression: a leaked agent tab (still in agentCreatedTabs, but
    // still present because Step 4 remove() threw) must NOT be mistaken
    // for a user tab. Otherwise the window would be released (dropOnly)
    // and the agent tab would leak (issue #57 regression).
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(11); // Step 4 remove() will throw for this tab
    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    (tabs.remove as ReturnType<typeof vi.fn>).mockImplementation(async (id: number) => {
      if (id === 10) throw new Error("tab 10 failed to close");
      state.tabs.delete(id); // tab 11 removed normally; 10 lingers
    });
    const query = makeQuery(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    // The leaked agent tab must NOT keep the window open.
    expect(tabs.remove).toHaveBeenCalledWith(10);
    expect(res.window_released).toBeFalsy();
    expect(aw.remove).toHaveBeenCalledWith(agentWindowId);
    expect(sm.has("aa11")).toBe(false);
  });

  it("prefers cdp.closeAgentTab over tabs.remove and falls back when it returns false", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(11);
    ctx.agentCreatedTabs.add(12);
    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [11, { id: 11, windowId: agentWindowId } as chrome.tabs.Tab],
        [12, { id: 12, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const closeAgentTab = vi.fn(async (_sessionId: string, tabId: number) => {
      if (tabId === 10) {
        state.tabs.delete(10);
        return true;
      }
      return false;
    });
    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      {
        cdp: { detachSession: vi.fn(async () => {}), closeAgentTab },
        tabManagement: { tabs, windows },
        tabsQuery: makeQuery(state),
      },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(closeAgentTab).toHaveBeenCalledWith("aa11", 10);
    expect(closeAgentTab).toHaveBeenCalledWith("aa11", 11);
    expect(closeAgentTab).toHaveBeenCalledWith("aa11", 12);
    expect(tabs.remove).not.toHaveBeenCalledWith(10);
    expect(tabs.remove).toHaveBeenCalledWith(11);
    // Final remaining agent tab (12) defers tabs.remove to Step 5 windows.remove (#826).
    expect(tabs.remove).not.toHaveBeenCalledWith(12);
    expect(aw.remove).toHaveBeenCalledWith(agentWindowId);
    expect(sm.has("aa11")).toBe(false);
  });

  it("still returns a borrowed tab that was replaced via onReplaced while an earlier tab was returning", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    aw.ensureActiveTab = vi.fn(async () => 10);
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(301, { tabId: 301, originalWindowId: 1, originalIndex: 0 });
    ctx.borrowedTabs.set(302, { tabId: 302, originalWindowId: 1, originalIndex: 1 });

    const state: FakeState = {
      tabs: new Map([
        [10, { id: 10, windowId: agentWindowId } as chrome.tabs.Tab],
        [301, { id: 301, windowId: agentWindowId } as chrome.tabs.Tab],
        [302, { id: 302, windowId: agentWindowId } as chrome.tabs.Tab],
      ]),
      windowsClosed: new Set(),
      moves: [],
    };
    const { tabs, windows } = makeApis(state);
    const origMove = tabs.move;
    tabs.move = vi.fn(async (tabId: number, moveProps: chrome.tabs.MoveProperties) => {
      const moved = await origMove(tabId, moveProps);
      if (tabId === 301) {
        // While 301 is being returned, Chrome replaces borrowed tab 302 -> 399.
        state.tabs.delete(302);
        state.tabs.set(399, { id: 399, windowId: agentWindowId } as chrome.tabs.Tab);
        sm.replaceTab(399, 302);
      }
      return moved;
    }) as typeof tabs.move;
    const query = makeQuery(state);

    const res = await handleSessionStop(
      sm,
      { session_id: "aa11" },
      { tabManagement: { tabs, windows }, tabsQuery: query },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_tab_ids).toEqual([301, 399]);
    expect(res.return_failures).toBeUndefined();
    expect(state.tabs.get(301)?.windowId).toBe(1);
    expect(state.tabs.get(399)?.windowId).toBe(1);
    expect(sm.has("aa11")).toBe(false);
  });

  it("closes the Agent Window even when cdp.detachSession rejects", async () => {
    const aw = fakeAgentWindow([agentWindowId]);
    const sm = new SessionManager({ agentWindow: aw });
    await sm.start("aa11");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cdp = {
      detachSession: vi.fn(async () => {
        throw new Error("Background execution cleanup timed out");
      }),
    };

    const res = await handleSessionStop(sm, { session_id: "aa11" }, { cdp });
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(cdp.detachSession).toHaveBeenCalledWith("aa11");
    expect(aw.remove).toHaveBeenCalledWith(agentWindowId);
    expect(sm.has("aa11")).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

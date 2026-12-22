import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CdpDebuggerApi, ChromiumCdp } from "@/browser-driver/chromium-cdp";
import type { AgentWindowCreateOptions } from "@/session-manager/agent-window";
import { SessionManager } from "@/session-manager/manager";
import { handleHover } from "../interaction";
import { handleSessionStop } from "../session";
import { resolveTargetTab } from "../shared";
import {
  type AgentOverlayResetApi,
  type ChromeTabsApi,
  type ChromeWindowsApi,
  handleTabBorrow,
  handleTabClose,
  handleTabCreate,
  handleTabList,
  handleTabReturn,
  handleTabSelect,
  NEW_TAB_DEFAULT_URL,
  returnBorrowedTab,
  type TabMutationApi,
} from "../tabs";

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  return {
    create: vi.fn(async (_url: string, options: AgentWindowCreateOptions = {}) => {
      const id = ids[i++];
      if (id === undefined) throw new Error("ran out of fake window ids");
      return { windowId: id, initialTabIds: [], incognito: options.incognito ?? false };
    }),
    remove: vi.fn(async () => {}),
    ensureActiveTab: vi.fn(async () => 1),
  };
}

function fakeChromeTabsApi(tabs: Partial<chrome.tabs.Tab>[]) {
  return {
    query: vi.fn(async (_q: chrome.tabs.QueryInfo) =>
      tabs.map((t, i) => ({ id: i + 1, ...t }) as chrome.tabs.Tab),
    ),
  };
}

describe("handleTabList", () => {
  it("returns invalid_params for unknown scope values", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([10]) });
    await sm.start("aa11");
    const res = await handleTabList(
      sm,
      { session_id: "aa11", scope: "private" } as unknown as Parameters<typeof handleTabList>[1],
      fakeChromeTabsApi([]),
    );
    expect(res).toMatchObject({ code: "invalid_params" });
  });

  it("default scope=all unions user and agent tabs when scope is omitted", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const tabs = fakeChromeTabsApi([
      { windowId: 100, url: "chrome://newtab/", title: "Agent New Tab", active: true },
      { windowId: 200, url: "https://example.com", title: "Example", active: true },
    ]);
    const res = await handleTabList(sm, { session_id: "aa11" }, tabs);
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tabs).toHaveLength(2);
    expect(res.tabs.map((t) => t.scope).sort()).toEqual(["agent", "user"]);
  });

  it("scope=user excludes the requesting session's Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const tabs = fakeChromeTabsApi([
      { windowId: 100, url: "chrome://newtab/", title: "Agent New Tab", active: true },
      { windowId: 200, url: "https://example.com", title: "Example", active: true },
      { windowId: 200, url: "https://github.com", title: "GitHub", active: false },
    ]);
    const res = await handleTabList(sm, { session_id: "aa11", scope: "user" }, tabs);
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tabs).toHaveLength(2);
    expect(res.tabs.every((t) => t.scope === "user")).toBe(true);
    expect(res.tabs.map((t) => t.url)).toEqual(["https://example.com", "https://github.com"]);
  });

  it("scope=agent returns only the requesting session's Agent Window tabs", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const tabs = fakeChromeTabsApi([
      { windowId: 100, url: "chrome://newtab/", title: "Agent" },
      { windowId: 200, url: "https://example.com" },
    ]);
    const res = await handleTabList(sm, { session_id: "aa11", scope: "agent" }, tabs);
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tabs).toHaveLength(1);
    expect(res.tabs[0]).toMatchObject({ scope: "agent", url: "chrome://newtab/" });
  });

  it("hides other sessions' Agent Window tabs from scope=all (cross-session isolation)", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11"); // agent window 100
    await sm.start("bb22"); // agent window 200
    const tabs = fakeChromeTabsApi([
      { windowId: 100, url: "chrome://newtab/" }, // aa11's agent window
      { windowId: 200, url: "https://internal-tools/" }, // bb22's agent window — must be hidden from aa11
      { windowId: 300, url: "https://example.com" },
    ]);
    const res = await handleTabList(sm, { session_id: "aa11", scope: "all" }, tabs);
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tabs.map((t) => t.url).sort()).toEqual(["chrome://newtab/", "https://example.com"]);
  });
});

// ---------------------------------------------------------------------------
// M8 helpers
// ---------------------------------------------------------------------------

interface FakeTabState {
  tabs: Map<number, chrome.tabs.Tab>;
  nextTabId: number;
  windowsClosed: Set<number>;
}

function makeTabMutationApi(state: FakeTabState): {
  api: TabMutationApi;
  spies: {
    create: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    move: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    group: ReturnType<typeof vi.fn>;
  };
} {
  const create = vi.fn(async (props: chrome.tabs.CreateProperties) => {
    const id = state.nextTabId++;
    const tab = {
      id,
      windowId: props.windowId ?? 1,
      url: props.url ?? "",
      pendingUrl: props.url,
      active: props.active ?? true,
      index: props.index ?? state.tabs.size,
    } as chrome.tabs.Tab;
    state.tabs.set(id, tab);
    return tab;
  });
  const remove = vi.fn(async (tabId: number) => {
    state.tabs.delete(tabId);
  });
  const update = vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
    const t = state.tabs.get(tabId);
    if (!t) throw new Error(`update: tab ${tabId} not found`);
    if (props.active !== undefined) (t as { active?: boolean }).active = props.active;
    if (props.pinned !== undefined) (t as { pinned?: boolean }).pinned = props.pinned;
    return t;
  });
  const get = vi.fn(async (tabId: number) => {
    const t = state.tabs.get(tabId);
    if (!t) throw new Error(`get: tab ${tabId} not found`);
    return t;
  });
  const move = vi.fn(async (tabId: number, props: chrome.tabs.MoveProperties) => {
    const t = state.tabs.get(tabId);
    if (!t) throw new Error(`move: tab ${tabId} not found`);
    if (typeof props.windowId === "number") {
      if (state.windowsClosed.has(props.windowId)) {
        throw new Error(`move: window ${props.windowId} closed`);
      }
      (t as { windowId?: number }).windowId = props.windowId;
    }
    if (typeof props.index === "number") {
      (t as { index?: number }).index = props.index === -1 ? 999 : props.index;
    }
    return t;
  });
  const query = vi.fn(async (queryInfo: chrome.tabs.QueryInfo) =>
    [...state.tabs.values()].filter(
      (t) => queryInfo.windowId === undefined || t.windowId === queryInfo.windowId,
    ),
  );
  const group = vi.fn(async (options: chrome.tabs.GroupOptions) => {
    const gid = typeof options.groupId === "number" ? options.groupId : 1;
    const ids = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
    for (const id of ids) {
      if (typeof id === "number") {
        const t = state.tabs.get(id);
        if (t) (t as { groupId?: number }).groupId = gid;
      }
    }
    return gid;
  });
  return {
    api: { create, remove, update, get, move, query, group },
    spies: { create, remove, update, get, move, query, group },
  };
}

function makeWindowsApi(
  state: FakeTabState,
  opts?: { lastFocused?: number | null; createWindowId?: number },
): {
  api: ChromeWindowsApi;
  spies: {
    get: ReturnType<typeof vi.fn>;
    lastFocused: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  };
} {
  const get = vi.fn(async (windowId: number) => {
    if (state.windowsClosed.has(windowId)) {
      throw new Error(`window ${windowId} closed`);
    }
    return { id: windowId } as chrome.windows.Window;
  });
  const lastFocused = vi.fn(async () => {
    if (opts?.lastFocused === null) {
      throw new Error("no last focused window");
    }
    return { id: opts?.lastFocused ?? 500 } as chrome.windows.Window;
  });
  const create = vi.fn(async (_props: chrome.windows.CreateData) => {
    const id = opts?.createWindowId ?? 999;
    return { id } as chrome.windows.Window;
  });
  const remove = vi.fn(async (windowId: number) => {
    state.windowsClosed.add(windowId);
  });
  return {
    api: { get, getLastFocused: lastFocused, create, remove },
    spies: { get, lastFocused, create, remove },
  };
}

describe("handleTabCreate", () => {
  it("creates a tab inside the requesting session's Agent Window with the default URL", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 10, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabCreate(sm, { session_id: "aa11" }, { tabs: api });
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(spies.create).toHaveBeenCalledWith({
      windowId: 100,
      url: NEW_TAB_DEFAULT_URL,
      active: true,
    });
    expect(res).toMatchObject({ tab_id: 10, window_id: 100 });
    expect(sm.get("aa11")?.agentCreatedTabs.has(10)).toBe(true);
  });

  it("forwards explicit url + index + active=false", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 10, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabCreate(
      sm,
      {
        session_id: "aa11",
        url: "https://example.com/",
        active: false,
        index: 2,
      },
      { tabs: api },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(spies.create).toHaveBeenCalledWith({
      windowId: 100,
      url: "https://example.com/",
      active: false,
      index: 2,
    });
    expect(res.url).toBe("https://example.com/");
  });

  it("rejects negative index", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 10, windowsClosed: new Set() };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabCreate(sm, { session_id: "aa11", index: -1 }, { tabs: api });
    expect(res).toMatchObject({ code: "invalid_params" });
  });

  it("does not claim any tab when chrome.tabs.create fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 10, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    spies.create.mockRejectedValueOnce(new Error("chrome.tabs.create failed"));

    const res = await handleTabCreate(sm, { session_id: "aa11" }, { tabs: api });
    expect(res).toMatchObject({ code: "protocol_error" });

    expect(sm.get("aa11")?.agentCreatedTabs).toEqual(new Set([1]));
  });

  it("claims the returned id even when a user tab appears during tab creation", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 10, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    let resolveCreate!: (tab: chrome.tabs.Tab) => void;
    const createResult = new Promise<chrome.tabs.Tab>((resolve) => {
      resolveCreate = resolve;
    });
    spies.create.mockImplementationOnce(() => createResult);

    const pending = handleTabCreate(sm, { session_id: "aa11" }, { tabs: api });
    // A user can create an unrelated same-window tab while Chrome is still
    // resolving the agent request. There is no pending slot for it to steal.
    expect(ctx.agentCreatedTabs.has(99)).toBe(false);
    resolveCreate({ id: 10, windowId: 100, active: true } as chrome.tabs.Tab);

    await expect(pending).resolves.toMatchObject({ tab_id: 10 });
    expect(ctx.agentCreatedTabs.has(10)).toBe(true);
    expect(ctx.agentCreatedTabs.has(99)).toBe(false);
  });

  it("creates inactive then activates via chrome.tabs.update, removing the tab if activation fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const create = vi.fn(async (props: chrome.tabs.CreateProperties) => ({
      id: 21,
      windowId: props.windowId ?? 100,
      url: props.url,
      active: props.active ?? false,
    }));
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error("tab gone"))
      .mockImplementationOnce(async (id: number, props: chrome.tabs.UpdateProperties) => ({
        id,
        windowId: 100,
        url: NEW_TAB_DEFAULT_URL,
        active: props.active ?? true,
      }));
    const remove = vi.fn(async () => {});
    vi.stubGlobal("chrome", { tabs: { create, update, remove } });
    try {
      const failed = await handleTabCreate(sm, { session_id: "aa11" });
      expect(failed).toMatchObject({ code: "protocol_error", message: "tab gone" });
      expect(remove).toHaveBeenCalledWith(21);
      expect(sm.get("aa11")?.agentCreatedTabs.has(21)).toBe(false);

      const ok = await handleTabCreate(sm, { session_id: "aa11" });
      expect(ok).toEqual({ tab_id: 21, window_id: 100, url: NEW_TAB_DEFAULT_URL });
      expect(create).toHaveBeenLastCalledWith({
        windowId: 100,
        url: NEW_TAB_DEFAULT_URL,
        active: false,
      });
      expect(update).toHaveBeenLastCalledWith(21, { active: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("handleTabClose", () => {
  it("does not infer remote popup ownership from its opener and explains how to borrow it", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]), remote: () => true });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[5, { id: 5, windowId: 100, openerTabId: 1 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    expect(
      await handleTabClose(sm, { session_id: "aa11", tab_id: 5 }, { tabs: api }),
    ).toMatchObject({ code: "permission_denied" });
    const approval = vi.fn(async () => true);
    expect(
      await handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 5 },
        { tabs: api, approveBorrow: approval },
      ),
    ).toMatchObject({
      code: "invalid_params",
      message: expect.stringContaining("regular browser window"),
    });
    expect(ctx.agentCreatedTabs.has(5)).toBe(false);
    expect(spies.remove).not.toHaveBeenCalled();
    expect(approval).not.toHaveBeenCalled();
  });
  it("removes an agent-controlled tab inside the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(5);
    const state: FakeTabState = {
      tabs: new Map([[5, { id: 5, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabClose(sm, { session_id: "aa11", tab_id: 5 }, { tabs: api });
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tab_id).toBe(5);
    expect(spies.remove).toHaveBeenCalledWith(5);
  });

  it("refuses to close an unmanaged user-opened tab inside the Agent Window in local sessions", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [1, { id: 1, windowId: 100, active: true } as chrome.tabs.Tab],
        [5, { id: 5, windowId: 100, active: false } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabClose(sm, { session_id: "aa11", tab_id: 5 }, { tabs: api });
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
    expect(ctx.agentCreatedTabs.has(5)).toBe(false);
    expect(spies.remove).not.toHaveBeenCalled();
  });

  it("rejects closing a borrowed tab — caller must tab_return first", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(8, { tabId: 8, originalWindowId: 200, originalIndex: 3 });
    const state: FakeTabState = {
      tabs: new Map([[8, { id: 8, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabClose(sm, { session_id: "aa11", tab_id: 8 }, { tabs: api });
    expect(res).toMatchObject({ code: "invalid_params" });
    expect(spies.remove).not.toHaveBeenCalled();
  });

  it("refuses to close a tab outside the Agent Window with permission_denied", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[9, { id: 9, windowId: 200 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabClose(sm, { session_id: "aa11", tab_id: 9 }, { tabs: api });
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
  });

  it("rejects when another session has borrowed the tab", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11");
    const ctxB = await sm.start("bb22");
    ctxB.borrowedTabs.set(7, { tabId: 7, originalWindowId: 300, originalIndex: 1 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabClose(sm, { session_id: "aa11", tab_id: 7 }, { tabs: api });
    expect(res).toMatchObject({ code: "permission_denied", data: { reason: "borrow_conflict" } });
  });
});

describe("handleTabClose last-tab window cleanup (issues #272, #826)", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function setup(tabIds = [5]) {
    const agentWindow = fakeAgentWindow([100]);
    agentWindow.ensureActiveTab = vi.fn(async () => 5);
    const manager = new SessionManager({ agentWindow });
    const ctx = await manager.start("aa11");
    const state: FakeTabState = {
      tabs: new Map(tabIds.map((id) => [id, { id, windowId: 100 } as chrome.tabs.Tab])),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api: tabs, spies } = makeTabMutationApi(state);
    const { api: windows } = makeWindowsApi(state);
    const tabsQuery = {
      query: vi.fn(async (_query: chrome.tabs.QueryInfo) => [...state.tabs.values()]),
    };
    return { manager, ctx, state, spies, deps: { tabs, tabsQuery, windows } };
  }

  it.each([
    { browser: "Chrome", userAgent: "Chrome/150.0.0.0 Safari/537.36" },
    { browser: "Edge", userAgent: "Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0" },
    { browser: "Yandex", userAgent: "Chrome/150.0.0.0 YaBrowser/26.8.0.0" },
    {
      browser: "360 Extreme Browser X",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    },
  ])("closes the final tab through its window on $browser and leaves onRemoved cleanup enabled", async ({
    userAgent,
  }) => {
    vi.stubGlobal("navigator", { userAgent });
    const f = await setup();
    vi.mocked(f.deps.windows.remove).mockImplementation(async (windowId) => {
      expect(windowId).toBe(100);
      expect(f.manager.isWindowCloseExpected(f.ctx)).toBe(false);
    });
    expect(await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps)).toEqual({
      tab_id: 5,
    });
    expect(f.deps.tabsQuery.query).toHaveBeenCalledExactlyOnceWith({ windowId: 100 });
    expect(f.deps.windows.remove).toHaveBeenCalledExactlyOnceWith(100);
    expect(f.spies.remove).not.toHaveBeenCalled();
    expect(f.ctx.agentCreatedTabs.has(5)).toBe(false);
  });

  it("removes only the requested tab when another tab remains", async () => {
    const f = await setup([5, 99]);
    expect(await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps)).toEqual({
      tab_id: 5,
    });
    expect(f.spies.remove).toHaveBeenCalledExactlyOnceWith(5);
    expect(f.deps.windows.remove).not.toHaveBeenCalled();
    expect([...f.state.tabs.keys()]).toEqual([99]);
  });

  it("does not close anything if querying the window fails", async () => {
    const f = await setup();
    f.deps.tabsQuery.query.mockRejectedValueOnce(new Error("query failed"));
    expect(await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps)).toEqual({
      code: "protocol_error",
      message: "query failed",
    });
    expect(f.spies.remove).not.toHaveBeenCalled();
    expect(f.deps.windows.remove).not.toHaveBeenCalled();
    expect(f.ctx.agentCreatedTabs.has(5)).toBe(true);
  });

  it("keeps a failed window close retryable", async () => {
    const f = await setup();
    vi.mocked(f.deps.windows.remove).mockRejectedValueOnce(new Error("close failed"));
    expect(await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps)).toEqual({
      code: "protocol_error",
      message: "close failed",
    });
    expect(f.ctx.agentCreatedTabs.has(5)).toBe(true);
    expect(f.manager.has("aa11")).toBe(true);
    expect(f.spies.remove).not.toHaveBeenCalled();
    expect(await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps)).toEqual({
      tab_id: 5,
    });
    expect(f.ctx.agentCreatedTabs.has(5)).toBe(false);
  });

  it("honors cancellation during the last-tab query", async () => {
    const f = await setup();
    const controller = new AbortController();
    f.deps.tabsQuery.query.mockImplementationOnce(async () => {
      controller.abort();
      return [...f.state.tabs.values()];
    });
    expect(
      await handleTabClose(
        f.manager,
        { session_id: "aa11", tab_id: 5 },
        { ...f.deps, signal: controller.signal },
      ),
    ).toMatchObject({ code: "cancelled" });
    expect(f.spies.remove).not.toHaveBeenCalled();
    expect(f.deps.windows.remove).not.toHaveBeenCalled();
    expect(f.ctx.agentCreatedTabs.has(5)).toBe(true);
  });

  it("still requires returning a borrowed tab before closing it", async () => {
    const f = await setup();
    f.ctx.borrowedTabs.set(5, { tabId: 5, originalWindowId: 200, originalIndex: 0 });
    expect(
      await handleTabClose(f.manager, { session_id: "aa11", tab_id: 5 }, f.deps),
    ).toMatchObject({
      code: "invalid_params",
    });
    expect(f.spies.remove).not.toHaveBeenCalled();
    expect(f.deps.tabsQuery.query).not.toHaveBeenCalled();
    expect(f.deps.windows.remove).not.toHaveBeenCalled();
  });
});

describe("handleTabSelect", () => {
  it("activates an agent-controlled tab inside the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.agentCreatedTabs.add(3);
    const state: FakeTabState = {
      tabs: new Map([[3, { id: 3, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabSelect(sm, { session_id: "aa11", tab_id: 3 }, { tabs: api });
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toEqual({ tab_id: 3, window_id: 100 });
    expect(spies.update).toHaveBeenCalledWith(3, { active: true });
  });

  it("refuses to select an unmanaged user-opened tab inside the Agent Window in local sessions", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[3, { id: 3, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabSelect(sm, { session_id: "aa11", tab_id: 3 }, { tabs: api });
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
    expect(spies.update).not.toHaveBeenCalled();
  });

  it("rejects activating a tab in a different session's Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11");
    await sm.start("bb22");
    const state: FakeTabState = {
      tabs: new Map([[3, { id: 3, windowId: 200 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabSelect(sm, { session_id: "aa11", tab_id: 3 }, { tabs: api });
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
  });

  it("rejects a borrowed tab that is no longer in the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(3, { tabId: 3, originalWindowId: 200, originalIndex: 0 });
    const state: FakeTabState = {
      tabs: new Map([[3, { id: 3, windowId: 200 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabSelect(sm, { session_id: "aa11", tab_id: 3 }, { tabs: api });
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
  });
});

describe("handleTabBorrow", () => {
  it.each([
    { sessionIncognito: true, tabIncognito: false },
    { sessionIncognito: true, tabIncognito: true },
    { sessionIncognito: false, tabIncognito: true },
  ])("rejects incognito borrowing before asking or moving ($sessionIncognito, $tabIncognito)", async ({
    sessionIncognito,
    tabIncognito,
  }) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11", { incognito: sessionIncognito });
    const state: FakeTabState = {
      tabs: new Map([
        [7, { id: 7, windowId: 200, index: 0, incognito: tabIncognito } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const approveBorrow = vi.fn(async () => true);
    expect(
      await handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 7, confirm: false },
        { tabs: api, approveBorrow },
      ),
    ).toMatchObject({
      code: "permission_denied",
      data: { reason: "incognito_borrow_disabled" },
    });
    expect(approveBorrow).not.toHaveBeenCalled();
    expect(spies.move).not.toHaveBeenCalled();
    expect(ctx.borrowedTabs.size).toBe(0);
    expect(sm.findBorrowingSession(7, null)).toBeNull();
  });

  it("reports an unknown effect when cancellation rollback fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const abort = new AbortController();
    spies.move.mockImplementationOnce(async () => {
      abort.abort();
      return {} as chrome.tabs.Tab;
    });
    spies.move.mockRejectedValueOnce(new Error("Original window closed"));
    expect(
      await handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 7, confirm: false },
        { tabs: api, signal: abort.signal, approveBorrow: async () => true },
      ),
    ).toMatchObject({
      data: { reason: "borrow_outcome_unknown", effect_state: "unknown", original_window_id: 200 },
    });
  });

  it("does not issue a compensating move after the borrowing session ends", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    spies.move.mockImplementationOnce(async (id, props) => {
      await sm.stop("aa11");
      return { id, windowId: props.windowId } as chrome.tabs.Tab;
    });
    expect(
      await handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 7, confirm: false },
        { tabs: api, approveBorrow: async () => true },
      ),
    ).toMatchObject({ code: "cancelled" });
    expect(spies.move).toHaveBeenCalledExactlyOnceWith(7, { windowId: 100, index: -1 });
  });

  it.each([
    undefined,
    false,
    true,
  ])("legacy confirm=%s cannot bypass the browser approver", async (confirm) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    Object.assign(sm.get("aa11")!, { unattended: true });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    let respond!: (allowed: boolean) => void;
    const approveBorrow = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          respond = resolve;
        }),
    );
    const pending = handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7, confirm },
      { tabs: api, approveBorrow },
    );
    await vi.waitFor(() => expect(approveBorrow).toHaveBeenCalledOnce());
    expect(spies.move).not.toHaveBeenCalled();
    respond(false);
    expect(await pending).toMatchObject({ code: "cancelled", data: { reason: "user_denied" } });
    expect(spies.move).not.toHaveBeenCalled();
  });

  it("missing approval wiring never silently borrows a user tab", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const { api, spies } = makeTabMutationApi({
      tabs: new Map([[7, { id: 7, windowId: 200, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    });
    expect(
      await handleTabBorrow(sm, { session_id: "aa11", tab_id: 7, confirm: false }, { tabs: api }),
    ).toMatchObject({ code: "permission_denied", data: { reason: "confirmation_ui_unavailable" } });
    expect(spies.move).not.toHaveBeenCalled();
  });

  it("returns an existing successful borrow without moving or asking again", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const approveBorrow = vi.fn().mockResolvedValue(true);
    const first = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow },
    );
    expect(
      await handleTabBorrow(sm, { session_id: "aa11", tab_id: 7 }, { tabs: api, approveBorrow }),
    ).toEqual(first);
    expect(approveBorrow).toHaveBeenCalledTimes(1);
    expect(spies.move).toHaveBeenCalledTimes(1);
  });

  it("does not create a second prompt while the same session is awaiting consent", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    let allow!: (value: boolean) => void;
    const approveBorrow = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          allow = resolve;
        }),
    );
    const pending = handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow },
    );
    await vi.waitFor(() => expect(allow).toBeDefined());
    expect(
      await handleTabBorrow(sm, { session_id: "aa11", tab_id: 7 }, { tabs: api, approveBorrow }),
    ).toMatchObject({ data: { reason: "borrow_in_progress" } });
    allow(true);
    expect(await pending).toMatchObject({ tab_id: 7 });
    expect(approveBorrow).toHaveBeenCalledTimes(1);
    expect(spies.move).toHaveBeenCalledTimes(1);
  });

  it("ignores late consent after cancellation and releases the pending reservation", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    let allow!: (value: boolean) => void;
    const signal = new AbortController();
    const pending = handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      {
        tabs: api,
        signal: signal.signal,
        approveBorrow: () =>
          new Promise<boolean>((resolve) => {
            allow = resolve;
          }),
      },
    );
    await vi.waitFor(() => expect(allow).toBeDefined());
    signal.abort();
    allow(true);
    expect(await pending).toMatchObject({ code: "cancelled" });
    expect(spies.move).not.toHaveBeenCalled();
    expect(
      await handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 7, confirm: false },
        { tabs: api, approveBorrow: async () => true },
      ),
    ).toMatchObject({ tab_id: 7 });
  });

  it("moves the tab into the Agent Window and records the original position", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 4 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toEqual({
      tab_id: 7,
      original_window_id: 200,
      original_index: 4,
      agent_window_id: 100,
    });
    expect(ctx.borrowedTabs.get(7)).toEqual({
      tabId: 7,
      originalWindowId: 200,
      originalIndex: 4,
    });
    expect(spies.move).toHaveBeenCalledWith(7, { windowId: 100, index: -1 });
    expect(spies.update).toHaveBeenCalledWith(7, { active: true });
  });

  it("refuses to borrow a tab already inside the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    // Issue #465 §6: the borrow rejection carries a stable reason so the
    // CLI explains that a user must move the tab out of the Agent Window
    // first, instead of falling back to generic invalid-parameters copy.
    expect(res).toMatchObject({
      code: "invalid_params",
      data: { reason: "borrow_agent_window_tab" },
    });
    expect((res as { message?: unknown }).message).toContain("already lives in the Agent Window");
  });

  it("refuses to borrow a tab already held by another session", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11");
    const ctxB = await sm.start("bb22");
    ctxB.borrowedTabs.set(7, { tabId: 7, originalWindowId: 300, originalIndex: 1 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    expect(res).toMatchObject({ code: "permission_denied", data: { reason: "borrow_conflict" } });
  });

  it("allows only one concurrent borrow of the same tab across sessions", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11");
    await sm.start("bb22");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 300, index: 1 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);

    const [a, b] = await Promise.all([
      handleTabBorrow(
        sm,
        { session_id: "aa11", tab_id: 7 },
        { tabs: api, approveBorrow: async () => true },
      ),
      handleTabBorrow(
        sm,
        { session_id: "bb22", tab_id: 7 },
        { tabs: api, approveBorrow: async () => true },
      ),
    ]);

    const results = [a, b];
    expect(results.filter((r) => !("code" in r))).toHaveLength(1);
    expect(results.filter((r) => "code" in r && r.code === "permission_denied")).toHaveLength(1);
    expect(sm.list().filter((ctx) => ctx.borrowedTabs.has(7))).toHaveLength(1);
  });

  it("refuses to borrow a tab inside another session's Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    await sm.start("aa11");
    await sm.start("bb22");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
  });

  it("returns cancelled when the approver declines", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => false },
    );
    expect(res).toMatchObject({ code: "cancelled" });
    expect(ctx.borrowedTabs.has(7)).toBe(false);
    expect(spies.move).not.toHaveBeenCalled();
  });

  it("discards the legacy confirm input and treats approver errors as cancellation", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 200, index: 0 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const approveBorrow = vi.fn(async (_ctx: unknown) => {
      throw new Error("confirmation dismissed");
    });

    const res = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7, confirm: true },
      { tabs: api, approveBorrow },
    );

    expect(approveBorrow).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "aa11", tabId: 7 }),
    );
    expect(approveBorrow.mock.calls[0]?.[0]).not.toHaveProperty("confirm");
    expect(res).toMatchObject({ code: "cancelled" });
    expect(spies.move).not.toHaveBeenCalled();
  });
});

describe("handleTabReturn", () => {
  it.each([
    "not_found",
    "cdp_failed",
  ])("detaches after selector resolution fails with %s", async (code) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const { api: windows } = makeWindowsApi(state);
    const debuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_target: unknown, method: string) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") {
          if (code === "cdp_failed") throw new Error("selector query failed");
          return { nodeId: 0 };
        }
        return {};
      }),
      onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
    };
    const cdp = new ChromiumCdp(debuggerApi as unknown as CdpDebuggerApi);

    const hover = await handleHover(
      sm,
      { session_id: "aa11", tab_id: 7, selector: "#missing" },
      {
        cdp,
        tabsApi: { get: api.get, query: vi.fn(async () => []) },
      },
    );
    expect(hover).toMatchObject({ code });
    expect(cdp.isAttached(7)).toBe(true);

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      {
        tabs: api,
        windows,
        cdp,
        agentOverlayReset: { resetAgentOverlays: vi.fn(async () => {}) },
      },
    );
    expect(returned).toMatchObject({ returned_to_window_id: 200 });
    expect(ctx.borrowedTabs.has(7)).toBe(false);
    expect(cdp.isAttached(7)).toBe(false);
    expect(debuggerApi.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 7 });
    cdp.dispose();
  });

  it("honours cancellation while preparing a validated return", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windows } = makeWindowsApi(state);
    const controller = new AbortController();
    const beforeReturn = vi.fn(async () => {
      controller.abort();
    });
    const result = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      {
        tabs: api,
        windows,
        signal: controller.signal,
        beforeReturn,
      },
    );

    expect(result).toMatchObject({ code: "cancelled" });
    expect(beforeReturn).toHaveBeenCalledExactlyOnceWith("aa11", 7);
    expect(spies.move).not.toHaveBeenCalled();
    expect(ctx.borrowedTabs.has(7)).toBe(true);
  });

  it.each([
    "original",
    "fallback",
    "cleanup_failed",
    "failed",
    "cancelled",
  ])("releases CDP only after a successful return (%s)", async (mode) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state, { lastFocused: 500 });
    const success = mode !== "failed" && mode !== "cancelled";
    if (mode === "fallback") spies.move.mockRejectedValueOnce(new Error("original move failed"));
    if (mode === "failed") spies.move.mockRejectedValue(new Error("move failed"));
    let windowAtRelease: number | undefined;
    const cdp = {
      releaseSessionTab: vi.fn(async () => {
        windowAtRelease = state.tabs.get(7)?.windowId;
        if (mode === "cleanup_failed") throw new Error("debugger release failed");
      }),
    };
    const controller = new AbortController();
    if (mode === "cancelled") controller.abort();

    const result = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      {
        tabs: api,
        windows: windowsApi,
        cdp,
        signal: controller.signal,
        agentOverlayReset: { resetAgentOverlays: vi.fn(async () => {}) },
      },
    );

    expect("code" in result).toBe(!success);
    expect(ctx.borrowedTabs.has(7)).toBe(!success);
    expect(cdp.releaseSessionTab).toHaveBeenCalledTimes(success ? 1 : 0);
    if (success) {
      expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 7);
      expect(windowAtRelease).toBe(mode === "fallback" ? 500 : 200);
      expect(spies.move).toHaveBeenCalledTimes(mode === "fallback" ? 2 : 1);
    }
  });

  it("returns the tab to its original window/index and clears borrowedTabs", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100, index: 999 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state);
    winSpies.lastFocused.mockResolvedValue({ id: 500, type: "normal", incognito: true });
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_to_window_id).toBe(200);
    expect(res.returned_to_index).toBe(4);
    expect(res.fallback).toBeUndefined();
    expect(ctx.borrowedTabs.has(7)).toBe(false);
    expect(spies.move).toHaveBeenCalledWith(7, { windowId: 200, index: 4 });
    expect(winSpies.lastFocused).not.toHaveBeenCalled();
  });

  it("resets agent overlays in a returned tab after a successful tab_return", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100, index: 999 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);
    const agentOverlayReset = {
      resetAgentOverlays: vi.fn(async () => {}),
    } satisfies AgentOverlayResetApi;

    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi, agentOverlayReset },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(agentOverlayReset.resetAgentOverlays).toHaveBeenCalledWith(7, "aa11");
  });

  it.each([
    false,
    true,
  ])("returns to a normal fallback when the original is gone (last incognito=%s)", async (incognito) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([200]),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, { lastFocused: 500 });
    winSpies.lastFocused.mockResolvedValue({ id: 500, type: "normal", incognito });
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const windowId = incognito ? 999 : 500;
    expect(res.returned_to_window_id).toBe(windowId);
    expect(res.fallback).toBe(true);
    expect(ctx.borrowedTabs.has(7)).toBe(false);
    expect(spies.move).toHaveBeenCalledExactlyOnceWith(7, { windowId, index: incognito ? 0 : -1 });
    if (incognito) {
      expect(winSpies.create).toHaveBeenCalledExactlyOnceWith({
        url: NEW_TAB_DEFAULT_URL,
        focused: false,
        incognito: false,
      });
    } else {
      expect(winSpies.create).not.toHaveBeenCalled();
    }
  });

  it("creates a new window when no normal window remains", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([200]),
    };
    const { api } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: null,
      createWindowId: 777,
    });
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_to_window_id).toBe(777);
    expect(res.fallback).toBe(true);
    expect(winSpies.create).toHaveBeenCalledOnce();
  });

  it("closes a newly created fallback window when cancellation wins before the move", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([200]),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: 100,
      createWindowId: 777,
    });
    let resolveCreate: (window: chrome.windows.Window) => void = () => {};
    winSpies.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const controller = new AbortController();

    const pending = handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi, signal: controller.signal },
    );
    await vi.waitFor(() => expect(winSpies.create).toHaveBeenCalledOnce());
    controller.abort();
    resolveCreate({ id: 777 } as chrome.windows.Window);

    await expect(pending).resolves.toMatchObject({ code: "cancelled" });
    expect(winSpies.remove).toHaveBeenCalledWith(777);
    expect(spies.move).not.toHaveBeenCalled();
    expect(ctx.borrowedTabs.has(7)).toBe(true);
  });

  it("surfaces the fallback window id when cancellation cleanup fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([200]),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: 100,
      createWindowId: 777,
    });
    let resolveCreate: (window: chrome.windows.Window) => void = () => {};
    winSpies.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    winSpies.remove.mockRejectedValueOnce(new Error("window removal denied"));
    const controller = new AbortController();

    const pending = handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi, signal: controller.signal },
    );
    await vi.waitFor(() => expect(winSpies.create).toHaveBeenCalledOnce());
    controller.abort();
    resolveCreate({ id: 777 } as chrome.windows.Window);

    await expect(pending).resolves.toMatchObject({
      code: "protocol_error",
      data: { reason: "cleanup_failed", resource_type: "window", resource_id: 777 },
      message: expect.stringMatching(/fallback window 777.*window removal denied/),
    });
    expect(spies.move).not.toHaveBeenCalled();
    expect(ctx.borrowedTabs.has(7)).toBe(true);
  });

  it("falls back to a new window when getLastFocused only returns the Agent Window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([200]),
    };
    const { api } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: 100,
      createWindowId: 777,
    });
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_to_window_id).toBe(777);
    expect(winSpies.create).toHaveBeenCalledOnce();
  });

  it("does not fall back into another session's Agent Window (creates a new window instead)", async () => {
    // Regression: a returned borrowed tab whose original window is gone
    // must never be parked in *another* session's Agent Window. Agent
    // Windows are `type: "normal"`, so getLastFocused({windowTypes:
    // ["normal"]}) can return session bb22's window (200). Without the
    // isAgentWindowId guard the tab would be moved into window 200,
    // letting bb22 write to it and destroying it when bb22 stops.
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 200]) });
    const ctx = await sm.start("aa11");
    await sm.start("bb22"); // owns Agent Window 200
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 300, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([300]),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: 200, // session bb22's Agent Window
      createWindowId: 777,
    });
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.returned_to_window_id).toBe(777);
    expect(res.fallback).toBe(true);
    expect(winSpies.create).toHaveBeenCalledOnce();
    expect(spies.move).not.toHaveBeenCalledWith(7, expect.objectContaining({ windowId: 200 }));
  });

  it("returnBorrowedTab honours an explicit isAgentWindowId predicate", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 300, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set([300]),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, {
      lastFocused: 555,
      createWindowId: 777,
    });
    const res = await returnBorrowedTab(ctx, 7, {
      tabs: api,
      windows: windowsApi,
      isAgentWindowId: (windowId) => windowId === 555,
    });
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.toWindowId).toBe(777);
    expect(res.fallback).toBe(true);
    expect(winSpies.create).toHaveBeenCalledOnce();
    expect(spies.move).not.toHaveBeenCalledWith(7, expect.objectContaining({ windowId: 555 }));
  });

  it("returns not_found when the tab is not borrowed by this session", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 50, windowsClosed: new Set() };
    const { api } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);
    const res = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 9999 },
      { tabs: api, windows: windowsApi },
    );
    expect(res).toMatchObject({ code: "not_found" });
  });

  it("returnBorrowedTab surfaces a chrome.tabs.move failure as cdp_failed", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    api.move = vi.fn(async () => {
      throw new Error("simulated move failure");
    });
    const { api: windowsApi } = makeWindowsApi(state);
    const res = await returnBorrowedTab(ctx, 7, {
      tabs: api,
      windows: windowsApi,
      isAgentWindowId: (id) => sm.findByWindowId(id) !== null,
    });
    expect(res).toMatchObject({ code: "cdp_failed" });
  });

  it("falls back to a new window when moving back to the original position fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const state: FakeTabState = {
      tabs: new Map([[7, { id: 7, windowId: 100 } as chrome.tabs.Tab]]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    spies.move.mockImplementationOnce(async () => {
      throw new Error("original index no longer valid");
    });
    const { api: windowsApi } = makeWindowsApi(state, {
      lastFocused: 100,
      createWindowId: 777,
    });

    const res = await returnBorrowedTab(ctx, 7, {
      tabs: api,
      windows: windowsApi,
      isAgentWindowId: (id) => sm.findByWindowId(id) !== null,
    });

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.toWindowId).toBe(777);
    expect(res.fallback).toBe(true);
    expect(spies.move).toHaveBeenLastCalledWith(7, { windowId: 777, index: 0 });
  });

  it("anchors return position to neighbor tabs and restores tab group and pinned state", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [5, { id: 5, windowId: 200, index: 0 } as chrome.tabs.Tab],
        [7, { id: 7, windowId: 200, index: 1, groupId: 12 } as chrome.tabs.Tab],
        [8, { id: 8, windowId: 200, index: 2 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);

    const borrowed = await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    expect(borrowed).toEqual({
      tab_id: 7,
      original_window_id: 200,
      original_index: 1,
      agent_window_id: 100,
    });
    expect(ctx.borrowedTabs.get(7)).toEqual({
      tabId: 7,
      originalWindowId: 200,
      originalIndex: 1,
      leftNeighborTabId: 5,
      leftNeighborTabIds: [5],
      rightNeighborTabId: 8,
      rightNeighborTabIds: [8],
      originalGroupId: 12,
    });

    // Simulate user opening two new tabs before tab 5 while tab 7 is borrowed.
    state.tabs.set(20, { id: 20, windowId: 200, index: 0 } as chrome.tabs.Tab);
    state.tabs.set(21, { id: 21, windowId: 200, index: 1 } as chrome.tabs.Tab);
    (state.tabs.get(5) as { index?: number }).index = 2;
    (state.tabs.get(8) as { index?: number }).index = 3;

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    expect(returned).toEqual({
      tab_id: 7,
      returned_to_window_id: 200,
      returned_to_index: 3,
    });
    expect(spies.move).toHaveBeenLastCalledWith(7, { windowId: 200, index: 3 });
    expect(spies.group).toHaveBeenCalledWith({ tabIds: [7], groupId: 12 });
  });

  it("falls back to rightNeighborTabId when leftNeighborTabId closed, and restores pinned tabs", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [5, { id: 5, windowId: 200, index: 0, pinned: true } as chrome.tabs.Tab],
        [7, { id: 7, windowId: 200, index: 1, pinned: true } as chrome.tabs.Tab],
        [8, { id: 8, windowId: 200, index: 2 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);

    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    expect(ctx.borrowedTabs.get(7)).toMatchObject({
      leftNeighborTabId: 5,
      rightNeighborTabId: 8,
      originalPinned: true,
    });

    // User closes tab 5 and inserts a new tab at index 0, shifting tab 8 to index 4.
    state.tabs.delete(5);
    (state.tabs.get(8) as { index?: number }).index = 4;

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    expect(returned).toEqual({
      tab_id: 7,
      returned_to_window_id: 200,
      returned_to_index: 4,
    });
    expect(spies.move).toHaveBeenLastCalledWith(7, { windowId: 200, index: 4 });
    expect(spies.update).toHaveBeenLastCalledWith(7, { pinned: true });
    expect(spies.group).not.toHaveBeenCalled();
  });

  it("returns the middle tab of a group without splitting the group or falling back to another window", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [5, { id: 5, windowId: 200, index: 0, groupId: 12 } as chrome.tabs.Tab],
        [7, { id: 7, windowId: 200, index: 1, groupId: 12 } as chrome.tabs.Tab],
        [8, { id: 8, windowId: 200, index: 2, groupId: 12 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state, { lastFocused: 500 });

    // Simulate Chrome's group continuity enforcement: an ungrouped tab cannot move
    // directly to an index between two tabs of the same group.
    spies.move.mockImplementation(async (tabId: number, props: chrome.tabs.MoveProperties) => {
      const t = state.tabs.get(tabId)!;
      const destWindowId = props.windowId ?? t.windowId;
      const destIndex = props.index ?? t.index;
      if (destWindowId === 200 && destIndex === 1 && (t.groupId ?? -1) !== 12) {
        throw new Error("Cannot move the tab(s) as it would split a tab group");
      }
      if (props.windowId !== undefined && props.windowId !== t.windowId) {
        (t as { windowId?: number; groupId?: number }).windowId = props.windowId;
        (t as { groupId?: number }).groupId = -1;
      }
      if (typeof props.index === "number") {
        (t as { index?: number }).index = props.index === -1 ? 999 : props.index;
      }
      return t;
    });

    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    // While tab 7 is in window 100, tab 8 shifts to index 1 in window 200.
    (state.tabs.get(8) as { index?: number }).index = 1;

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    expect(returned).toEqual({
      tab_id: 7,
      returned_to_window_id: 200,
      returned_to_index: 1,
    });
    expect(spies.move).toHaveBeenCalledWith(7, { windowId: 200, index: 2 });
    expect(spies.group).toHaveBeenCalledWith({ tabIds: [7], groupId: 12 });
    expect(spies.move).toHaveBeenLastCalledWith(7, { index: 1 });
  });

  it("follows a tab group moved to another user window during borrow", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [5, { id: 5, windowId: 200, index: 0, groupId: 12 } as chrome.tabs.Tab],
        [7, { id: 7, windowId: 200, index: 1, groupId: 12 } as chrome.tabs.Tab],
        [9, { id: 9, windowId: 200, index: 2, groupId: -1 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);

    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, approveBorrow: async () => true },
    );
    // User moves group 12 (tab 5) to window 300 while window 200 remains open with tab 9.
    (state.tabs.get(5) as { windowId?: number; index?: number }).windowId = 300;
    (state.tabs.get(5) as { index?: number }).index = 0;

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi },
    );
    expect(returned).toEqual({
      tab_id: 7,
      returned_to_window_id: 300,
      returned_to_index: 1,
    });
    expect(spies.move).toHaveBeenCalledWith(7, { windowId: 300, index: 1 });
    expect(spies.group).toHaveBeenCalledWith({ tabIds: [7], groupId: 12 });
  });

  it("preserves original order A B C D when adjacent tabs B and C are borrowed sequentially and returned in borrow order", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [1, { id: 1, windowId: 200, index: 0 } as chrome.tabs.Tab],
        [2, { id: 2, windowId: 200, index: 1 } as chrome.tabs.Tab],
        [3, { id: 3, windowId: 200, index: 2 } as chrome.tabs.Tab],
        [4, { id: 4, windowId: 200, index: 3 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);

    // Borrow B (tab 2)
    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 2 },
      { tabs: api, approveBorrow: async () => true },
    );
    (state.tabs.get(3) as { index?: number }).index = 1;
    (state.tabs.get(4) as { index?: number }).index = 2;

    // Borrow C (tab 3)
    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 3 },
      { tabs: api, approveBorrow: async () => true },
    );
    (state.tabs.get(4) as { index?: number }).index = 1;

    expect(ctx.borrowedTabs.get(3)?.leftNeighborTabIds).toEqual([2, 1]);

    // Return B first, then C (as session_stop does)
    const retB = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 2 },
      { tabs: api, windows: windowsApi },
    );
    expect(retB).toMatchObject({ returned_to_window_id: 200, returned_to_index: 1 });
    (state.tabs.get(4) as { index?: number }).index = 2;

    const retC = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 3 },
      { tabs: api, windows: windowsApi },
    );
    expect(retC).toMatchObject({ returned_to_window_id: 200, returned_to_index: 2 });
  });

  it("repositions a re-pinned tab back to its middle pinned index when Chrome initially pins it at the end of pinned tabs", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [1, { id: 1, windowId: 200, index: 0, pinned: true } as chrome.tabs.Tab],
        [2, { id: 2, windowId: 200, index: 1, pinned: true } as chrome.tabs.Tab],
        [3, { id: 3, windowId: 200, index: 2, pinned: true } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);

    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 2 },
      { tabs: api, approveBorrow: async () => true },
    );
    // In Chrome, moving tab 2 to Agent Window unpins it, and tab 3 shifts to index 1.
    (state.tabs.get(2) as { pinned?: boolean }).pinned = false;
    (state.tabs.get(3) as { index?: number }).index = 1;

    // Simulate Chrome clamping unpinned cross-window move to index 2 (after pinned tabs 1 and 3),
    // and keeping index 2 when update({ pinned: true }) is called.
    spies.move.mockImplementation(async (tabId: number, props: chrome.tabs.MoveProperties) => {
      const t = state.tabs.get(tabId)!;
      if (props.windowId !== undefined) (t as { windowId?: number }).windowId = props.windowId;
      if (!t.pinned && props.windowId === 200) {
        (t as { index?: number }).index = 2;
      } else if (typeof props.index === "number") {
        (t as { index?: number }).index = props.index;
      }
      return t;
    });

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 2 },
      { tabs: api, windows: windowsApi },
    );
    expect(returned).toEqual({
      tab_id: 2,
      returned_to_window_id: 200,
      returned_to_index: 1,
    });
    expect(spies.update).toHaveBeenCalledWith(2, { pinned: true });
    expect(spies.move).toHaveBeenLastCalledWith(2, { index: 1 });
  });

  it("recreates the tab group and restores its title/color when borrowing the last tab of a group destroyed it", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = {
      tabs: new Map([
        [5, { id: 5, windowId: 200, index: 0, groupId: -1 } as chrome.tabs.Tab],
        [7, { id: 7, windowId: 200, index: 1, groupId: 12 } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi } = makeWindowsApi(state);
    const tabGroups = {
      get: vi.fn(
        async (groupId: number) =>
          ({
            id: groupId,
            windowId: 200,
            title: "Solo Group",
            color: "blue",
            collapsed: false,
          }) as chrome.tabGroups.TabGroup,
      ),
      update: vi.fn(async () => undefined),
    };

    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, tabGroups, approveBorrow: async () => true },
    );
    expect(ctx.borrowedTabs.get(7)?.originalGroup).toEqual({
      title: "Solo Group",
      color: "blue",
      collapsed: false,
    });

    // Simulate group 12 being destroyed when its only tab left the window.
    spies.group.mockImplementation(async (opts: chrome.tabs.GroupOptions) => {
      if (opts.groupId === 12) throw new Error("No group with id: 12");
      return 99;
    });

    const returned = await handleTabReturn(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, windows: windowsApi, tabGroups },
    );
    expect(returned).toEqual({
      tab_id: 7,
      returned_to_window_id: 200,
      returned_to_index: 1,
    });
    expect(spies.group).toHaveBeenCalledWith({
      tabIds: [7],
      createProperties: { windowId: 200 },
    });
    expect(tabGroups.update).toHaveBeenCalledWith(99, {
      title: "Solo Group",
      color: "blue",
      collapsed: false,
    });
  });
});

describe("background tab initialization", () => {
  it("establishes execution before the destination can start without selecting the tab", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 50, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    const acquireBackgroundExecution = vi.fn(async (session: string, tabId: number) => {
      expect(session).toBe("aa11");
      expect(ctx.agentCreatedTabs.has(tabId)).toBe(true);
      expect(state.tabs.get(tabId)).toMatchObject({ url: "about:blank", active: false });
      expect(spies.update).not.toHaveBeenCalled();
    });
    expect(
      await handleTabCreate(
        sm,
        { session_id: "aa11", url: "https://fixture.test", active: false },
        { tabs: api, cdp: { acquireBackgroundExecution } },
      ),
    ).toMatchObject({ tab_id: 50, url: "https://fixture.test" });
    expect(acquireBackgroundExecution).toHaveBeenCalledOnce();
    expect(spies.update).toHaveBeenCalledExactlyOnceWith(50, { url: "https://fixture.test" });
  });

  it.each([
    false,
    true,
  ])("rolls back failed or cancelled initialization (cancel=%s)", async (cancel) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const state: FakeTabState = { tabs: new Map(), nextTabId: 50, windowsClosed: new Set() };
    const { api, spies } = makeTabMutationApi(state);
    const controller = new AbortController();
    const cdp = {
      acquireBackgroundExecution: vi.fn(async () => {
        if (cancel) controller.abort();
        else throw new Error("unsupported");
      }),
      releaseSessionTab: vi.fn(async () => {}),
    };
    expect(
      await handleTabCreate(
        sm,
        { session_id: "aa11", url: "https://fixture.test", active: false },
        { tabs: api, cdp, signal: controller.signal },
      ),
    ).toMatchObject({ code: cancel ? "cancelled" : "cdp_failed" });
    expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 50);
    expect(spies.update).not.toHaveBeenCalled();
    expect(state.tabs.has(50)).toBe(false);
    expect(ctx.agentCreatedTabs.has(50)).toBe(false);
  });
});

it("creates a CDP-ready blank default tab so later navigation starts under the policy", async () => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await sm.start("aa11");
  const state: FakeTabState = { tabs: new Map(), nextTabId: 50, windowsClosed: new Set() };
  const { api, spies } = makeTabMutationApi(state);
  const acquireBackgroundExecution = vi.fn(async () => {});
  expect(
    await handleTabCreate(
      sm,
      { session_id: "aa11", active: false },
      { tabs: api, cdp: { acquireBackgroundExecution } },
    ),
  ).toMatchObject({ url: "about:blank" });
  expect(acquireBackgroundExecution).toHaveBeenCalledWith("aa11", 50);
  expect(spies.update).not.toHaveBeenCalled();
});

it("returns a borrowed page without activating it when execution setup fails", async () => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  const ctx = await sm.start("aa11");
  const state: FakeTabState = {
    tabs: new Map([
      [
        7,
        {
          id: 7,
          windowId: 200,
          index: 4,
          active: false,
          url: "https://fixture.test",
        } as chrome.tabs.Tab,
      ],
    ]),
    nextTabId: 50,
    windowsClosed: new Set(),
  };
  const { api, spies } = makeTabMutationApi(state);
  const cdp = {
    acquireBackgroundExecution: vi.fn(async () => {
      throw new Error("unsupported");
    }),
    releaseSessionTab: vi.fn(async () => {}),
  };
  expect(
    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      {
        tabs: api,
        windows: makeWindowsApi(state).api,
        cdp,
        approveBorrow: async () => true,
        agentOverlayReset: { resetAgentOverlays: async () => {} },
      },
    ),
  ).toMatchObject({ code: "cdp_failed" });
  expect(state.tabs.get(7)).toMatchObject({ windowId: 200, index: 4, active: false });
  expect(ctx.borrowedTabs.has(7)).toBe(false);
  expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 7);
  expect(spies.update).not.toHaveBeenCalled();
});

it.each([
  [true, false],
  [true, true],
  [false, true],
])("independently releases and closes failed creation (release=%s, close=%s)", async (releaseFails, closeFails) => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  const ctx = await sm.start("aa11");
  const state: FakeTabState = { tabs: new Map(), nextTabId: 50, windowsClosed: new Set() };
  const { api, spies } = makeTabMutationApi(state);
  if (closeFails) spies.remove.mockRejectedValueOnce(new Error("close failed"));
  const cdp = {
    acquireBackgroundExecution: vi.fn(async () => {
      throw new Error("setup failed");
    }),
    releaseSessionTab: vi.fn(async () => {
      if (releaseFails) throw new Error("release failed");
    }),
  };
  const result = await handleTabCreate(
    sm,
    { session_id: "aa11", active: false },
    { tabs: api, cdp },
  );
  expect(result).toMatchObject({ code: "protocol_error" });
  expect(JSON.stringify(result)).toContain("setup failed");
  if (releaseFails) expect(JSON.stringify(result)).toContain("release failed");
  if (closeFails) expect(JSON.stringify(result)).toContain("close failed");
  expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 50);
  expect(spies.remove).toHaveBeenCalledWith(50);
  expect(state.tabs.has(50)).toBe(closeFails);
  expect(ctx.agentCreatedTabs.has(50)).toBe(closeFails);
});

it("keeps borrowed tabs as the default target and preserves explicit targeting", async () => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  const ctx = await sm.start("aa11");
  const state: FakeTabState = {
    tabs: new Map([
      [
        7,
        {
          id: 7,
          windowId: 200,
          index: 3,
          active: false,
          url: "https://borrow.test",
        } as chrome.tabs.Tab,
      ],
      [8, { id: 8, windowId: 100, active: true } as chrome.tabs.Tab],
    ]),
    nextTabId: 50,
    windowsClosed: new Set(),
  };
  const { api, spies } = makeTabMutationApi(state);
  const update = spies.update.getMockImplementation() as (
    tabId: number,
    props: chrome.tabs.UpdateProperties,
  ) => Promise<chrome.tabs.Tab>;
  spies.update.mockImplementation(async (id, props) => {
    const tab = await update(id, props);
    if (props.active)
      for (const other of state.tabs.values()) {
        if (other.id !== id && other.windowId === tab.windowId) other.active = false;
      }
    return tab;
  });
  const tabsApi = {
    get: api.get,
    query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
      [...state.tabs.values()].filter((t) => t.windowId === q.windowId && (!q.active || t.active)),
    ),
  };
  const cdp = {
    acquireBackgroundExecution: vi.fn(async () => {}),
    releaseSessionTab: vi.fn(async () => {}),
  };
  expect(
    await handleTabBorrow(
      sm,
      { session_id: "aa11", tab_id: 7 },
      { tabs: api, cdp, approveBorrow: async () => true },
    ),
  ).toMatchObject({ tab_id: 7 });
  expect(await resolveTargetTab(sm, ctx, undefined, tabsApi)).toMatchObject({ tabId: 7 });
  expect(await resolveTargetTab(sm, ctx, 8, tabsApi)).toMatchObject({ tabId: 8 });
  expect(cdp.acquireBackgroundExecution).toHaveBeenCalledWith("aa11", 7);
  const { api: windows } = makeWindowsApi(state);
  expect(
    await handleTabReturn(sm, { session_id: "aa11", tab_id: 7 }, { tabs: api, windows, cdp }),
  ).not.toHaveProperty("code");
  expect(state.tabs.get(7)).toMatchObject({ windowId: 200, index: 3 });
  expect(ctx.borrowedTabs.has(7)).toBe(false);
  expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 7);
});

it("claims an unremovable tab into agentCreatedTabs when chromeTabMutationApi.create fails activation and cleanup", async () => {
  const { chromeTabMutationApi } = await import("../tabs");
  const prevChrome = globalThis.chrome;
  vi.stubGlobal("chrome", {
    tabs: {
      create: vi.fn(async () => ({
        id: 88,
        windowId: 100,
        active: false,
        url: "https://leak.test/",
      })),
      update: vi.fn(async () => {
        throw new Error("activation rejected");
      }),
      remove: vi.fn(async () => {
        throw new Error("tab locked by dialog");
      }),
    },
  });
  try {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    const result = await handleTabCreate(
      sm,
      { session_id: "aa11", url: "https://leak.test/" },
      { tabs: chromeTabMutationApi },
    );
    expect(result).toMatchObject({
      code: "protocol_error",
      data: {
        reason: "cleanup_failed",
        resource_type: "tab",
        resource_id: 88,
      },
    });
    expect(ctx.agentCreatedTabs.has(88)).toBe(true);
  } finally {
    vi.stubGlobal("chrome", prevChrome);
  }
});

it("never returns a borrowed user tab into another live session's Agent Window when original window closed", async () => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100, 101]) });
  const ctxA = await sm.start("sess-a");
  await sm.start("sess-b"); // owns Agent Window 101

  const state: FakeTabState = {
    tabs: new Map([[7, { id: 7, windowId: 100, index: 0 } as chrome.tabs.Tab]]),
    nextTabId: 50,
    windowsClosed: new Set([200]), // original user window 200 is closed
  };
  ctxA.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });

  const { api, spies } = makeTabMutationApi(state);
  // Last focused window is session B's Agent Window (101), so returnBorrowedTab must skip 101 and create a fresh user window.
  const windowsApi = {
    get: vi.fn(async (windowId: number) => {
      if (state.windowsClosed.has(windowId)) throw new Error("window closed");
      return { id: windowId, type: "normal" } as chrome.windows.Window;
    }),
    getLastFocused: vi.fn(async () => ({ id: 101, type: "normal" }) as chrome.windows.Window),
    create: vi.fn(async () => ({ id: 999, type: "normal" }) as chrome.windows.Window),
    remove: vi.fn(async () => {}),
  };

  const res = await returnBorrowedTab(ctxA, 7, {
    tabs: api,
    windows: windowsApi,
    isAgentWindowId: (id) => sm.findByWindowId(id) !== null,
  });

  if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
  expect(res.toWindowId).toBe(999);
  expect(res.toWindowId).not.toBe(101);
  expect(spies.move).toHaveBeenCalledWith(7, { windowId: 999, index: 0 });
});

it("invalidates an uncommitted borrow reservation on replaceTab so the replacement tab can be borrowed cleanly", async () => {
  const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  await sm.start("sess-replace-borrow");

  const state: FakeTabState = {
    tabs: new Map([
      [55, { id: 55, windowId: 200, index: 0, url: "https://example.test" } as chrome.tabs.Tab],
    ]),
    nextTabId: 90,
    windowsClosed: new Set(),
  };
  const { api } = makeTabMutationApi(state);

  let releaseApproval!: (value: boolean) => void;
  const approvalGate = new Promise<boolean>((resolve) => {
    releaseApproval = resolve;
  });

  const pendingBorrow = handleTabBorrow(
    sm,
    { session_id: "sess-replace-borrow", tab_id: 55 },
    {
      tabs: api,
      approveBorrow: vi.fn(() => approvalGate),
    },
  );

  // While approval is still pending on tab 55, Chrome replaces tab 55 -> 88.
  state.tabs.delete(55);
  state.tabs.set(88, {
    id: 88,
    windowId: 200,
    index: 0,
    url: "https://example.test",
  } as chrome.tabs.Tab);
  sm.replaceTab(88, 55);

  releaseApproval(true);
  const oldResult = await pendingBorrow;
  expect("code" in oldResult).toBe(true);

  // Replacement tab 88 must NOT be locked in borrowReservations; borrowing 88 succeeds cleanly.
  const retryResult = await handleTabBorrow(
    sm,
    { session_id: "sess-replace-borrow", tab_id: 88 },
    {
      tabs: api,
      approveBorrow: vi.fn(async () => true),
    },
  );
  expect(retryResult).toMatchObject({
    tab_id: 88,
    original_window_id: 200,
    agent_window_id: 100,
  });
});

describe("in-place borrow of pre-existing user tabs in a reused Agent Window", () => {
  it("lists unborrowed userAddedTabs under scope=user and keeps them excluded from scope=agent", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("in-place-list");
    ctx.agentCreatedTabs.add(10);
    ctx.userAddedTabs = new Set([20]);
    const tabs = fakeChromeTabsApi([
      { id: 10, windowId: 100, url: "about:blank", title: "Home", active: false },
      { id: 20, windowId: 100, url: "https://user.example/keep", title: "Keep", active: true },
      { id: 30, windowId: 200, url: "https://other.example/", title: "Other", active: true },
    ]);

    const userRes = await handleTabList(sm, { session_id: "in-place-list", scope: "user" }, tabs);
    if ("code" in userRes) throw new Error(JSON.stringify(userRes));
    expect(userRes.tabs.map((t) => t.tab_id)).toEqual([20, 30]);
    expect(userRes.tabs.every((t) => t.scope === "user")).toBe(true);

    const agentRes = await handleTabList(sm, { session_id: "in-place-list", scope: "agent" }, tabs);
    if ("code" in agentRes) throw new Error(JSON.stringify(agentRes));
    expect(agentRes.tabs.map((t) => t.tab_id)).toEqual([10]);

    const allRes = await handleTabList(sm, { session_id: "in-place-list", scope: "all" }, tabs);
    if ("code" in allRes) throw new Error(JSON.stringify(allRes));
    expect(allRes.tabs.map((t) => [t.tab_id, t.scope])).toEqual([
      [10, "agent"],
      [20, "user"],
      [30, "user"],
    ]);
  });

  it("borrows and returns userAddedTabs in place, preserves them on denial/rollback, and releases the window on stop", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("in-place-borrow");
    const homeTabId = [...ctx.agentCreatedTabs][0];
    ctx.userAddedTabs = new Set([20]);
    const state: FakeTabState = {
      tabs: new Map([
        [
          homeTabId,
          {
            id: homeTabId,
            windowId: 100,
            index: 0,
            active: false,
            url: "about:blank",
          } as chrome.tabs.Tab,
        ],
        [
          20,
          {
            id: 20,
            windowId: 100,
            index: 1,
            active: true,
            url: "https://user.example/keep",
          } as chrome.tabs.Tab,
        ],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const { api: windowsApi, spies: winSpies } = makeWindowsApi(state, { createWindowId: 999 });
    const resetAgentOverlays = vi.fn(async () => {});
    const releaseSessionTab = vi.fn(async () => {});

    // 1) Denial keeps tab in userAddedTabs.
    const denied = await handleTabBorrow(
      sm,
      { session_id: "in-place-borrow", tab_id: 20 },
      { tabs: api, approveBorrow: async () => false },
    );
    expect(denied).toMatchObject({ code: "cancelled", data: { reason: "user_denied" } });
    expect(ctx.userAddedTabs.has(20)).toBe(true);
    expect(ctx.borrowedTabs.has(20)).toBe(false);

    // 2) pendingRoutingTabs (not userAddedTabs) stays rejected with borrow_agent_window_tab.
    state.tabs.set(25, {
      id: 25,
      windowId: 100,
      index: 2,
      url: "https://ext.example/",
    } as chrome.tabs.Tab);
    ctx.pendingRoutingTabs = new Set([25]);
    const rejectedPending = await handleTabBorrow(
      sm,
      { session_id: "in-place-borrow", tab_id: 25 },
      { tabs: api, approveBorrow: async () => true },
    );
    expect(rejectedPending).toMatchObject({
      code: "invalid_params",
      data: { reason: "borrow_agent_window_tab" },
    });
    state.tabs.delete(25);
    ctx.pendingRoutingTabs.delete(25);

    // 3) Post-commit activation failure rolls back in place without moving and restores userAddedTabs.
    const origUpdate = api.update;
    api.update = vi.fn(async () => {
      throw new Error("activation failed");
    });
    const rollbackRes = await handleTabBorrow(
      sm,
      { session_id: "in-place-borrow", tab_id: 20 },
      {
        tabs: api,
        windows: windowsApi,
        agentOverlayReset: { resetAgentOverlays },
        cdp: { releaseSessionTab },
        approveBorrow: async () => true,
      },
    );
    expect(rollbackRes).toMatchObject({ code: "cdp_failed" });
    expect(spies.move).not.toHaveBeenCalled();
    expect(winSpies.create).not.toHaveBeenCalled();
    expect(ctx.borrowedTabs.has(20)).toBe(false);
    expect(ctx.userAddedTabs.has(20)).toBe(true);

    // Restore update mock.
    api.update = origUpdate;

    // 4) Approved in-place borrow passes inPlaceWindowId, skips tabs.move, and enters scope=agent.
    const approveBorrow = vi.fn(async () => true);
    const borrowed = await handleTabBorrow(
      sm,
      { session_id: "in-place-borrow", tab_id: 20 },
      { tabs: api, windows: windowsApi, approveBorrow },
    );
    expect(approveBorrow).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "in-place-borrow", tabId: 20, inPlaceWindowId: 100 }),
    );
    expect(borrowed).toEqual({
      tab_id: 20,
      original_window_id: 100,
      original_index: 1,
      agent_window_id: 100,
    });
    expect(ctx.userAddedTabs.has(20)).toBe(false);
    expect(ctx.borrowedTabs.get(20)).toMatchObject({
      tabId: 20,
      originalWindowId: 100,
      originalIndex: 1,
      inPlace: true,
    });
    expect(spies.move).not.toHaveBeenCalled();

    const agentListAfterBorrow = await handleTabList(
      sm,
      { session_id: "in-place-borrow", scope: "agent" },
      api as unknown as ChromeTabsApi,
    );
    if ("code" in agentListAfterBorrow) throw new Error(JSON.stringify(agentListAfterBorrow));
    expect(agentListAfterBorrow.tabs.map((t) => t.tab_id).sort()).toEqual([homeTabId, 20].sort());

    // 5) Explicit tab_return keeps the tab in window 100, resets overlays/CDP, and restores user scope.
    resetAgentOverlays.mockClear();
    releaseSessionTab.mockClear();
    const returned = await handleTabReturn(
      sm,
      { session_id: "in-place-borrow", tab_id: 20 },
      {
        tabs: api,
        windows: windowsApi,
        agentOverlayReset: { resetAgentOverlays },
        cdp: { releaseSessionTab },
      },
    );
    expect(returned).toEqual({
      tab_id: 20,
      returned_to_window_id: 100,
      returned_to_index: 1,
    });
    expect(spies.move).not.toHaveBeenCalled();
    expect(winSpies.create).not.toHaveBeenCalled();
    expect(resetAgentOverlays).toHaveBeenCalledWith(20, "in-place-borrow");
    expect(releaseSessionTab).toHaveBeenCalledWith("in-place-borrow", 20);
    expect(ctx.borrowedTabs.has(20)).toBe(false);
    expect(ctx.userAddedTabs.has(20)).toBe(true);

    const userListAfterReturn = await handleTabList(
      sm,
      { session_id: "in-place-borrow", scope: "user" },
      api as unknown as ChromeTabsApi,
    );
    if ("code" in userListAfterReturn) throw new Error(JSON.stringify(userListAfterReturn));
    expect(userListAfterReturn.tabs.map((t) => t.tab_id)).toEqual([20]);

    // 6) Re-borrow in place and stop session -> returns in place and releases the window.
    const reborrowed = await handleTabBorrow(
      sm,
      { session_id: "in-place-borrow", tab_id: 20 },
      { tabs: api, windows: windowsApi, approveBorrow: async () => true },
    );
    expect(reborrowed).toMatchObject({ tab_id: 20, agent_window_id: 100 });
    const stopped = await handleSessionStop(
      sm,
      { session_id: "in-place-borrow" },
      {
        tabsQuery: { get: api.get, query: (q) => api.query!(q) },
        tabManagement: {
          tabs: api,
          windows: windowsApi,
          agentOverlayReset: { resetAgentOverlays },
        },
        cdp: { detachSession: async () => {}, releaseSessionTab },
      },
    );
    expect(stopped).toMatchObject({ returned_tab_ids: [20], window_released: true });
    expect(spies.move).not.toHaveBeenCalled();
    expect(state.tabs.has(20)).toBe(true);
    expect(state.tabs.has(homeTabId)).toBe(false);
  });

  it("switches to normal cross-window borrow if the user moves the tab out during approval", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("in-place-race");
    ctx.userAddedTabs = new Set([20]);
    const state: FakeTabState = {
      tabs: new Map([
        [20, { id: 20, windowId: 100, index: 0, url: "https://user.example/" } as chrome.tabs.Tab],
      ]),
      nextTabId: 50,
      windowsClosed: new Set(),
    };
    const { api, spies } = makeTabMutationApi(state);
    const res = await handleTabBorrow(
      sm,
      { session_id: "in-place-race", tab_id: 20 },
      {
        tabs: api,
        approveBorrow: async () => {
          state.tabs.get(20)!.windowId = 200;
          state.tabs.get(20)!.index = 3;
          return true;
        },
      },
    );
    expect(res).toEqual({
      tab_id: 20,
      original_window_id: 200,
      original_index: 3,
      agent_window_id: 100,
    });
    expect(spies.move).toHaveBeenCalledWith(20, { windowId: 100, index: -1 });
    expect(ctx.borrowedTabs.get(20)?.inPlace).toBeUndefined();
    expect(ctx.userAddedTabs.has(20)).toBe(false);
  });
});

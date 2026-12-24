import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_INTERACTION_PREFERENCES,
  InteractionPreferenceStore,
} from "@/lib/interaction-preferences";
import { ToolDispatcher } from "@/tools/dispatcher";
import { handleScreenshot, handleSnapshot } from "@/tools/observation";
import { handleSessionStart, handleSessionStop } from "@/tools/session";
import { resolveCdpAccessibleTargetTab, resolveTargetTab } from "@/tools/shared";
import { handleTabClose } from "@/tools/tabs";
import { handleWindowResize } from "@/tools/window";
import type { Transport } from "@/transport/transport";
import { type AgentWindowApi, INCOGNITO_DISABLED_ERROR } from "../agent-window";
import { attachSessionEventHandler } from "../event-handler";
import { isAgentControlledTab, SessionManager, SessionStartCleanupError } from "../manager";
import { OrphanAgentWindowLedger, type SessionStorageAreaLike } from "../orphan-window-ledger";
import {
  REUSABLE_AGENT_WINDOWS_STORAGE_KEY,
  ReusableAgentWindowLedger,
} from "../reusable-window-ledger";
import { AgentWindowRouting } from "../window-routing";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createMemoryStorage(): {
  area: SessionStorageAreaLike;
  store: Map<string, unknown>;
} {
  const store = new Map<string, unknown>();
  return {
    store,
    area: {
      get: async (key: string) =>
        store.has(key) ? { [key]: structuredClone(store.get(key)) } : {},
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          store.set(k, structuredClone(v));
        }
      },
    },
  };
}

interface FakeWindowState {
  id: number;
  incognito: boolean;
  type: chrome.windows.windowTypeEnum;
  state: chrome.windows.windowStateEnum;
  focused: boolean;
  width?: number;
  height?: number;
}

function createFakeBrowser(options: { incognitoAllowed?: boolean; now?: () => number } = {}) {
  const mem = createMemoryStorage();
  let nextWindowId = 100;
  let nextTabId = 1000;
  const windows = new Map<number, FakeWindowState>();
  const tabs = new Map<number, chrome.tabs.Tab>();

  const makeEvent = <T extends (...args: never[]) => void>() => {
    const listeners = new Set<T>();
    return {
      addListener: vi.fn((cb: T) => {
        listeners.add(cb);
      }),
      removeListener: vi.fn((cb: T) => {
        listeners.delete(cb);
      }),
      emit: (...args: Parameters<T>) => {
        for (const cb of [...listeners]) cb(...args);
      },
    };
  };

  const tabEvents = {
    onCreated: makeEvent<(tab: chrome.tabs.Tab) => void>(),
    onAttached: makeEvent<(tabId: number, info: chrome.tabs.TabAttachInfo) => void>(),
    onDetached: makeEvent<(tabId: number, info: chrome.tabs.TabDetachInfo) => void>(),
    onUpdated:
      makeEvent<(tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void>(),
    onRemoved: makeEvent<(tabId: number, info: chrome.tabs.TabRemoveInfo) => void>(),
    onReplaced: makeEvent<(addedTabId: number, removedTabId: number) => void>(),
  };
  const windowEvents = {
    onFocusChanged: makeEvent<(windowId: number) => void>(),
    onRemoved: makeEvent<(windowId: number) => void>(),
  };
  const navEvents = {
    onCreatedNavigationTarget:
      makeEvent<(details: chrome.webNavigation.WebNavigationSourceCallbackDetails) => void>(),
  };

  const tabsApi = {
    ...tabEvents,
    get: vi.fn(async (id: number) => {
      const tab = tabs.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      return { ...tab };
    }),
    query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
      [...tabs.values()]
        .filter((t) => q.windowId === undefined || t.windowId === q.windowId)
        .filter((t) => q.active === undefined || t.active === q.active)
        .map((t) => ({ ...t })),
    ),
    create: vi.fn(async (props: chrome.tabs.CreateProperties) => {
      const winId = props.windowId ?? -1;
      const win = windows.get(winId);
      if (!win) throw new Error(`No window with id: ${winId}`);
      const id = nextTabId++;
      if (props.active) {
        for (const t of tabs.values()) {
          if (t.windowId === winId) t.active = false;
        }
      }
      const tab: chrome.tabs.Tab = {
        id,
        windowId: winId,
        index: [...tabs.values()].filter((t) => t.windowId === winId).length,
        active: props.active === true,
        highlighted: props.active === true,
        pinned: false,
        incognito: win.incognito,
        selected: props.active === true,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        url: props.url ?? "about:blank",
        title: "",
        lastAccessed: Date.now(),
      };
      tabs.set(id, tab);
      tabEvents.onCreated.emit({ ...tab });
      return { ...tab };
    }),
    update: vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      if (props.active) {
        for (const t of tabs.values()) {
          if (t.windowId === tab.windowId) t.active = t.id === tabId;
        }
      }
      if (props.url !== undefined) tab.url = props.url;
      return { ...tab };
    }),
    remove: vi.fn(async (tabId: number) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      tabs.delete(tabId);
      const remaining = [...tabs.values()].filter((t) => t.windowId === tab.windowId);
      if (remaining.length === 0) {
        windows.delete(tab.windowId);
        tabEvents.onRemoved.emit(tabId, { windowId: tab.windowId, isWindowClosing: true });
        windowEvents.onRemoved.emit(tab.windowId);
      } else {
        if (tab.active) remaining[0].active = true;
        tabEvents.onRemoved.emit(tabId, { windowId: tab.windowId, isWindowClosing: false });
      }
    }),
    move: vi.fn(async (tabId: number, moveProps: chrome.tabs.MoveProperties) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      const oldWin = tab.windowId;
      const newWin = moveProps.windowId ?? oldWin;
      tab.windowId = newWin;
      if (oldWin !== newWin) {
        tabEvents.onDetached.emit(tabId, { oldWindowId: oldWin, oldPosition: tab.index });
        tabEvents.onAttached.emit(tabId, { newWindowId: newWin, newPosition: 0 });
      }
      return { ...tab };
    }),
  };

  const windowsApi = {
    ...windowEvents,
    get: vi.fn(async (id: number) => {
      const win = windows.get(id);
      if (!win) throw new Error(`No window with id: ${id}`);
      return { ...win } as chrome.windows.Window;
    }),
    getAll: vi.fn(async () => [...windows.values()].map((w) => ({ ...w }))),
    getLastFocused: vi.fn(async () => {
      const first = [...windows.values()][0];
      if (!first) throw new Error("No window");
      return { ...first } as chrome.windows.Window;
    }),
    update: vi.fn(async (id: number, info: chrome.windows.UpdateInfo) => {
      const win = windows.get(id);
      if (!win) throw new Error(`No window with id: ${id}`);
      if (info.focused !== undefined) win.focused = info.focused;
      if (info.state !== undefined) win.state = info.state;
      if (info.width !== undefined) win.width = info.width;
      if (info.height !== undefined) win.height = info.height;
      return { ...win } as chrome.windows.Window;
    }),
    create: vi.fn(async (data: chrome.windows.CreateData) => {
      const id = nextWindowId++;
      const win: FakeWindowState = {
        id,
        incognito: Boolean(data.incognito),
        type: (data.type ?? "normal") as chrome.windows.windowTypeEnum,
        state: (data.state ?? "normal") as chrome.windows.windowStateEnum,
        focused: data.focused === true,
        ...(typeof data.width === "number" ? { width: data.width } : {}),
        ...(typeof data.height === "number" ? { height: data.height } : {}),
      };
      windows.set(id, win);
      if (typeof data.tabId === "number") {
        const existing = tabs.get(data.tabId);
        if (existing) existing.windowId = id;
      } else {
        const tabId = nextTabId++;
        tabs.set(tabId, {
          id: tabId,
          windowId: id,
          index: 0,
          active: true,
          highlighted: true,
          pinned: false,
          incognito: win.incognito,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          groupId: -1,
          url: typeof data.url === "string" ? data.url : "about:blank",
          title: "",
          lastAccessed: Date.now(),
        });
      }
      return {
        ...win,
        tabs: [...tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })),
      } as chrome.windows.Window;
    }),
    remove: vi.fn(async (id: number) => {
      if (!windows.has(id)) throw new Error(`No window with id: ${id}`);
      windows.delete(id);
      for (const [tabId, tab] of [...tabs]) {
        if (tab.windowId === id) {
          tabs.delete(tabId);
          tabEvents.onRemoved.emit(tabId, { windowId: id, isWindowClosing: true });
        }
      }
      windowEvents.onRemoved.emit(id);
    }),
  };

  const agentWindow: AgentWindowApi & {
    create: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    ensureActiveTab: ReturnType<typeof vi.fn>;
    getWindow: ReturnType<typeof vi.fn>;
    updateWindow: ReturnType<typeof vi.fn>;
    createTab: ReturnType<typeof vi.fn>;
    activateTab: ReturnType<typeof vi.fn>;
    removeTab: ReturnType<typeof vi.fn>;
    queryTabs: ReturnType<typeof vi.fn>;
    isAllowedIncognitoAccess: ReturnType<typeof vi.fn>;
  } = {
    create: vi.fn(async (url, opts) => {
      const created = await windowsApi.create({
        type: "normal",
        focused: opts?.focused ?? false,
        incognito: opts?.incognito ?? false,
        url,
        ...(opts?.size ? { width: opts.size.width, height: opts.size.height } : {}),
        ...(!opts?.focused && opts?.minimized && !opts?.size ? { state: "minimized" } : {}),
      });
      return {
        windowId: created.id!,
        incognito: created.incognito,
        initialTabIds: (created.tabs ?? []).flatMap((t) =>
          typeof t.id === "number" ? [t.id] : [],
        ),
      };
    }),
    remove: vi.fn(async (windowId) => {
      await windowsApi.remove(windowId);
    }),
    ensureActiveTab: vi.fn(async (windowId, url, ownedTabIds) => {
      const winTabs = await tabsApi.query({ windowId });
      const first = winTabs.find((t) => t.id !== undefined && ownedTabIds.has(t.id));
      if (first?.id !== undefined) {
        if (!first.active) await tabsApi.update(first.id, { active: true });
        return first.id;
      }
      const created = await tabsApi.create({ windowId, url, active: false });
      await tabsApi.update(created.id!, { active: true });
      return created.id!;
    }),
    isAllowedIncognitoAccess: vi.fn(async () => options.incognitoAllowed ?? true),
    getWindow: vi.fn(async (windowId) => windowsApi.get(windowId)),
    updateWindow: vi.fn(async (windowId, info) => windowsApi.update(windowId, info)),
    createTab: vi.fn(async (props) => tabsApi.create(props)),
    activateTab: vi.fn(async (tabId) => tabsApi.update(tabId, { active: true })),
    removeTab: vi.fn(async (tabId) => tabsApi.remove(tabId)),
    queryTabs: vi.fn(async (q) => tabsApi.query(q)),
  };

  const orphanLedger = new OrphanAgentWindowLedger({ storage: () => mem.area, now: options.now });
  const reusableLedger = new ReusableAgentWindowLedger({
    storage: () => mem.area,
    now: options.now,
  });
  const manager = new SessionManager({
    agentWindow,
    orphanLedger,
    reusableLedger,
    now: options.now,
  });

  const addUserTab = (windowId: number, url = "https://user.example/doc", active = true) => {
    const id = nextTabId++;
    const win = windows.get(windowId)!;
    if (active) {
      for (const t of tabs.values()) {
        if (t.windowId === windowId) t.active = false;
      }
    }
    const tab: chrome.tabs.Tab = {
      id,
      windowId,
      index: [...tabs.values()].filter((t) => t.windowId === windowId).length,
      active,
      highlighted: active,
      pinned: false,
      incognito: win.incognito,
      selected: active,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      url,
      title: "User Page",
      lastAccessed: Date.now() + 1000,
    };
    tabs.set(id, tab);
    return tab;
  };

  const chromeStub = {
    tabs: tabsApi,
    windows: windowsApi,
    webNavigation: navEvents,
    storage: { session: mem.area },
  };
  return {
    mem,
    windows,
    tabs,
    tabsApi,
    windowsApi,
    chromeStub,
    agentWindow,
    orphanLedger,
    reusableLedger,
    manager,
    addUserTab,
  };
}

function makePrefs(reuseAgentWindow: boolean, openAgentWindowMinimized = false) {
  const store = new InteractionPreferenceStore();
  vi.spyOn(store, "ready").mockResolvedValue();
  vi.spyOn(store, "get").mockReturnValue({
    ...DEFAULT_INTERACTION_PREFERENCES,
    reuseAgentWindow,
    openAgentWindowMinimized,
  });
  return store;
}

describe("ReusableAgentWindowLedger", () => {
  it("persists MRU order across instances, deduplicates, filters bad entries, and caps size", async () => {
    const mem = createMemoryStorage();
    const first = new ReusableAgentWindowLedger({ storage: () => mem.area, now: () => 1000 });
    await first.rememberWindow(10, false);
    await first.rememberWindow(20, true);
    await first.rememberWindow(10, false);
    expect(await first.readAll()).toEqual([
      { windowId: 10, incognito: false, releasedAtMs: 1000 },
      { windowId: 20, incognito: true, releasedAtMs: 1000 },
    ]);

    const restarted = new ReusableAgentWindowLedger({ storage: () => mem.area, now: () => 2000 });
    expect((await restarted.readAll()).map((e) => e.windowId)).toEqual([10, 20]);

    await restarted.removeWindow(10);
    expect((await first.readAll()).map((e) => e.windowId)).toEqual([20]);

    mem.store.set(REUSABLE_AGENT_WINDOWS_STORAGE_KEY, [
      null,
      { windowId: -1, incognito: false },
      { windowId: 5, incognito: "yes" },
      { windowId: 5, incognito: true },
      ...Array.from({ length: 80 }, (_, i) => ({
        windowId: 100 + i,
        incognito: false,
        releasedAtMs: i,
      })),
    ]);
    const sanitized = await restarted.readAll();
    expect(sanitized).toHaveLength(64);
    expect(sanitized[0]).toEqual({ windowId: 5, incognito: false, releasedAtMs: 0 });
  });
});

describe("Agent Window reuse", () => {
  it("reuses a released window across sessions without owning, evicting, or targeting pre-existing user tabs", async () => {
    vi.useFakeTimers();
    const b = createFakeBrowser();
    const router = new AgentWindowRouting(b.manager, b.chromeStub as unknown as typeof chrome);
    const prefs = makePrefs(true);
    const stopDeps = {
      tabManagement: { tabs: b.tabsApi, windows: b.windowsApi },
      tabsQuery: b.tabsApi,
    };

    try {
      const s1 = await handleSessionStart(b.manager, { session_id: "s1" }, { preferences: prefs });
      expect("agent_window_id" in s1).toBe(true);
      const winId = (s1 as { agent_window_id: number }).agent_window_id;
      const userTab = b.addUserTab(winId, "https://user.example/keep");
      const s1Stop = await handleSessionStop(b.manager, { session_id: "s1" }, stopDeps);
      expect(s1Stop).toEqual({ window_released: true });
      expect(b.agentWindow.remove).not.toHaveBeenCalled();

      // Add a second user window so routing would have a destination if it ever tried to evict.
      await b.windowsApi.create({ url: "https://other.example/" });

      const s2 = await handleSessionStart(b.manager, { session_id: "s2" }, { preferences: prefs });
      expect(s2).toMatchObject({ agent_window_id: winId });
      expect(b.agentWindow.create).toHaveBeenCalledTimes(1);
      expect(b.agentWindow.createTab).toHaveBeenCalledWith({
        windowId: winId,
        url: "about:blank",
        active: false,
      });
      expect(b.agentWindow.activateTab).not.toHaveBeenCalled();

      const ctx2 = b.manager.get("s2")!;
      const homeTabId = [...ctx2.agentCreatedTabs][0];
      expect(b.tabs.get(userTab.id!)?.active).toBe(true);
      expect(b.tabs.get(homeTabId)?.active).toBe(false);
      expect(ctx2.agentCreatedTabs.size).toBe(1);
      expect(ctx2.agentCreatedTabs.has(userTab.id!)).toBe(false);
      expect(ctx2.userAddedTabs?.has(userTab.id!)).toBe(true);
      expect(isAgentControlledTab(ctx2, userTab.id!)).toBe(false);

      const ledgerEntries = await b.orphanLedger.readAll();
      expect(ledgerEntries.get(winId)?.ownedTabIds).toEqual([homeTabId]);

      router.sync();
      await vi.advanceTimersByTimeAsync(500);
      expect(b.tabs.get(userTab.id!)?.windowId).toBe(winId);

      // Even if the user re-activates their pre-existing tab, implicit targeting skips it.
      await b.tabsApi.update(userTab.id!, { active: true });
      expect(await resolveTargetTab(b.manager, ctx2, undefined, b.tabsApi)).toMatchObject({
        tabId: homeTabId,
      });
      expect(
        await resolveCdpAccessibleTargetTab(b.manager, ctx2, undefined, b.tabsApi, "snapshot"),
      ).toMatchObject({ tabId: homeTabId });

      // Closing S2 keeps the user tab and leaves the window reusable for S3.
      const s2Stop = await handleSessionStop(b.manager, { session_id: "s2" }, stopDeps);
      expect(s2Stop).toEqual({ window_released: true });
      expect(b.tabs.has(homeTabId)).toBe(false);
      expect(b.tabs.has(userTab.id!)).toBe(true);
      expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([winId]);

      const s3 = await handleSessionStart(b.manager, { session_id: "s3" }, { preferences: prefs });
      expect(s3).toMatchObject({ agent_window_id: winId });
      expect(b.agentWindow.create).toHaveBeenCalledTimes(1);
    } finally {
      router.dispose();
    }
  });

  it("opens a new window and strips reuseAgentWindow when toggle is off", async () => {
    const b = createFakeBrowser();
    const stopDeps = {
      tabManagement: { tabs: b.tabsApi, windows: b.windowsApi },
      tabsQuery: b.tabsApi,
    };
    const s1 = await handleSessionStart(
      b.manager,
      { session_id: "s1" },
      { preferences: makePrefs(true) },
    );
    const win1 = (s1 as { agent_window_id: number }).agent_window_id;
    b.addUserTab(win1);
    await handleSessionStop(b.manager, { session_id: "s1" }, stopDeps);

    const s2 = await handleSessionStart(
      b.manager,
      { session_id: "s2" },
      { preferences: makePrefs(false) },
    );
    expect((s2 as { agent_window_id: number }).agent_window_id).not.toBe(win1);
    expect(b.agentWindow.create).toHaveBeenCalledTimes(2);
    expect(b.agentWindow.create.mock.calls[1][1]).not.toHaveProperty("reuseAgentWindow");
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
  });

  it("keeps closing empty windows when no user tabs remain", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const win1 = s1.agentWindowId;
    const stopped = await handleSessionStop(
      b.manager,
      { session_id: "s1" },
      {
        tabManagement: { tabs: b.tabsApi, windows: b.windowsApi },
        tabsQuery: b.tabsApi,
      },
    );
    expect(stopped).not.toHaveProperty("window_released", true);
    expect(b.windows.has(win1)).toBe(false);
    expect(await b.reusableLedger.readAll()).toEqual([]);
  });

  it("does not register a window released via user tab detachment as reusable", async () => {
    const b = createFakeBrowser();
    const transport = { send: vi.fn() };
    const handler = attachSessionEventHandler({
      manager: b.manager,
      transport,
      windowEvents: b.windowsApi.onRemoved,
      tabEvents: b.tabsApi,
    });
    try {
      const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
      const homeTabId = [...s1.agentCreatedTabs][0];
      b.addUserTab(s1.agentWindowId);
      const otherWin = await b.windowsApi.create({ url: "https://other.example/" });
      await b.tabsApi.move(homeTabId, { windowId: otherWin.id!, index: -1 });
      await vi.waitFor(() => expect(b.manager.has("s1")).toBe(false));
      expect(await b.reusableLedger.readAll()).toEqual([]);
    } finally {
      handler.dispose();
    }
  });

  it("reserves a reusable candidate atomically across concurrent start() calls", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const win1 = s1.agentWindowId;
    b.addUserTab(win1);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    const [a, c] = await Promise.all([
      b.manager.start("s2a", { reuseAgentWindow: true }),
      b.manager.start("s2b", { reuseAgentWindow: true }),
    ]);
    expect(new Set([a.agentWindowId, c.agentWindowId]).size).toBe(2);
    expect([a.agentWindowId, c.agentWindowId]).toContain(win1);
    expect(b.agentWindow.create).toHaveBeenCalledTimes(2);
  });

  it("enforces incognito isolation and refuses incognito reuse when access is disabled", async () => {
    const b = createFakeBrowser({ incognitoAllowed: true });
    const normal = await b.manager.start("n1", { reuseAgentWindow: true });
    b.addUserTab(normal.agentWindowId);
    await b.manager.stop("n1", { dropOnly: true, reusable: true });

    const priv = await b.manager.start("p1", { incognito: true, reuseAgentWindow: true });
    expect(priv.agentWindowId).not.toBe(normal.agentWindowId);
    expect(priv.incognito).toBe(true);
    b.addUserTab(priv.agentWindowId);
    await b.manager.stop("p1", { dropOnly: true, reusable: true });

    const normal2 = await b.manager.start("n2", { reuseAgentWindow: true });
    expect(normal2.agentWindowId).toBe(normal.agentWindowId);

    b.agentWindow.isAllowedIncognitoAccess.mockResolvedValueOnce(false);
    await expect(
      b.manager.start("p2", { incognito: true, reuseAgentWindow: true }),
    ).rejects.toThrow(INCOGNITO_DISABLED_ERROR);

    const priv2 = await b.manager.start("p2", { incognito: true, reuseAgentWindow: true });
    expect(priv2.agentWindowId).toBe(priv.agentWindowId);

    // Corrupted ledger mode mismatch is evicted safely instead of reusing wrong-mode window.
    await b.manager.stop("p2", { dropOnly: true, reusable: true });
    await b.reusableLedger.rememberWindow(priv.agentWindowId, false);
    const normal3 = await b.manager.start("n3", { reuseAgentWindow: true });
    expect(normal3.agentWindowId).not.toBe(priv.agentWindowId);
    expect((await b.reusableLedger.readAll()).some((e) => e.windowId === priv.agentWindowId)).toBe(
      false,
    );
  });

  it("never closes a reused window on abort, activation failure, or failed tab cleanup rollback", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const winId = s1.agentWindowId;
    const userTab = b.addUserTab(winId);
    await handleSessionStop(
      b.manager,
      { session_id: "s1" },
      { tabManagement: { tabs: b.tabsApi, windows: b.windowsApi }, tabsQuery: b.tabsApi },
    );
    expect([...b.tabs.values()].filter((t) => t.windowId === winId)).toHaveLength(1);

    // Case 1: abort before createTab leaves window intact and reusable.
    const abortBefore = new AbortController();
    b.agentWindow.getWindow.mockImplementationOnce(async (id) => {
      abortBefore.abort();
      return b.windowsApi.get(id);
    });
    await expect(
      b.manager.start("s-abort-1", { reuseAgentWindow: true, signal: abortBefore.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect(b.agentWindow.createTab).not.toHaveBeenCalled();
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([winId]);

    // Case 2: abort after createTab closes only the new home tab.
    const abortAfter = new AbortController();
    b.agentWindow.createTab.mockImplementationOnce(async (props) => {
      const tab = await b.tabsApi.create(props);
      abortAfter.abort();
      return tab;
    });
    await expect(
      b.manager.start("s-abort-2", { reuseAgentWindow: true, signal: abortAfter.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect(b.tabs.has(userTab.id!)).toBe(true);
    expect([...b.tabs.values()].filter((t) => t.windowId === winId)).toHaveLength(1);
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([winId]);

    // Case 3: non-abort activateTab failure (focused: true) cleans up home tab, drops bad window, and falls back.
    b.agentWindow.activateTab.mockRejectedValueOnce(new Error("cannot activate"));
    const actFallback = await b.manager.start("s-act-fail", {
      focused: true,
      reuseAgentWindow: true,
    });
    expect(actFallback.agentWindowId).not.toBe(winId);
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect([...b.tabs.values()].filter((t) => t.windowId === winId)).toHaveLength(1);
    expect((await b.reusableLedger.readAll()).some((e) => e.windowId === winId)).toBe(false);
    await b.manager.stop("s-act-fail");
    b.agentWindow.remove.mockClear();

    // Re-register winId to exercise abort-rollback edge cases.
    await b.reusableLedger.rememberWindow(winId, false);

    // Case 4: removeTab failure during abort rollback retains pending reused session and never removes window.
    const abortCleanup = new AbortController();
    b.agentWindow.activateTab.mockImplementationOnce(async () => {
      abortCleanup.abort();
      throw new Error("aborted during activate");
    });
    b.agentWindow.removeTab.mockRejectedValueOnce(new Error("tab remove failed"));
    await expect(
      b.manager.start("s-cleanup-fail", {
        focused: true,
        reuseAgentWindow: true,
        signal: abortCleanup.signal,
      }),
    ).rejects.toThrow(SessionStartCleanupError);
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect(b.manager.get("s-cleanup-fail")?.userAddedTabs?.has(userTab.id!)).toBe(true);
    const retry = await handleSessionStop(
      b.manager,
      { session_id: "s-cleanup-fail" },
      { tabManagement: { tabs: b.tabsApi, windows: b.windowsApi }, tabsQuery: b.tabsApi },
    );
    expect(retry).toEqual({ window_released: true });
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect(b.tabs.has(userTab.id!)).toBe(true);

    // Case 5: if user closes the last pre-existing tab before abort rollback removeTab finishes,
    // Chrome auto-closes the window and rollback must not re-register it as reusable.
    const abortAutoClosed = new AbortController();
    b.agentWindow.activateTab.mockImplementationOnce(async () => {
      await b.tabsApi.remove(userTab.id!);
      abortAutoClosed.abort();
      throw new Error("tab vanished");
    });
    await expect(
      b.manager.start("s-auto-closed", {
        focused: true,
        reuseAgentWindow: true,
        signal: abortAutoClosed.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(b.agentWindow.remove).not.toHaveBeenCalled();
    expect((await b.reusableLedger.readAll()).some((e) => e.windowId === winId)).toBe(false);
  });

  it("falls back to creating a new window for closed, non-normal, or vanishing candidates", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const win1 = s1.agentWindowId;
    b.addUserTab(win1);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    // Closed right before start.
    await b.windowsApi.remove(win1);
    const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
    expect(s2.agentWindowId).not.toBe(win1);

    // Non-normal window type.
    b.addUserTab(s2.agentWindowId);
    await b.manager.stop("s2", { dropOnly: true, reusable: true });
    b.windows.get(s2.agentWindowId)!.type = "popup";
    const s3 = await b.manager.start("s3", { reuseAgentWindow: true });
    expect(s3.agentWindowId).not.toBe(s2.agentWindowId);

    // Window vanishes during createTab.
    b.addUserTab(s3.agentWindowId);
    await b.manager.stop("s3", { dropOnly: true, reusable: true });
    b.agentWindow.createTab.mockImplementationOnce(async () => {
      b.windows.delete(s3.agentWindowId);
      throw new Error(`No window with id: ${s3.agentWindowId}`);
    });
    const s4 = await b.manager.start("s4", { reuseAgentWindow: true });
    expect(s4.agentWindowId).not.toBe(s3.agentWindowId);

    // Home tab vanishes before queryTabs commit.
    b.addUserTab(s4.agentWindowId);
    await b.manager.stop("s4", { dropOnly: true, reusable: true });
    b.agentWindow.queryTabs.mockResolvedValueOnce([]);
    const s5 = await b.manager.start("s5", { reuseAgentWindow: true });
    expect(s5.agentWindowId).not.toBe(s4.agentWindowId);

    // Transient queryTabs failure best-effort removes the created home tab before falling back.
    const s5User = b.addUserTab(s5.agentWindowId);
    await handleSessionStop(
      b.manager,
      { session_id: "s5" },
      { tabManagement: { tabs: b.tabsApi, windows: b.windowsApi }, tabsQuery: b.tabsApi },
    );
    b.agentWindow.removeTab.mockClear();
    b.agentWindow.queryTabs.mockRejectedValueOnce(new Error("transient query failure"));
    const s6 = await b.manager.start("s6", { reuseAgentWindow: true });
    expect(s6.agentWindowId).not.toBe(s5.agentWindowId);
    expect(b.agentWindow.removeTab).toHaveBeenCalledOnce();
    expect(
      [...b.tabs.values()].filter((t) => t.windowId === s5.agentWindowId).map((t) => t.id),
    ).toEqual([s5User.id]);
  });

  it("preserves user window state on background reuse and applies explicit focus/size safely", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const winId = s1.agentWindowId;
    b.addUserTab(winId);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    // Background reuse with openAgentWindowMinimized enabled must NOT minimize or resize.
    b.agentWindow.updateWindow.mockClear();
    await handleSessionStart(
      b.manager,
      { session_id: "bg" },
      { preferences: makePrefs(true, true) },
    );
    expect(b.agentWindow.updateWindow).not.toHaveBeenCalled();
    await b.manager.stop("bg", { dropOnly: true, reusable: true });

    // Explicit focus un-minimizes and focuses.
    b.windows.get(winId)!.state = "minimized";
    b.agentWindow.updateWindow.mockClear();
    await b.manager.start("fg", { focused: true, reuseAgentWindow: true });
    expect(b.agentWindow.updateWindow).toHaveBeenCalledWith(winId, {
      focused: true,
      state: "normal",
    });
    // Unfocus before stop so the window is eligible for reuse by the sized start below.
    b.windows.get(winId)!.focused = false;
    await b.manager.stop("fg", { dropOnly: true, reusable: true });

    // Explicit size restores maximized window to normal before applying dimensions.
    b.windows.get(winId)!.state = "maximized";
    b.agentWindow.updateWindow.mockClear();
    await b.manager.start("sized", {
      size: { width: 1200, height: 800 },
      reuseAgentWindow: true,
    });
    expect(b.agentWindow.updateWindow).toHaveBeenNthCalledWith(1, winId, { state: "normal" });
    expect(b.agentWindow.updateWindow).toHaveBeenNthCalledWith(2, winId, {
      width: 1200,
      height: 800,
    });
  });

  it("reuses MRU window and purges closed idle windows on windows.onRemoved", async () => {
    const b = createFakeBrowser({ now: () => 5000 });
    const transport = { send: vi.fn() };
    const handler = attachSessionEventHandler({
      manager: b.manager,
      transport,
      windowEvents: b.windowsApi.onRemoved,
      tabEvents: b.tabsApi,
    });
    try {
      const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
      const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
      b.addUserTab(s1.agentWindowId);
      b.addUserTab(s2.agentWindowId);
      await b.manager.stop("s1", { dropOnly: true, reusable: true });
      await b.manager.stop("s2", { dropOnly: true, reusable: true });

      expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([
        s2.agentWindowId,
        s1.agentWindowId,
      ]);

      // Closing idle MRU window purges it immediately.
      await b.windowsApi.remove(s2.agentWindowId);
      await vi.waitFor(async () =>
        expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([
          s1.agentWindowId,
        ]),
      );

      const s3 = await b.manager.start("s3", { reuseAgentWindow: true });
      expect(s3.agentWindowId).toBe(s1.agentWindowId);
    } finally {
      handler.dispose();
    }
  });

  it("preserves reused windows during SW-restart orphan reaping and only registers clean ones reusable", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const winClean = s1.agentWindowId;
    const userTab = b.addUserTab(winClean);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
    expect(s2.agentWindowId).toBe(winClean);
    const s2Home = [...s2.agentCreatedTabs][0];

    // Also simulate a second crashed window holding an unreturned borrowed tab.
    const sBorrowed = await b.manager.start("s-borrowed", { reuseAgentWindow: false });
    const winBorrowed = sBorrowed.agentWindowId;
    const borrowedTab = b.addUserTab(winBorrowed);
    sBorrowed.borrowedTabs.set(borrowedTab.id!, {
      tabId: borrowedTab.id!,
      originalWindowId: 9999,
      originalIndex: 0,
    });
    await b.orphanLedger.readAll();

    // Restarted SW sharing chrome.storage.session.
    const restartedOrphan = new OrphanAgentWindowLedger({ storage: () => b.mem.area });
    const restartedReusable = new ReusableAgentWindowLedger({ storage: () => b.mem.area });
    const restartedManager = new SessionManager({
      agentWindow: b.agentWindow,
      orphanLedger: restartedOrphan,
      reusableLedger: restartedReusable,
    });
    const report = await restartedManager.reapOrphanAgentWindows({
      queryWindowTabs: (wid) => b.tabsApi.query({ windowId: wid }),
      removeWindow: (wid) => b.windowsApi.remove(wid),
      returnBorrowedTab: async () => false,
    });
    expect(report.closedWindowIds).toEqual([]);
    expect(report.preservedWindowIds).toEqual(expect.arrayContaining([winClean, winBorrowed]));
    expect(b.tabs.has(userTab.id!)).toBe(true);
    expect(b.tabs.has(s2Home)).toBe(true);
    expect((await restartedReusable.readAll()).map((e) => e.windowId)).toEqual([winClean]);
  });

  it("isolates pre-existing user tabs from detach, onReplaced, and tab_close", async () => {
    const b = createFakeBrowser();
    const transport = { send: vi.fn() };
    const router = new AgentWindowRouting(b.manager, b.chromeStub as unknown as typeof chrome);
    const handler = attachSessionEventHandler({
      manager: b.manager,
      transport,
      windowEvents: b.windowsApi.onRemoved,
      tabEvents: b.tabsApi,
    });
    try {
      const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
      const winId = s1.agentWindowId;
      const userTab = b.addUserTab(winId);
      await b.manager.stop("s1", { dropOnly: true, reusable: true });

      const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
      const homeTabId = [...s2.agentCreatedTabs][0];

      // tab_close refuses pre-existing user tab.
      const denied = await handleTabClose(
        b.manager,
        { session_id: "s2", tab_id: userTab.id! },
        { tabs: b.tabsApi, tabsQuery: b.tabsApi, windows: b.windowsApi },
      );
      expect(denied).toMatchObject({ code: "permission_denied" });

      // onReplaced on pre-existing user tab keeps it in userAddedTabs.
      const replacedId = 7777;
      b.tabs.set(replacedId, { ...b.tabs.get(userTab.id!)!, id: replacedId });
      b.tabs.delete(userTab.id!);
      b.manager.replaceTab(replacedId, userTab.id!);
      router.handleTabReplaced(replacedId, userTab.id!);
      expect(s2.userAddedTabs?.has(replacedId)).toBe(true);
      expect(s2.agentCreatedTabs.has(replacedId)).toBe(false);

      // Moving the pre-existing user tab out does not terminate s2.
      const otherWin = await b.windowsApi.create({ url: "https://other.example/" });
      await b.tabsApi.move(replacedId, { windowId: otherWin.id!, index: -1 });
      expect(b.manager.has("s2")).toBe(true);
      expect(transport.send).not.toHaveBeenCalled();

      // Re-add a user tab and close S2's home tab -> window stays open.
      const userTab2 = b.addUserTab(winId);
      const closedHome = await handleTabClose(
        b.manager,
        { session_id: "s2", tab_id: homeTabId },
        { tabs: b.tabsApi, tabsQuery: b.tabsApi, windows: b.windowsApi },
      );
      expect(closedHome).toEqual({ tab_id: homeTabId });
      expect(b.windows.has(winId)).toBe(true);
      expect(b.tabs.has(userTab2.id!)).toBe(true);
    } finally {
      handler.dispose();
      router.dispose();
    }
  });

  it("rolls back reused windows via dispatcher send failure without closing the window", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const winId = s1.agentWindowId;
    const userTab = b.addUserTab(winId);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    let onMessage!: (frame: unknown) => void;
    const transport: Transport = {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      send: vi.fn(() => {
        throw new Error("socket closed");
      }),
      onMessage: (cb) => {
        onMessage = cb as (frame: unknown) => void;
        return { dispose: () => {} };
      },
      onConnectionStateChange: () => ({ dispose: () => {} }),
      state: "connected",
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions: b.manager,
      interactionPreferences: makePrefs(true),
    });
    dispatcher.start();
    try {
      onMessage({ id: "req-1", method: "tool.session_start", params: { session_id: "s2" } });
      await vi.waitFor(() => expect(transport.send).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(b.manager.has("s2")).toBe(false));
      expect(b.agentWindow.remove).not.toHaveBeenCalled();
      expect(b.windows.has(winId)).toBe(true);
      expect(b.tabs.has(userTab.id!)).toBe(true);
      expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([winId]);
    } finally {
      dispatcher.stop();
    }

    // Also verify rollbackStart closes fresh windows normally.
    const fresh = await b.manager.start("fresh", { reuseAgentWindow: false });
    await b.manager.rollbackStart("fresh");
    expect(b.agentWindow.remove).toHaveBeenCalledWith(fresh.agentWindowId);
  });

  it("handles inactive background home tab safely across resize and screenshot", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const winId = s1.agentWindowId;
    const userTab = b.addUserTab(winId, "https://user.example/reading", true);
    await b.manager.stop("s1", { dropOnly: true, reusable: true });

    const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
    const homeTabId = [...s2.agentCreatedTabs][0];
    expect(b.tabs.get(userTab.id!)?.active).toBe(true);
    expect(b.tabs.get(homeTabId)?.active).toBe(false);

    const resize = await handleWindowResize(
      b.manager,
      { session_id: "s2", width: 1000, height: 700 },
      { windows: b.windowsApi, tabs: b.tabsApi },
    );
    expect(resize).toMatchObject({
      code: "invalid_params",
      data: { reason: "window_resize_inactive_tab", tab_id: homeTabId },
    });
    expect(b.tabs.get(userTab.id!)?.active).toBe(true);

    const captureVisibleTab = vi.fn(async () => "data:image/png;base64,");
    const cdpSend = vi.fn(async () => ({
      frameTree: { frame: { id: "root", loaderId: "L1" } },
      executionContextId: 1,
      result: { deepSerializedValue: { type: "node", value: { backendNodeId: 1 } } },
    }));
    const inactiveUser = b.addUserTab(winId, "https://user.example/bg", false);
    const blockedShot = await handleScreenshot(
      b.manager,
      { session_id: "s2", tab_id: inactiveUser.id! },
      {
        tabsApi: b.tabsApi,
        captureApi: { ...b.tabsApi, captureVisibleTab },
        sendToTab: async () => undefined,
      },
    );
    expect(blockedShot).toMatchObject({
      code: "invalid_params",
      data: { reason: "tab_not_active" },
    });
    expect(captureVisibleTab).not.toHaveBeenCalled();

    const controlledShot = await handleScreenshot(
      b.manager,
      { session_id: "s2" },
      {
        tabsApi: b.tabsApi,
        captureApi: { ...b.tabsApi, captureVisibleTab },
        cdp: {
          send: cdpSend,
          sendToFrame: vi.fn(async () => ({})),
          getAttachmentId: () => "att-1",
          trackSessionTab: vi.fn(),
        } as never,
        sendToTab: async () => undefined,
      },
    );
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(cdpSend).toHaveBeenCalledWith(homeTabId, "Page.getFrameTree", undefined);
    expect(controlledShot).toBeDefined();
  });

  it("skips currently focused windows, focused-at-release windows, and post-release focused windows", async () => {
    let clock = 1000;
    const b = createFakeBrowser({ now: () => clock });
    const handler = attachSessionEventHandler({
      manager: b.manager,
      transport: { send: vi.fn() },
      windowEvents: b.windowsApi.onRemoved,
      windowFocusEvents: b.windowsApi.onFocusChanged,
      tabEvents: b.tabsApi,
    });
    try {
      // 1) Currently focused window is skipped without deleting its entry.
      const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
      const win1 = s1.agentWindowId;
      b.addUserTab(win1);
      await b.manager.stop("s1", { dropOnly: true, reusable: true });
      b.windows.get(win1)!.focused = true;
      const s2 = await b.manager.start("s2", { reuseAgentWindow: true });
      expect(s2.agentWindowId).not.toBe(win1);
      expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
      b.windows.get(win1)!.focused = false;
      await b.manager.stop("s2");

      // 2) Window focused after release is evicted even after user switches focus away.
      clock = 2000;
      b.windowsApi.onFocusChanged.emit(win1);
      await vi.waitFor(async () =>
        expect((await b.reusableLedger.readAll()).some((e) => e.windowId === win1)).toBe(false),
      );
      b.windowsApi.onFocusChanged.emit(-1);
      const s3 = await b.manager.start("s3", { reuseAgentWindow: true });
      expect(s3.agentWindowId).not.toBe(win1);
      await b.manager.stop("s3");

      // 3) Window already focused at release time is NOT registered in reusableLedger.
      const s4 = await b.manager.start("s4", { focused: true, reuseAgentWindow: false });
      const win4 = s4.agentWindowId;
      b.addUserTab(win4);
      b.windows.get(win4)!.focused = true;
      await b.manager.stop("s4", { dropOnly: true, reusable: true });
      expect((await b.reusableLedger.readAll()).some((e) => e.windowId === win4)).toBe(false);
      // Even after user alt-tabs to another app (focused becomes false), win4 is still excluded.
      b.windows.get(win4)!.focused = false;
      const s5 = await b.manager.start("s5", { reuseAgentWindow: true });
      expect(s5.agentWindowId).not.toBe(win4);
      await b.manager.stop("s5");

      // 4) removeWindowIfReleasedBefore preserves a newer release after an older focus event.
      await b.reusableLedger.rememberWindow(win1, false, 3000);
      await b.reusableLedger.removeWindowIfReleasedBefore(win1, 2999);
      expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
      await b.reusableLedger.removeWindowIfReleasedBefore(win1, 3000);
      expect(await b.reusableLedger.readAll()).toEqual([]);

      // 5) onWindowPreservedReusable skips a focused window during orphan reaping.
      const sOrphan = await b.manager.start("s-orphan", { reuseAgentWindow: false });
      const winOrphan = sOrphan.agentWindowId;
      b.addUserTab(winOrphan);
      b.windows.get(winOrphan)!.focused = true;
      await b.orphanLedger.readAll();
      const restarted = new SessionManager({
        agentWindow: b.agentWindow,
        orphanLedger: new OrphanAgentWindowLedger({ storage: () => b.mem.area }),
        reusableLedger: new ReusableAgentWindowLedger({ storage: () => b.mem.area }),
      });
      await restarted.reapOrphanAgentWindows({
        queryWindowTabs: (wid) => b.tabsApi.query({ windowId: wid }),
        removeWindow: (wid) => b.windowsApi.remove(wid),
      });
      expect((await b.reusableLedger.readAll()).some((e) => e.windowId === winOrphan)).toBe(false);
    } finally {
      handler.dispose();
    }
  });

  it("drops a candidate on persistent non-abort reuse errors and falls back cleanly on repeated starts", async () => {
    const scenarios: Array<{
      name: string;
      startOpts: { focused?: boolean; size?: { width: number; height: number } };
      fail: (b: ReturnType<typeof createFakeBrowser>, badWin: number) => void;
    }> = [
      {
        name: "createTab",
        startOpts: {},
        fail: (b, badWin) => {
          const orig = b.tabsApi.create;
          b.agentWindow.createTab.mockImplementation(async (props) => {
            if (props.windowId === badWin) throw new Error("persistent createTab error");
            return orig(props);
          });
        },
      },
      {
        name: "createTab missing id",
        startOpts: {},
        fail: (b, badWin) => {
          const orig = b.tabsApi.create;
          b.agentWindow.createTab.mockImplementation(async (props) => {
            if (props.windowId === badWin) return {} as chrome.tabs.Tab;
            return orig(props);
          });
        },
      },
      {
        name: "activateTab",
        startOpts: { focused: true },
        fail: (b, badWin) => {
          const orig = b.tabsApi.update;
          b.agentWindow.activateTab.mockImplementation(async (tabId) => {
            if (b.tabs.get(tabId)?.windowId === badWin) {
              throw new Error("persistent activateTab error");
            }
            return orig(tabId, { active: true });
          });
        },
      },
      {
        name: "updateWindow focused",
        startOpts: { focused: true },
        fail: (b, badWin) => {
          const orig = b.windowsApi.update;
          b.agentWindow.updateWindow.mockImplementation(async (winId, info) => {
            if (winId === badWin) throw new Error("persistent updateWindow focus error");
            return orig(winId, info);
          });
        },
      },
      {
        name: "updateWindow size",
        startOpts: { size: { width: 900, height: 700 } },
        fail: (b, badWin) => {
          const orig = b.windowsApi.update;
          b.agentWindow.updateWindow.mockImplementation(async (winId, info) => {
            if (winId === badWin) throw new Error("persistent updateWindow size error");
            return orig(winId, info);
          });
        },
      },
      {
        name: "queryTabs",
        startOpts: {},
        fail: (b, badWin) => {
          const orig = b.tabsApi.query;
          b.agentWindow.queryTabs.mockImplementation(async (q) => {
            if (q.windowId === badWin) throw new Error("persistent queryTabs error");
            return orig(q);
          });
        },
      },
    ];

    for (const scenario of scenarios) {
      const b = createFakeBrowser();
      const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
      const badWin = s1.agentWindowId;
      const userTab = b.addUserTab(badWin);
      await handleSessionStop(
        b.manager,
        { session_id: "s1" },
        { tabManagement: { tabs: b.tabsApi, windows: b.windowsApi }, tabsQuery: b.tabsApi },
      );

      scenario.fail(b, badWin);

      const s2 = await b.manager.start("s2", { ...scenario.startOpts, reuseAgentWindow: true });
      expect(s2.agentWindowId, scenario.name).not.toBe(badWin);
      expect((await b.reusableLedger.readAll()).some((e) => e.windowId === badWin)).toBe(false);
      expect(b.agentWindow.remove).not.toHaveBeenCalled();
      expect([...b.tabs.values()].filter((t) => t.windowId === badWin).map((t) => t.id)).toEqual([
        userTab.id,
      ]);

      // Subsequent start also succeeds cleanly without hitting the bad window again.
      const s3 = await b.manager.start("s3", { ...scenario.startOpts, reuseAgentWindow: true });
      expect(s3.agentWindowId, scenario.name).not.toBe(badWin);
      await b.manager.stop("s2");
      await b.manager.stop("s3");
    }
  });

  it("skips candidate windows referenced as originalWindowId of live or staged borrows", async () => {
    const b = createFakeBrowser();
    const s1 = await b.manager.start("s1", { reuseAgentWindow: true });
    const win1 = s1.agentWindowId;
    const origTab = b.addUserTab(win1);
    await handleSessionStop(
      b.manager,
      { session_id: "s1" },
      { tabManagement: { tabs: b.tabsApi, windows: b.windowsApi }, tabsQuery: b.tabsApi },
    );

    // Session A holds a live borrow whose originalWindowId is win1.
    const ctxA = await b.manager.start("a", { reuseAgentWindow: false });
    ctxA.borrowedTabs.set(origTab.id!, {
      tabId: origTab.id!,
      originalWindowId: win1,
      originalIndex: 0,
    });
    const sLiveSkip = await b.manager.start("b-live", { reuseAgentWindow: true });
    expect(sLiveSkip.agentWindowId).not.toBe(win1);
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
    await b.manager.stop("b-live");

    // Convert live borrow into a staged borrow -> still skipped without evicting win1.
    ctxA.borrowedTabs.delete(origTab.id!);
    await b.manager.stageBorrowedTab("a", {
      tabId: origTab.id!,
      originalWindowId: win1,
      originalIndex: 0,
    });
    const sStagedSkip = await b.manager.start("b-staged", { reuseAgentWindow: true });
    expect(sStagedSkip.agentWindowId).not.toBe(win1);
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
    await b.manager.stop("b-staged");

    // Unstage -> win1 becomes eligible again.
    await b.manager.unstageBorrowedTab("a", origTab.id!);

    // Race: session A stages a borrow targeting win1 while session B is awaiting queryTabs.
    const origQuery = b.tabsApi.query;
    b.agentWindow.queryTabs.mockImplementationOnce(async (q) => {
      await b.manager.stageBorrowedTab("a", {
        tabId: origTab.id!,
        originalWindowId: win1,
        originalIndex: 0,
      });
      return origQuery(q);
    });
    const sRace = await b.manager.start("b-race", { reuseAgentWindow: true });
    expect(sRace.agentWindowId).not.toBe(win1);
    expect((await b.reusableLedger.readAll()).map((e) => e.windowId)).toEqual([win1]);
    expect([...b.tabs.values()].filter((t) => t.windowId === win1).map((t) => t.id)).toEqual([
      origTab.id,
    ]);
    await b.manager.stop("b-race");

    await b.manager.unstageBorrowedTab("a", origTab.id!);
    const sReused = await b.manager.start("b-ok", { reuseAgentWindow: true });
    expect(sReused.agentWindowId).toBe(win1);
  });
});

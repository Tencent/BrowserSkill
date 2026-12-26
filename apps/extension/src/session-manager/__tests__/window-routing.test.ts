import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSessionStop } from "@/tools/session";
import { resolveCdpAccessibleTargetTab, resolveTargetTab } from "@/tools/shared";
import { handleTabCreate, handleTabReturn } from "@/tools/tabs";
import { SessionManager } from "../manager";
import { beginTabCreation } from "../tab-creation";
import { AgentWindowRouting, isBrowserNewTabUrl } from "../window-routing";

function event<T extends (...args: never[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener: (fn: T) => listeners.add(fn),
    removeListener: (fn: T) => listeners.delete(fn),
    emit: (...args: Parameters<T>) => {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

const dispose: Array<() => void> = [];
afterEach(() => {
  for (const stop of dispose.splice(0)) stop();
  vi.useRealTimers();
});

async function fixture() {
  vi.useFakeTimers();
  const windows = new Map<number, chrome.windows.Window>([
    [1, { id: 1, type: "normal", focused: true, incognito: false } as chrome.windows.Window],
    [2, { id: 2, type: "normal", focused: false, incognito: false } as chrome.windows.Window],
    [10, { id: 10, type: "normal", focused: false, incognito: false } as chrome.windows.Window],
  ]);
  const tabs = new Map<number, chrome.tabs.Tab>([
    [100, { id: 100, windowId: 10, active: true, incognito: false } as chrome.tabs.Tab],
  ]);
  const agentWindow = {
    create: vi.fn(async () => ({ windowId: 10, initialTabIds: [100] })),
    ensureActiveTab: async (windowId: number) => windowId * 10,
    remove: async () => {},
  };
  const manager = new SessionManager({ agentWindow });
  const task = await manager.start("agent");
  let nextWindow = 20;
  const api = {
    tabs: {
      onCreated: event<(tab: chrome.tabs.Tab) => void>(),
      onAttached: event<(id: number, info: object) => void>(),
      onDetached: event<(id: number, info: object) => void>(),
      onUpdated: event<(id: number, info: object, tab: chrome.tabs.Tab) => void>(),
      onRemoved: event<(id: number, info: object) => void>(),
      onReplaced: event<(addedTabId: number, removedTabId: number) => void>(),
      get: vi.fn(async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error("No tab");
        return { ...tab };
      }),
      query: vi.fn(async ({ windowId, active }: chrome.tabs.QueryInfo) =>
        [...tabs.values()].filter((t) => t.windowId === windowId && (!active || t.active)),
      ),
      move: vi.fn(async (id: number, { windowId }: { windowId: number }) => {
        if (!windows.has(windowId)) throw new Error("No window");
        const tab = tabs.get(id)!;
        api.tabs.onDetached.emit(id, { oldWindowId: tab.windowId });
        tab.windowId = windowId;
        api.tabs.onAttached.emit(id, { newWindowId: windowId });
        return { ...tab };
      }),
      update: vi.fn(async (id: number, change: object) => Object.assign(tabs.get(id)!, change)),
    },
    windows: {
      onFocusChanged: event<(id: number) => void>(),
      onRemoved: event<(id: number) => void>(),
      get: vi.fn(async (id: number) => {
        const window = windows.get(id);
        if (!window) throw new Error("No window");
        return { ...window };
      }),
      getAll: vi.fn(async () => [...windows.values()].map((w) => ({ ...w }))),
      create: vi.fn(async ({ tabId }: { tabId: number }) => {
        const id = nextWindow++;
        const window = {
          id,
          type: "normal",
          incognito: tabs.get(tabId)!.incognito,
          focused: false,
        } as chrome.windows.Window;
        windows.set(id, window);
        await api.tabs.move(tabId, { windowId: id });
        return window;
      }),
      update: vi.fn(async (id: number, change: object) => Object.assign(windows.get(id)!, change)),
    },
    webNavigation: {
      onCreatedNavigationTarget: event<(details: { tabId: number; sourceTabId: number }) => void>(),
    },
  };
  const userControlled = vi.fn(() => false);
  const userHeld = vi.fn(() => false);
  const router = new AgentWindowRouting(
    manager,
    api as unknown as typeof chrome,
    userControlled,
    userHeld,
  );
  dispose.push(() => router.dispose());
  api.tabs.onCreated.emit(tabs.get(100)!);
  await vi.advanceTimersByTimeAsync(0);
  function add(id: number, props: Partial<chrome.tabs.Tab> = {}) {
    const tab = {
      id,
      windowId: 10,
      active: false,
      incognito: false,
      index: 1,
      ...props,
    } as chrome.tabs.Tab;
    tabs.set(id, tab);
    api.tabs.onCreated.emit(tab);
    return tab;
  }
  async function focus(id: number) {
    for (const window of windows.values()) window.focused = window.id === id;
    api.windows.onFocusChanged.emit(id);
    await vi.advanceTimersByTimeAsync(0);
  }
  return {
    api,
    manager,
    task,
    router,
    tabs,
    windows,
    add,
    focus,
    userControlled,
    userHeld,
    agentWindow,
  };
}

describe("Agent Window routing", () => {
  it("skips an external active tab before routing without changing browser selection", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true });
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
      active: false,
    });
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.api.tabs.update).not.toHaveBeenCalled();
    expect(await resolveTargetTab(f.manager, f.task, 101, f.api.tabs)).toMatchObject({
      tabId: 101,
    });
  });

  it("fails default resolution when only unclaimed tabs await routing", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.task.agentCreatedTabs.clear();
    f.add(101, { active: true });
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      code: "not_found",
    });
  });

  it("prefers the most recently used controlled tab when an external tab becomes active", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.tabs.get(100)!.lastAccessed = 1;
    f.task.agentCreatedTabs.add(102);
    f.add(102, { lastAccessed: 2 });
    f.add(101, { active: true, lastAccessed: 3 });
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 102,
    });
  });

  it("accepts confirmed page provenance as a local default without granting ownership", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 101,
    });
    expect(f.manager.findControllingSession(101)).toBeNull();
  });

  it("accepts a newly claimed tab before its routing timer expires", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true });
    f.task.observedTabs = new Set([101]);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 101,
    });
  });

  it("releases a routing exclusion when the user moves the tab before asking for help", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true });
    await f.api.tabs.move(101, { windowId: 2 });
    f.userControlled.mockReturnValue(true);
    await f.api.tabs.move(101, { windowId: 10 });
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 101,
    });
  });

  it("does not pick a pending external tab as the accessible-page fallback", async () => {
    const f = await fixture();
    f.tabs.get(100)!.url = "chrome://newtab/";
    f.add(101, { url: "https://user.example/" });
    expect(
      await resolveCdpAccessibleTargetTab(f.manager, f.task, undefined, f.api.tabs, "snapshot"),
    ).toMatchObject({
      code: "permission_denied",
    });
  });

  it("keeps an unrouteable external tab out of default targeting after retries", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true });
    f.api.tabs.move.mockRejectedValue(new Error("Move unavailable"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("returns unrelated tabs to the last user window after viewing the task", async () => {
    const f = await fixture();
    await f.focus(2);
    await f.focus(10);
    f.add(101, { active: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(2);
    expect(f.api.windows.update).toHaveBeenCalledWith(2, { focused: true });
    expect(f.api.tabs.update).toHaveBeenCalledWith(101, { active: true });
    expect(f.task.agentCreatedTabs.has(101)).toBe(false);
  });

  it("does not steal focus or select a user tab for a background arrival", async () => {
    const f = await fixture();
    await f.focus(-1);
    f.add(101, { active: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
    expect(f.api.windows.update).not.toHaveBeenCalled();
    expect(f.api.tabs.update).not.toHaveBeenCalled();
  });

  it("creates one replacement user window for simultaneous arrivals", async () => {
    const f = await fixture();
    f.windows.delete(1);
    f.windows.delete(2);
    f.add(101);
    f.add(102);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.windows.create).toHaveBeenCalledExactlyOnceWith({
      tabId: 101,
      type: "normal",
      focused: false,
    });
    expect(f.tabs.get(101)?.windowId).toBe(20);
    expect(f.tabs.get(102)?.windowId).toBe(20);
  });

  it("excludes other task windows and incompatible private windows", async () => {
    const f = await fixture();
    f.agentWindow.create.mockResolvedValueOnce({ windowId: 11, initialTabIds: [110] });
    await f.manager.start("other");
    f.windows.set(11, { ...f.windows.get(10)!, id: 11 });
    f.windows.delete(1);
    f.windows.get(2)!.incognito = true;
    f.add(101);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(20);
    expect(f.api.windows.create).toHaveBeenCalledOnce();
  });

  it("preserves the private browsing context when a replacement is needed", async () => {
    const f = await fixture();
    f.windows.get(10)!.incognito = true;
    f.add(101, { incognito: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.windows.create).toHaveBeenCalledExactlyOnceWith({
      tabId: 101,
      type: "normal",
      focused: false,
      incognito: true,
    });
  });

  it("waits for the actual create result while a user opens another tab", async () => {
    const f = await fixture();
    let complete!: (tab: chrome.tabs.Tab) => void;
    const created = new Promise<chrome.tabs.Tab>((resolve) => {
      complete = resolve;
    });
    const work = handleTabCreate(
      f.manager,
      { session_id: "agent" },
      {
        tabs: { ...f.api.tabs, create: () => created } as never,
      },
    );
    f.add(101);
    const own = f.add(102);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    complete(own);
    await work;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tabs.get(101)?.windowId).toBe(1);
    expect(f.tabs.get(102)?.windowId).toBe(10);
  });

  it("keeps claimed, borrowing and page-opened tabs without claiming unrelated ones", async () => {
    const f = await fixture();
    f.task.agentCreatedTabs.add(101);
    f.add(101);
    f.manager.tryReserveBorrow(102, "agent");
    f.add(102);
    f.add(103, { openerTabId: 100 });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 103, sourceTabId: 100 });
    f.add(104);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 104, sourceTabId: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.task.agentCreatedTabs).toEqual(new Set([100, 101]));
    // Later updates must not reinterpret a noopener child as an external link.
    f.api.tabs.onUpdated.emit(104, { status: "complete" }, f.tabs.get(104)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
  });

  it("routes external tabs even when Chrome gives them an opener", async () => {
    const f = await fixture();
    f.add(101, { openerTabId: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
  });

  it("keeps a page-opened tab after its source closes", async () => {
    const f = await fixture();
    f.task.agentCreatedTabs.add(101);
    f.add(101);
    f.add(102);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    f.tabs.delete(101);
    f.manager.forgetClosedTab(101);
    f.api.tabs.onRemoved.emit(101, { windowId: 10, isWindowClosing: false });
    await vi.advanceTimersByTimeAsync(150);
    f.api.tabs.onUpdated.emit(102, { title: "Destination" }, f.tabs.get(102)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("retains multi-level page provenance after human assistance ends", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.add(101);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
    f.add(102);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    await vi.advanceTimersByTimeAsync(150);
    f.userControlled.mockReturnValue(false);
    for (const id of [101, 102])
      f.api.tabs.onUpdated.emit(id, { title: "Help completed" }, f.tabs.get(id)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.manager.findControllingSession(101)).toBeNull();
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("uses the source window at creation even if the source later moves", async () => {
    const f = await fixture();
    f.add(101);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
    await f.api.tabs.move(100, { windowId: 2 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(101)).toBeNull();
  });

  it("does not infer the source window from control of a relocated tab", async () => {
    const f = await fixture();
    await f.api.tabs.move(100, { windowId: 2 });
    f.add(101);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
  });

  it("retains provenance received before target creation for an uncontrolled source", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.add(101);
    f.userControlled.mockReturnValue(false);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    f.add(102);
    f.tabs.delete(101);
    f.api.tabs.onRemoved.emit(101, { windowId: 10, isWindowClosing: false });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("records an attached source before its asynchronous tab lookup completes", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.add(101, { windowId: 2 });
    const get = f.api.tabs.get.getMockImplementation()!;
    let complete!: (tab: chrome.tabs.Tab) => void;
    f.api.tabs.get.mockImplementationOnce(() => new Promise((resolve) => (complete = resolve)));
    await f.api.tabs.move(101, { windowId: 10 });
    f.add(102);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    const source = await get(101);
    f.tabs.delete(101);
    f.api.tabs.onRemoved.emit(101, { windowId: 10, isWindowClosing: false });
    complete(source);
    f.userControlled.mockReturnValue(false);
    f.api.tabs.onUpdated.emit(102, { title: "Complete" }, f.tabs.get(102)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("forgets a page's routing exemption when it is detached", async () => {
    const f = await fixture();
    f.add(101);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(10);
    await f.api.tabs.move(101, { windowId: 2 });
    await f.api.tabs.move(101, { windowId: 10 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
  });

  it("waits for popup observation to settle before routing", async () => {
    const f = await fixture();
    const finish = beginTabCreation(f.task);
    f.add(101);
    await vi.advanceTimersByTimeAsync(500);
    f.task.observedTabs = new Set([101]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
  });

  it("scans tabs opened during session startup", async () => {
    const f = await fixture();
    f.tabs.set(101, { id: 101, windowId: 10, incognito: false } as chrome.tabs.Tab);
    f.router.sync();
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
    expect(f.tabs.get(100)?.windowId).toBe(10);
  });

  it("records source windows from the startup scan during human assistance", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.tabs.set(101, { id: 101, windowId: 10, incognito: false } as chrome.tabs.Tab);
    f.router.sync();
    await vi.advanceTimersByTimeAsync(0);
    f.add(102);
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    f.userControlled.mockReturnValue(false);
    f.api.tabs.onUpdated.emit(102, { title: "Complete" }, f.tabs.get(102)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("leaves user interactions during recording or human assistance alone", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.add(101);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
  });

  it("does not move tabs after session termination", async () => {
    const f = await fixture();
    f.add(101);
    await f.manager.stop("agent", { dropOnly: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    f.router.dispose();
    expect(f.tabs.get(101)?.windowId).toBe(10);
  });

  it("can reconsider a tab if a session teardown did not close its window", async () => {
    const f = await fixture();
    f.add(101);
    await f.manager.withExpectedWindowClose(f.task, () => vi.advanceTimersByTimeAsync(150));
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    f.api.tabs.onUpdated.emit(101, { status: "complete" }, f.tabs.get(101)!);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
  });

  it.each([
    "relocation",
    "disposal",
    "borrow",
  ])("rechecks %s during destination lookup", async (change) => {
    const f = await fixture();
    const getAll = f.api.windows.getAll.getMockImplementation()!;
    f.api.windows.getAll.mockImplementationOnce(async () => {
      if (change === "relocation") f.tabs.get(101)!.windowId = 2;
      if (change === "disposal") f.router.dispose();
      if (change === "borrow") f.manager.tryReserveBorrow(101, "agent");
      return getAll();
    });
    f.add(101);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.api.windows.create).not.toHaveBeenCalled();
  });

  it("retains navigation provenance arriving during destination lookup", async () => {
    const f = await fixture();
    const getAll = f.api.windows.getAll.getMockImplementation()!;
    f.api.windows.getAll.mockImplementationOnce(async () => {
      f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 101, sourceTabId: 100 });
      return getAll();
    });
    f.add(101);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
  });

  it("preserves a borrowing tab when attachment precedes commit", async () => {
    const f = await fixture();
    const reservation = f.manager.tryReserveBorrow(101, "agent");
    expect(reservation).toHaveProperty("commit");
    f.tabs.set(101, { id: 101, windowId: 10 } as chrome.tabs.Tab);
    f.api.tabs.onAttached.emit(101, { newWindowId: 10 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
  });

  it("retries a failed move and reselects a destination that has closed", async () => {
    const f = await fixture();
    f.api.tabs.move.mockImplementationOnce(async () => {
      f.windows.delete(1);
      throw new Error("Window closed");
    });
    f.add(101);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.tabs.get(101)?.windowId).toBe(2);
    expect(f.api.windows.create).not.toHaveBeenCalled();
  });

  it("does not refocus Chrome if the user switches applications during a move", async () => {
    const f = await fixture();
    await f.focus(10);
    const move = f.api.tabs.move.getMockImplementation()!;
    f.api.tabs.move.mockImplementationOnce(async (id, options) => {
      f.api.windows.onFocusChanged.emit(-1);
      return move(id, options);
    });
    f.add(101, { active: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(101)?.windowId).toBe(1);
    expect(f.api.windows.update).not.toHaveBeenCalled();
  });

  it("keeps replaced Agent-created and borrowed tabs in the Agent Window and supports tab_return & session_stop", async () => {
    const f = await fixture();
    // Simulate a borrowed tab (105) originally from user window 1, now living in Agent Window 10.
    f.tabs.set(105, { id: 105, windowId: 10, active: false, incognito: false } as chrome.tabs.Tab);
    f.task.borrowedTabs.set(105, {
      tabId: 105,
      originalWindowId: 1,
      originalIndex: 0,
      originalPinned: false,
      originalGroupId: -1,
    });

    // Chrome Memory Saver / prerender replaces both an agentCreated tab (100 -> 200)
    // and a borrowed tab (105 -> 205) in place inside Agent Window 10.
    f.tabs.delete(100);
    f.tabs.set(200, { id: 200, windowId: 10, active: true, incognito: false } as chrome.tabs.Tab);
    f.manager.replaceTab(200, 100);
    f.api.tabs.onReplaced.emit(200, 100);

    f.tabs.delete(105);
    f.tabs.set(205, { id: 205, windowId: 10, active: false, incognito: false } as chrome.tabs.Tab);
    f.manager.replaceTab(205, 105);
    f.api.tabs.onReplaced.emit(205, 105);

    // Even if Chrome also fires onCreated/onUpdated for the replacement tabIds,
    // AgentWindowRouting must NOT move them out to the user window after 100ms.
    f.api.tabs.onCreated.emit(f.tabs.get(200)!);
    f.api.tabs.onCreated.emit(f.tabs.get(205)!);
    await vi.advanceTimersByTimeAsync(200);

    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(200)?.windowId).toBe(10);
    expect(f.tabs.get(205)?.windowId).toBe(10);
    expect(f.task.agentCreatedTabs.has(200)).toBe(true);
    expect(f.task.agentCreatedTabs.has(100)).toBe(false);
    expect(f.task.borrowedTabs.get(205)?.tabId).toBe(205);
    expect(f.task.borrowedTabs.has(105)).toBe(false);

    // tool.tab_return works on the replacement tabId (205) and returns it to window 1.
    const tabMutationApi = {
      get: f.api.tabs.get,
      query: vi.fn(async (info: chrome.tabs.QueryInfo) =>
        [...f.tabs.values()].filter((t) =>
          info.windowId === undefined ? true : t.windowId === info.windowId,
        ),
      ),
      move: f.api.tabs.move,
      update: f.api.tabs.update,
      remove: vi.fn(async (id: number) => {
        f.tabs.delete(id);
      }),
      create: vi.fn(),
      group: vi.fn(),
    };
    const returned = await handleTabReturn(
      f.manager,
      { session_id: "agent", tab_id: 205 },
      {
        tabs: tabMutationApi as never,
        windows: f.api.windows as never,
      },
    );
    expect(returned).toMatchObject({ tab_id: 205, returned_to_window_id: 1 });
    expect(f.tabs.get(205)?.windowId).toBe(1);

    // session_stop cleanly closes the Agent Window without leaking the replaced owned tab (200).
    const stopped = await handleSessionStop(
      f.manager,
      { session_id: "agent" },
      {
        tabsQuery: { get: f.api.tabs.get, query: tabMutationApi.query } as never,
        tabManagement: { tabs: tabMutationApi as never, windows: f.api.windows as never },
      },
    );
    expect(stopped).toEqual({});
    expect(f.manager.has("agent")).toBe(false);
  });

  it("recognizes browser New Tab URLs without matching about:blank or external pages", () => {
    for (const url of [
      "chrome://newtab/",
      "chrome://newtab",
      "chrome://new-tab-page/",
      "chrome://new-tab-page-third-party/",
      "edge://newtab/",
      "brave://newtab/",
      "vivaldi://newtab/",
      "chrome://vivaldi-webui/startpage?section=Speed-dials",
      "chrome://vivaldi-webui/startpage/",
      "opera://startpage/",
      "chrome://startpage/",
      "browser://newtab/",
      "about:newtab",
      "about:home",
      "about:privatebrowsing",
    ]) {
      expect(isBrowserNewTabUrl(url), url).toBe(true);
    }
    for (const url of [
      undefined,
      "",
      "about:blank",
      "chrome://settings/",
      "chrome://extensions/",
      "chrome://vivaldi-webui/startpage2",
      "chrome-extension://abcdefghijklmnop/options.html",
      "https://example.com/newtab",
      "http://newtab/",
      "not a url",
    ]) {
      expect(isBrowserNewTabUrl(url), String(url)).toBe(false);
    }
  });

  it.each([
    "chrome://newtab/",
    "edge://newtab/",
    "about:newtab",
  ])("keeps a user-opened %s tab in the Agent Window across navigation without granting control", async (newTabUrl) => {
    const f = await fixture();
    await f.focus(10);
    f.tabs.get(100)!.active = false;
    f.tabs.get(100)!.url = "https://task.example/";
    f.add(101, { active: true, pendingUrl: newTabUrl, url: "" });
    await vi.advanceTimersByTimeAsync(200);

    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.api.windows.update).not.toHaveBeenCalled();
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(101)).toBeNull();

    // Navigating the user-opened tab to an ordinary web page keeps it in place.
    f.tabs.get(101)!.pendingUrl = undefined;
    f.tabs.get(101)!.url = "https://user-notes.example/";
    f.api.tabs.onUpdated.emit(
      101,
      { status: "complete", url: "https://user-notes.example/" },
      f.tabs.get(101)!,
    );
    await vi.advanceTimersByTimeAsync(200);

    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(101)).toBeNull();

    // Default implicit targeting skips the active user-opened tab and stays on the controlled tab.
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
    // Explicit tab_id still resolves for local passive reads.
    expect(await resolveTargetTab(f.manager, f.task, 101, f.api.tabs)).toMatchObject({
      tabId: 101,
    });

    // Accessible-page fallback also skips the user-opened tab when the controlled tab is restricted.
    f.tabs.get(100)!.url = "chrome://settings/";
    expect(
      await resolveCdpAccessibleTargetTab(f.manager, f.task, undefined, f.api.tabs, "snapshot"),
    ).toMatchObject({
      code: "permission_denied",
    });

    // session_stop closes only agent-created tabs and releases the window with the user tab intact.
    const tabMutationApi = {
      get: f.api.tabs.get,
      query: vi.fn(async (info: chrome.tabs.QueryInfo) =>
        [...f.tabs.values()].filter((t) =>
          info.windowId === undefined ? true : t.windowId === info.windowId,
        ),
      ),
      move: f.api.tabs.move,
      update: f.api.tabs.update,
      remove: vi.fn(async (id: number) => {
        f.tabs.delete(id);
      }),
      create: vi.fn(),
      group: vi.fn(),
    };
    const stopped = await handleSessionStop(
      f.manager,
      { session_id: "agent" },
      {
        tabsQuery: { get: f.api.tabs.get, query: tabMutationApi.query } as never,
        tabManagement: { tabs: tabMutationApi as never, windows: f.api.windows as never },
      },
    );
    expect(stopped).toEqual({ window_released: true });
    expect(f.tabs.has(100)).toBe(false);
    expect(f.tabs.has(101)).toBe(true);
  });

  it("promotes a blank new tab when its New Tab URL arrives on update or lookup, but not an external link", async () => {
    const f = await fixture();
    // Case 1: onCreated has empty URL; onUpdated delivers chrome://newtab/ before settle timeout.
    f.add(101, { active: true, url: "", pendingUrl: undefined });
    f.tabs.get(101)!.url = "chrome://newtab/";
    f.api.tabs.onUpdated.emit(101, { url: "chrome://newtab/" }, f.tabs.get(101)!);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);

    // Case 2: onCreated has empty URL; tabs.get inside route() discovers chrome://newtab/.
    f.add(102, { active: false, url: "", pendingUrl: undefined });
    f.tabs.get(102)!.url = "chrome://newtab/";
    await vi.advanceTimersByTimeAsync(200);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(102)).toBe(true);

    // Case 3: an external link that later navigates to chrome://newtab/ before routing is NOT exempted.
    f.add(103, { active: false, pendingUrl: "https://external.example/" });
    f.tabs.get(103)!.pendingUrl = undefined;
    f.tabs.get(103)!.url = "chrome://newtab/";
    f.api.tabs.onUpdated.emit(103, { url: "chrome://newtab/" }, f.tabs.get(103)!);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.tabs.get(103)?.windowId).toBe(1);
    expect(f.task.userAddedTabs?.has(103)).toBe(false);
  });

  it("still routes about:blank and external extension options tabs out of the Agent Window", async () => {
    const f = await fixture();
    f.add(101, { url: "about:blank" });
    f.add(102, { url: "chrome-extension://other-extension/options.html" });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.tabs.get(101)?.windowId).toBe(1);
    expect(f.tabs.get(102)?.windowId).toBe(1);
  });

  it("propagates implicit-target exclusion to popups opened from a user-added tab", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true, pendingUrl: "chrome://newtab/" });
    f.tabs.get(101)!.pendingUrl = undefined;
    f.tabs.get(101)!.url = "https://user-mail.example/";
    f.tabs.get(101)!.active = false;
    f.add(102, { active: true, url: "https://user-mail.example/attachment" });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    await vi.advanceTimersByTimeAsync(200);

    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(102)).toBe(true);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("preserves user-added tab retention and implicit-target exclusion across onReplaced", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.add(101, { active: true, pendingUrl: "chrome://newtab/" });
    f.tabs.get(101)!.pendingUrl = undefined;
    f.tabs.get(101)!.url = "https://user-docs.example/";

    // Simulate Chrome firing routing's onReplaced before manager.replaceTab.
    f.tabs.delete(101);
    f.tabs.set(201, {
      id: 201,
      windowId: 10,
      active: true,
      incognito: false,
      url: "https://user-docs.example/",
    } as chrome.tabs.Tab);
    f.api.tabs.onReplaced.emit(201, 101);
    f.manager.replaceTab(201, 101);
    f.api.tabs.onUpdated.emit(201, { status: "complete" }, f.tabs.get(201)!);
    await vi.advanceTimersByTimeAsync(200);

    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(201)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(201)).toBe(true);
    expect(f.task.userAddedTabs?.has(101)).toBe(false);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("keeps tabs created or attached during user-controlled mode after control resumes", async () => {
    const f = await fixture();
    f.userControlled.mockReturnValue(true);
    f.add(101, { url: "https://bookmark.example/" });

    // Also attach a tab while userControlled is true and flip userControlled to false
    // before the async tabs.get resolves.
    f.add(102, { windowId: 2, url: "https://dragged.example/" });
    const get = f.api.tabs.get.getMockImplementation()!;
    let resolveAttachedGet!: (tab: chrome.tabs.Tab) => void;
    f.api.tabs.get.mockImplementationOnce(
      () => new Promise((resolve) => (resolveAttachedGet = resolve)),
    );
    await f.api.tabs.move(102, { windowId: 10 });
    f.userControlled.mockReturnValue(false);
    resolveAttachedGet(await get(102));
    await vi.advanceTimersByTimeAsync(0);

    // Subsequent onUpdated events after userControlled ends must not retroactively evict either tab.
    f.api.tabs.onUpdated.emit(101, { title: "Updated bookmark" }, f.tabs.get(101)!);
    f.api.tabs.onUpdated.emit(102, { title: "Updated dragged" }, f.tabs.get(102)!);
    await vi.advanceTimersByTimeAsync(200);

    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.manager.findControllingSession(101)).toBeNull();
    expect(f.manager.findControllingSession(102)).toBeNull();
  });

  it("forgets user-added retention when the tab is detached from the Agent Window", async () => {
    const f = await fixture();
    f.add(101, { pendingUrl: "chrome://newtab/" });
    f.tabs.get(101)!.pendingUrl = undefined;
    f.tabs.get(101)!.url = "https://user-page.example/";
    await vi.advanceTimersByTimeAsync(200);
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);

    await f.api.tabs.move(101, { windowId: 2 });
    expect(f.task.userAddedTabs?.has(101)).toBe(false);

    // Dragging it back when userControlled is false routes it out like any other foreign tab.
    await f.api.tabs.move(101, { windowId: 10 });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.tabs.get(101)?.windowId).toBe(1);
  });

  it("keeps Firefox about:blank -> about:newtab bootstrap and about:privatebrowsing New Tabs", async () => {
    const f = await fixture();
    // Firefox normal New Tab often fires onCreated with about:blank before updating to about:newtab.
    f.add(101, { active: true, url: "about:blank", pendingUrl: undefined });
    f.tabs.get(101)!.url = "about:newtab";
    f.api.tabs.onUpdated.emit(101, { url: "about:newtab" }, f.tabs.get(101)!);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);

    // Firefox Private Browsing New Tab uses about:privatebrowsing.
    f.windows.get(10)!.incognito = true;
    f.add(102, { active: true, incognito: true, url: "about:privatebrowsing" });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.api.tabs.move).not.toHaveBeenCalled();
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(102)).toBe(true);
  });

  it("keeps pending or exhausted external links excluded when userControlled/userHeld toggles", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.tabs.get(100)!.url = "https://task.example/";

    // Path A: retries exhausted -> still in pendingRoutingTabs -> userHeld turns on & onUpdated fires.
    f.add(101, { active: true, url: "https://external-exhausted.example/" });
    f.api.tabs.move.mockRejectedValue(new Error("Move unavailable"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.task.pendingRoutingTabs?.has(101)).toBe(true);
    f.userHeld.mockReturnValue(true);
    f.api.tabs.onUpdated.emit(101, { title: "Updated" }, f.tabs.get(101)!);
    await vi.advanceTimersByTimeAsync(200);
    f.userHeld.mockReturnValue(false);
    expect(f.task.pendingRoutingTabs?.has(101)).toBe(true);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });

    // Path B: external link arrives, userHeld turns on before 100ms settle expires, then resumes.
    f.api.tabs.move.mockReset();
    f.add(102, { active: true, url: "https://external-in-flight.example/" });
    f.tabs.get(101)!.active = false;
    await vi.advanceTimersByTimeAsync(50);
    f.userHeld.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(150);
    f.userHeld.mockReturnValue(false);
    expect(f.task.pendingRoutingTabs?.has(102)).toBe(true);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });

    // Path C: pending external link replaced via tabs.onReplaced while userHeld is true stays excluded.
    f.userHeld.mockReturnValue(true);
    f.tabs.delete(101);
    f.tabs.set(201, {
      id: 201,
      windowId: 10,
      active: true,
      incognito: false,
      url: "https://external-exhausted.example/",
    } as chrome.tabs.Tab);
    f.manager.replaceTab(201, 101);
    f.router.handleTabReplaced(201, 101);
    f.userHeld.mockReturnValue(false);
    expect(f.task.pendingRoutingTabs?.has(201)).toBe(true);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("excludes tabs opened or dragged during userHeld from default targeting and accessible fallback", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.tabs.get(100)!.url = "chrome://settings/";

    f.userHeld.mockReturnValue(true);
    f.add(101, { active: false, url: "https://private-bookmark.example/" });
    f.add(102, { windowId: 2, active: true, url: "https://private-dragged.example/" });
    await f.api.tabs.move(102, { windowId: 10 });
    await vi.advanceTimersByTimeAsync(0);
    f.userHeld.mockReturnValue(false);

    f.api.tabs.onUpdated.emit(101, { title: "Bookmark" }, f.tabs.get(101)!);
    f.api.tabs.onUpdated.emit(102, { title: "Dragged" }, f.tabs.get(102)!);
    await vi.advanceTimersByTimeAsync(200);

    expect(f.tabs.get(101)?.windowId).toBe(10);
    expect(f.tabs.get(102)?.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);
    expect(f.task.userAddedTabs?.has(102)).toBe(true);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
    expect(
      await resolveCdpAccessibleTargetTab(f.manager, f.task, undefined, f.api.tabs, "snapshot"),
    ).toMatchObject({
      code: "permission_denied",
    });

    // Dragging a chrome://newtab/ during userControlled (help) also enters userAddedTabs once tabs.get resolves.
    f.userControlled.mockReturnValue(true);
    f.add(103, { windowId: 2, active: true, url: "chrome://newtab/" });
    await f.api.tabs.move(103, { windowId: 10 });
    await vi.advanceTimersByTimeAsync(0);
    f.userControlled.mockReturnValue(false);
    expect(f.task.userAddedTabs?.has(103)).toBe(true);
  });

  it("does not pollute userAddedTabs when tool.tab_create opens chrome://newtab/", async () => {
    const f = await fixture();
    let complete!: (tab: chrome.tabs.Tab) => void;
    const created = new Promise<chrome.tabs.Tab>((resolve) => {
      complete = resolve;
    });
    const work = handleTabCreate(
      f.manager,
      { session_id: "agent", url: "chrome://newtab/" },
      {
        tabs: { ...f.api.tabs, create: () => created } as never,
      },
    );
    const own = f.add(101, { pendingUrl: "chrome://newtab/" });
    await vi.advanceTimersByTimeAsync(150);
    complete(own);
    await work;
    await vi.advanceTimersByTimeAsync(0);

    expect(f.task.agentCreatedTabs.has(101)).toBe(true);
    expect(f.task.userAddedTabs?.has(101) ?? false).toBe(false);

    // Popups opened from that agent-created tab keep normal page provenance instead of userAddedTabs.
    f.tabs.get(100)!.active = false;
    f.add(102, { active: true, url: "https://agent-popup.example/" });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.task.userAddedTabs?.has(102) ?? false).toBe(false);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 102,
    });
  });

  it("does not leak cross-window popups opened from a user-added tab into task.userAddedTabs", async () => {
    const f = await fixture();
    f.add(101, { pendingUrl: "chrome://newtab/" });
    f.tabs.get(101)!.pendingUrl = undefined;
    f.tabs.get(101)!.url = "https://bank.example/";

    // Case 1: onCreated arrives before navigationTarget in a separate popup window (50).
    f.add(202, { windowId: 50, url: "https://oauth.example/" });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 202, sourceTabId: 101 });
    expect(f.task.userAddedTabs?.has(202) ?? false).toBe(false);

    // Case 2: navigationTarget arrives before onCreated for another cross-window popup (203).
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 203, sourceTabId: 101 });
    expect(f.task.userAddedTabs?.has(203)).toBe(true);
    f.add(203, { windowId: 50, url: "https://oauth2.example/" });
    expect(f.task.userAddedTabs?.has(203)).toBe(false);

    // Case 3: navigationTarget arrives and tab is removed before onCreated -> forget cleans up.
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 204, sourceTabId: 101 });
    expect(f.task.userAddedTabs?.has(204)).toBe(true);
    f.api.tabs.onRemoved.emit(204, { windowId: 50, isWindowClosing: false });
    expect(f.task.userAddedTabs?.has(204)).toBe(false);
  });
});

describe("Agent Window routing across control transitions", () => {
  it("does not close a window with a known retained user tab if the final tab query fails", async () => {
    const f = await fixture();
    const closeWindow = vi.spyOn(f.agentWindow, "remove");
    const tab = f.add(101, { pendingUrl: "chrome://newtab/" });
    tab.pendingUrl = undefined;
    tab.url = "https://notes.example/edit";
    f.api.tabs.onUpdated.emit(101, { url: tab.url }, tab);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);

    const remove = vi.fn(async (id: number) => {
      f.tabs.delete(id);
      f.api.tabs.onRemoved.emit(id, { windowId: 10, isWindowClosing: false });
    });
    const stopped = await handleSessionStop(
      f.manager,
      { session_id: "agent" },
      {
        tabsQuery: {
          get: f.api.tabs.get,
          query: vi.fn().mockRejectedValue(new Error("query failed")),
        },
        tabManagement: { tabs: { ...f.api.tabs, remove } as never },
      },
    );
    expect(stopped).toEqual({ window_released: true });
    expect(remove).not.toHaveBeenCalledWith(101);
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it("keeps a root web tab added during recording out of local defaults once recording ends", async () => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    f.userControlled.mockReturnValue(true);
    const tab = f.add(101, { active: true, url: "https://notes.example/" });
    await vi.advanceTimersByTimeAsync(200);
    f.userControlled.mockReturnValue(false);
    f.api.tabs.onUpdated.emit(101, { title: "Notes" }, tab);
    await vi.advanceTimersByTimeAsync(200);

    expect(tab.windowId).toBe(10);
    expect(f.manager.findControllingSession(101)).toBeNull();
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("routes a pre-hold external link on resume without needing a further tab update", async () => {
    const f = await fixture();
    // The session's one-time startup scan has already run.
    f.router.sync();
    await vi.advanceTimersByTimeAsync(0);
    const tab = f.add(101, { url: "https://external.example/" });
    await vi.advanceTimersByTimeAsync(50);
    f.userHeld.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(150);
    f.api.tabs.onUpdated.emit(101, { status: "complete" }, tab);
    await vi.advanceTimersByTimeAsync(200);
    expect(tab.windowId).toBe(10);
    expect(f.task.pendingRoutingTabs?.has(101)).toBe(true);

    f.userHeld.mockReturnValue(false);
    f.router.sync();
    await vi.advanceTimersByTimeAsync(200);
    expect(tab.windowId).toBe(1);
    expect(f.task.pendingRoutingTabs?.has(101)).toBe(false);
  });

  it.each([
    false,
    true,
  ])("preserves external routing through replacement in listener order (early onCreated=%s)", async (early) => {
    const f = await fixture();
    f.tabs.get(100)!.active = false;
    const original = f.add(101, { active: true, url: "https://external.example/" });
    expect(f.task.pendingRoutingTabs?.has(101)).toBe(true);
    f.userHeld.mockReturnValue(true);
    const replacement = { ...original, id: 201 };
    f.tabs.delete(101);
    f.tabs.set(201, replacement);
    if (early) f.api.tabs.onCreated.emit(replacement);

    // The router registers its own listener before background.ts registers the manager callback.
    f.api.tabs.onReplaced.emit(201, 101);
    f.manager.replaceTab(201, 101);
    f.router.handleTabReplaced(201, 101);
    expect(f.task.pendingRoutingTabs?.has(201)).toBe(true);
    expect(f.task.userAddedTabs?.has(201) ?? false).toBe(false);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
    f.api.tabs.onUpdated.emit(201, { status: "complete" }, replacement);
    f.userHeld.mockReturnValue(false);
    f.api.tabs.onUpdated.emit(201, { title: "External link" }, replacement);
    await vi.advanceTimersByTimeAsync(300);
    expect(replacement.windowId).toBe(1);
  });

  it("propagates user provenance to a popup opened before an unrelated creation completes", async () => {
    const f = await fixture();
    const finish = beginTabCreation(f.task);
    const parent = f.add(101, { pendingUrl: "chrome://newtab/" });
    parent.pendingUrl = undefined;
    parent.url = "https://notes.example/";
    f.api.tabs.onUpdated.emit(101, { url: parent.url }, parent);
    f.tabs.get(100)!.active = false;
    const child = f.add(102, { active: true, url: "https://notes.example/child" });
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    finish();
    await vi.advanceTimersByTimeAsync(300);

    expect(f.task.userAddedTabs?.has(101)).toBe(true);
    expect(child.windowId).toBe(10);
    expect(f.manager.findControllingSession(102)).toBeNull();
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 100,
    });
  });

  it("does not mark children as user tabs when the pending creation claims their parent", async () => {
    const f = await fixture();
    const finish = beginTabCreation(f.task);
    f.add(101, { pendingUrl: "chrome://newtab/" });
    f.tabs.get(100)!.active = false;
    f.api.webNavigation.onCreatedNavigationTarget.emit({ tabId: 102, sourceTabId: 101 });
    f.add(102, { active: true, url: "https://task.example/popup" });
    expect(f.task.pendingRoutingTabs?.has(102)).toBe(true);
    f.task.agentCreatedTabs.add(101);
    finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(f.task.userAddedTabs?.size ?? 0).toBe(0);
    expect(await resolveTargetTab(f.manager, f.task, undefined, f.api.tabs)).toMatchObject({
      tabId: 102,
    });
  });

  it("uses hold state at attachment even when a creation is pending and tabs.get resolves after resume", async () => {
    const f = await fixture();
    const finish = beginTabCreation(f.task);
    const tab = f.add(101, { windowId: 2, url: "https://notes.example/" });
    f.userHeld.mockReturnValue(true);
    let resolveGet!: (tab: chrome.tabs.Tab) => void;
    f.api.tabs.get.mockImplementationOnce(() => new Promise((resolve) => (resolveGet = resolve)));
    await f.api.tabs.move(101, { windowId: 10 });
    f.userHeld.mockReturnValue(false);
    resolveGet({ ...tab });
    finish();
    await vi.advanceTimersByTimeAsync(300);

    expect(tab.windowId).toBe(10);
    expect(f.task.userAddedTabs?.has(101)).toBe(true);
  });
});

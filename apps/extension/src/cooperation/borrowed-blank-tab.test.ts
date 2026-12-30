import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { CooperationController } from "./controller";
import { FrameCollectionError } from "./frame-error";
import type { CooperationFrames, FrameState } from "./types";

vi.mock("@/tools/observation", () => ({ captureVomObservation: vi.fn(), handleSnapshot: vi.fn() }));
vi.mock("@/tools/interaction", () => ({ resolveActionTarget: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const frame: FrameState = {
  document: "doc-a",
  focusIsDocument: true,
  revision: 0,
  structure: 0,
  human: 0,
  busy: false,
  editing: false,
  lastInput: 0,
  fields: [],
  events: [],
};

/** Owned page 7 plus a borrowed user tab 9 whose collector cannot be installed. */
async function fixture(
  borrowedUrl: string,
  options: {
    pendingUrl?: string;
    failedFrameId?: number;
    failureReason?: "frame_unobservable" | "page_load_failed";
    observableBorrowed?: boolean;
  } = {},
) {
  const sessions = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [7] }),
      remove: async () => {},
      ensureActiveTab: async () => 7,
    },
  });
  const ctx = await sessions.start("shared");
  const tabs: Record<number, chrome.tabs.Tab> = {
    7: { id: 7, windowId: 100, active: false, url: "https://fixture.test" } as chrome.tabs.Tab,
    9: {
      id: 9,
      windowId: 100,
      active: true,
      url: borrowedUrl,
      ...(options.pendingUrl ? { pendingUrl: options.pendingUrl } : {}),
    } as chrome.tabs.Tab,
  };
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => tabs[id],
      query: async () => Object.values(tabs),
    },
  });
  let borrowedObservable = options.observableBorrowed ?? false;
  const readFrames = vi.fn(async (tabId: number): Promise<CooperationFrames> => {
    if (tabId === 9 && !borrowedObservable)
      throw new FrameCollectionError(options.failureReason ?? "frame_unobservable", [
        { frame_id: options.failedFrameId ?? 0, url: borrowedUrl || "about:" },
      ]);
    return { frames: new Map([[0, structuredClone(frame)]]), gaps: [] };
  });
  const send = vi.fn(async () => ({}));
  const cdp: CdpRunner = createStubCdpRunner({
    send: send as CdpRunner["send"],
    runBrowserMutation: async <T>(op: () => Promise<T>) => op(),
  });
  const controller = new CooperationController({
    sessions,
    readFrames: readFrames as never,
    resumeFrames: vi.fn(async () => {}),
    changed: vi.fn(),
    now: () => 10_000,
  });
  const signal = new AbortController().signal;
  await controller.run(
    { id: "start", method: "tool.session_start", params: { session_id: "shared" } },
    cdp,
    signal,
    async () => ({ agent_window_id: 100 }),
  );
  expect(
    await controller.run(
      { id: "borrow", method: "tool.tab_borrow", params: { session_id: "shared", tab_id: 9 } },
      cdp,
      signal,
      async () => {
        ctx.borrowedTabs.set(9, { tabId: 9, originalWindowId: 1, originalIndex: 0 });
        return { tab_id: 9 };
      },
    ),
  ).toEqual({ tab_id: 9 });
  const manage = async (method: string, tabId: number) => {
    const invoke = vi.fn(async () => ({ tab_id: tabId }));
    const result = await controller.run(
      { id: method, method, params: { session_id: "shared", tab_id: tabId } },
      cdp,
      signal,
      invoke,
    );
    return { result, invoked: invoke.mock.calls.length };
  };
  return {
    manage,
    readFrames,
    send,
    tabs,
    controller,
    cdp,
    signal,
    setBorrowedObservable: (next: boolean) => {
      borrowedObservable = next;
    },
  };
}

it.each([
  "about:blank",
  "about:blank#section",
  "about:blank?from=popup#section",
  "about:newtab",
  "chrome://newtab/",
  "chrome://newtab?espv=2",
  "chrome://new-tab-page/",
  "edge://newtab",
  "brave://newtab/",
])("keeps tab management available after borrowing an unobservable %s tab", async (url) => {
  const f = await fixture(url);
  expect(await f.manage("tool.tab_select", 7)).toEqual({ result: { tab_id: 7 }, invoked: 1 });
  expect(await f.manage("tool.tab_create", 11)).toEqual({ result: { tab_id: 11 }, invoked: 1 });
  expect(await f.manage("tool.tab_return", 9)).toEqual({ result: { tab_id: 9 }, invoked: 1 });
  // Pages with a collector are still prepared before every tab operation.
  expect(f.readFrames).toHaveBeenCalledWith(
    7,
    undefined,
    expect.any(String),
    expect.anything(),
    expect.anything(),
  );
});

it.each([
  "about:blank",
  "about:blank#section",
  "chrome://newtab/",
])("allows bootstrap navigation out of an unobservable borrowed %s tab once", async (url) => {
  const f = await fixture(url);
  expect(
    await f.controller.run(
      {
        id: "navigate-expect",
        method: "tool.navigate",
        params: {
          session_id: "shared",
          tab_id: 9,
          expect: [{ target: "#ready", field: "exists", equals: true }],
        },
      },
      f.cdp,
      f.signal,
      async () => ({ tab_id: 9 }),
    ),
  ).toMatchObject({
    code: "invalid_params",
    data: { phase: "precondition", effect_state: "none" },
  });

  const navResult = await f.controller.run(
    { id: "navigate", method: "tool.navigate", params: { session_id: "shared", tab_id: 9 } },
    f.cdp,
    f.signal,
    async (runner) => {
      if (url.startsWith("chrome://")) {
        await runner.runBrowserMutation!(async () => {
          f.tabs[9]!.url = "https://fixture.test/landed";
          f.setBorrowedObservable(true);
        });
      } else {
        await runner.send(9, "Page.navigate", { url: "https://fixture.test/landed" });
        f.tabs[9]!.url = "https://fixture.test/landed";
        f.setBorrowedObservable(true);
      }
      return { tab_id: 9, final_url: "https://fixture.test/landed" };
    },
  );
  expect(navResult).toEqual({ tab_id: 9, final_url: "https://fixture.test/landed" });

  // Once the borrowed tab reaches an observable web page, a context is required.
  expect(
    await f.controller.run(
      {
        id: "navigate-again",
        method: "tool.navigate",
        params: { session_id: "shared", tab_id: 9 },
      },
      f.cdp,
      f.signal,
      async (runner) => runner.send(9, "Page.navigate", { url: "https://fixture.test/next" }),
    ),
  ).toMatchObject({
    code: "permission_denied",
    data: { reason: "cooperation_sync_required", effect_state: "none" },
  });
});

it("still requires synchronization when a borrowed about:blank popup has an active collector", async () => {
  const f = await fixture("about:blank", { observableBorrowed: true });
  expect(
    await f.controller.run(
      { id: "navigate", method: "tool.navigate", params: { session_id: "shared", tab_id: 9 } },
      f.cdp,
      f.signal,
      async (runner) => runner.send(9, "Page.navigate", { url: "https://fixture.test/overwrite" }),
    ),
  ).toMatchObject({
    code: "permission_denied",
    data: { reason: "cooperation_sync_required", effect_state: "none" },
  });
  expect(f.send).not.toHaveBeenCalled();
});

it.each([
  { url: "chrome://settings/", reason: "frame_unobservable" as const },
  { url: "https://unreachable.invalid/", reason: "page_load_failed" as const },
])("allows returning a borrowed tab stuck on $url ($reason) while refusing other tab switches", async ({
  url,
  reason,
}) => {
  const f = await fixture(url, { failureReason: reason });
  expect(await f.manage("tool.tab_select", 7)).toMatchObject({
    invoked: 0,
    result: { code: "permission_denied" },
  });
  expect(await f.manage("tool.tab_return", 9)).toEqual({ result: { tab_id: 9 }, invoked: 1 });
});

it("still refuses tab_return when a page_load_failed borrowed tab has an in-flight pendingUrl", async () => {
  const f = await fixture("https://unreachable.invalid/", {
    failureReason: "page_load_failed",
    pendingUrl: "https://user.test/retry",
  });
  const { result, invoked } = await f.manage("tool.tab_return", 9);
  expect(invoked).toBe(0);
  expect(result).toMatchObject({ code: "permission_denied" });
});

it("still refuses tab management when an about:blank tab is navigating to a real page", async () => {
  const f = await fixture("about:blank", { pendingUrl: "https://user.test/form" });
  const { result, invoked } = await f.manage("tool.tab_return", 9);
  expect(invoked).toBe(0);
  expect(result).toMatchObject({ code: "permission_denied" });
});

it("still refuses tab management when a child frame on an about:blank document is unobservable", async () => {
  const f = await fixture("about:blank", { failedFrameId: 2 });
  const { result, invoked } = await f.manage("tool.tab_return", 9);
  expect(invoked).toBe(0);
  expect(result).toMatchObject({ code: "permission_denied" });
});

it("still refuses tab management when a non-blank tab cannot be observed", async () => {
  const f = await fixture("https://user.test/form");
  const { result, invoked } = await f.manage("tool.tab_return", 9);
  expect(invoked).toBe(0);
  expect(result).toMatchObject({ code: "permission_denied" });
});

it("allows tab_create, tab_select, and tab_close when an agent-created tab is stuck on a settled page_load_failed error page", async () => {
  const sessions = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [7] }),
      remove: async () => {},
      ensureActiveTab: async () => 7,
    },
  });
  await sessions.start("shared");
  const tabs: Record<number, chrome.tabs.Tab> = {
    7: {
      id: 7,
      windowId: 100,
      active: true,
      url: "http://127.0.0.1:58789/dead.html",
    } as chrome.tabs.Tab,
    8: {
      id: 8,
      windowId: 100,
      active: false,
      url: "https://fixture.test/ok",
    } as chrome.tabs.Tab,
  };
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => tabs[id],
      query: async () => Object.values(tabs),
    },
  });
  const readFrames = vi.fn(async (tabId: number): Promise<CooperationFrames> => {
    if (tabId === 7)
      throw new FrameCollectionError("page_load_failed", [
        { frame_id: 0, url: "http://127.0.0.1:58789/dead.html" },
      ]);
    return { frames: new Map([[0, structuredClone(frame)]]), gaps: [] };
  });
  const cdp: CdpRunner = createStubCdpRunner({
    send: vi.fn(async () => ({})) as CdpRunner["send"],
    runBrowserMutation: async <T>(op: () => Promise<T>) => op(),
  });
  const controller = new CooperationController({
    sessions,
    readFrames: readFrames as never,
    resumeFrames: vi.fn(async () => {}),
    changed: vi.fn(),
    now: () => 10_000,
  });
  const signal = new AbortController().signal;
  await controller.run(
    { id: "start", method: "tool.session_start", params: { session_id: "shared" } },
    cdp,
    signal,
    async () => ({ agent_window_id: 100 }),
  );
  // Transition tab 7 out of initial bootstrap into a settled failed load.
  await controller.observeTab(7);

  // While a pending navigation is still in flight on tab 7, tab management stays gated.
  tabs[7]!.pendingUrl = "https://fixture.test/retrying";
  expect(
    await controller.run(
      {
        id: "create-pending",
        method: "tool.tab_create",
        params: { session_id: "shared", url: "https://fixture.test/ok" },
      },
      cdp,
      signal,
      async () => ({ tab_id: 8 }),
    ),
  ).toMatchObject({ code: "permission_denied" });
  delete tabs[7]!.pendingUrl;

  expect(
    await controller.run(
      {
        id: "create",
        method: "tool.tab_create",
        params: { session_id: "shared", url: "https://fixture.test/ok" },
      },
      cdp,
      signal,
      async () => {
        sessions.get("shared")!.agentCreatedTabs.add(8);
        return { tab_id: 8 };
      },
    ),
  ).toEqual({ tab_id: 8 });
  expect(
    await controller.run(
      { id: "select", method: "tool.tab_select", params: { session_id: "shared", tab_id: 8 } },
      cdp,
      signal,
      async () => ({ tab_id: 8 }),
    ),
  ).toEqual({ tab_id: 8 });
  expect(
    await controller.run(
      { id: "close", method: "tool.tab_close", params: { session_id: "shared", tab_id: 7 } },
      cdp,
      signal,
      async (runner) => {
        await runner.runBrowserMutation!(async () => {});
        return { tab_id: 7 };
      },
    ),
  ).toEqual({ tab_id: 7 });
});

it("recovers cleanly when tab_create lands on a pending or never-synced agent tab", async () => {
  const tabs: Record<
    number,
    { id: number; windowId: number; active: boolean; url?: string; pendingUrl?: string }
  > = {
    7: { id: 7, windowId: 100, active: true, url: "https://fixture.test/origin" },
  };
  const framesByTab: Record<number, { frames: CooperationFrames; error?: Error }> = {
    7: { frames: { frames: new Map([[0, structuredClone(frame)]]), gaps: [] } },
  };
  vi.stubGlobal("chrome", {
    tabs: {
      get: vi.fn(async (tabId: number) => {
        const tab = tabs[tabId];
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return tab;
      }),
      query: vi.fn(async () => Object.values(tabs)),
    },
    scripting: { executeScript: vi.fn(async () => []) },
  });
  const sessions = new SessionManager({
    agentWindow: {
      create: vi.fn(async () => ({ windowId: 100, initialTabIds: [7] })),
      remove: vi.fn(async () => {}),
      ensureActiveTab: vi.fn(async () => 7),
    },
  });
  const ctx = await sessions.start("s");
  ctx.agentCreatedTabs.add(7);
  const { handleSnapshot } = await import("@/tools/observation");
  vi.mocked(handleSnapshot).mockResolvedValue({
    tab_id: 7,
    text: "origin",
    ref_count: 0,
    truncated: false,
  });
  const cdp: CdpRunner = createStubCdpRunner({
    send: vi.fn(async () => ({})) as CdpRunner["send"],
    runBrowserMutation: async <T>(op: () => Promise<T>) => op(),
  });
  const controller = new CooperationController({
    sessions,
    readFrames: vi.fn(async (tabId: number) => {
      const entry = framesByTab[tabId];
      if (!entry) throw new Error("No observable document in this tab");
      if (entry.error) throw entry.error;
      return entry.frames;
    }) as never,
    resumeFrames: vi.fn(async () => {}),
    changed: vi.fn(),
    now: () => 10_000,
  });
  const signal = new AbortController().signal;
  await controller.run(
    { id: "start", method: "tool.session_start", params: { session_id: "s" } },
    cdp,
    signal,
    async () => ({ agent_window_id: 100 }),
  );
  // Sync tab 7 under target policy first.
  const synced = (await controller.run(
    {
      id: "sync",
      method: "tool.cooperate",
      params: { session_id: "s", action: "sync", control_policy: "target" },
    },
    cdp,
    signal,
    async () => ({ tab_id: 7, text: "origin", ref_count: 0, truncated: false }),
  )) as { context_id: string };
  expect(synced.context_id).toEqual(expect.any(String));

  // Create tab 8 with a still-pending navigation (no observable document yet).
  expect(
    await controller.run(
      {
        id: "new-8",
        method: "tool.tab_create",
        params: { session_id: "s", url: "https://fixture.test/slow" },
      },
      cdp,
      signal,
      async () => {
        tabs[7]!.active = false;
        tabs[8] = { id: 8, windowId: 100, active: true, pendingUrl: "https://fixture.test/slow" };
        framesByTab[8] = {
          frames: { frames: new Map(), gaps: [] },
          error: new Error("No observable document in this tab"),
        };
        sessions.get("s")!.agentCreatedTabs.add(8);
        return { tab_id: 8, url: "https://fixture.test/slow" };
      },
    ),
  ).toMatchObject({ tab_id: 8 });

  // While tab 8 is unobservable/pending, tab_select back to tab 7 and tab_close(8) both succeed.
  expect(
    await controller.run(
      { id: "sel-7", method: "tool.tab_select", params: { session_id: "s", tab_id: 7 } },
      cdp,
      signal,
      async () => {
        tabs[8]!.active = false;
        tabs[7]!.active = true;
        return { tab_id: 7 };
      },
    ),
  ).toEqual({ tab_id: 7 });

  expect(
    await controller.run(
      { id: "close-8", method: "tool.tab_close", params: { session_id: "s", tab_id: 8 } },
      cdp,
      signal,
      async (runner) => {
        await runner.runBrowserMutation!(async () => {
          delete tabs[8];
        });
        return { tab_id: 8 };
      },
    ),
  ).toEqual({ tab_id: 8 });

  // Create tab 9 whose document commits immediately without a prior sync:
  // immediate navigate and tab_close still work without control_context_invalid.
  expect(
    await controller.run(
      {
        id: "new-9",
        method: "tool.tab_create",
        params: { session_id: "s", url: "https://fixture.test/fast" },
      },
      cdp,
      signal,
      async () => {
        tabs[7]!.active = false;
        tabs[9] = { id: 9, windowId: 100, active: true, url: "https://fixture.test/fast" };
        framesByTab[9] = { frames: { frames: new Map([[0, structuredClone(frame)]]), gaps: [] } };
        sessions.get("s")!.agentCreatedTabs.add(9);
        return { tab_id: 9, url: "https://fixture.test/fast" };
      },
    ),
  ).toMatchObject({ tab_id: 9 });

  expect(
    await controller.run(
      {
        id: "nav-9",
        method: "tool.navigate",
        params: { session_id: "s", tab_id: 9, url: "https://fixture.test/next" },
      },
      cdp,
      signal,
      async (runner) => {
        await runner.send(9, "Page.navigate", { url: "https://fixture.test/next" });
        return { tab_id: 9, url: "https://fixture.test/next", reached: "load" };
      },
    ),
  ).toMatchObject({ tab_id: 9 });

  expect(
    await controller.run(
      { id: "close-9", method: "tool.tab_close", params: { session_id: "s", tab_id: 9 } },
      cdp,
      signal,
      async (runner) => {
        await runner.runBrowserMutation!(async () => {
          delete tabs[9];
          tabs[7]!.active = true;
        });
        return { tab_id: 9 };
      },
    ),
  ).toEqual({ tab_id: 9 });

  // Create tab 10, fire explicit `invalidate(10)` (real async Page.frameNavigated
  // commit after `tab_create` returns) + `observeTab(10)`, switch away to tab 7,
  // then close tab 10: neither `invalidate` nor `manageTabs` may erase recovery.
  expect(
    await controller.run(
      {
        id: "new-10",
        method: "tool.tab_create",
        params: { session_id: "s", url: "https://fixture.test/delayed-commit" },
      },
      cdp,
      signal,
      async () => {
        tabs[7]!.active = false;
        tabs[10] = {
          id: 10,
          windowId: 100,
          active: true,
          url: "about:blank",
          pendingUrl: "https://fixture.test/delayed-commit",
        };
        framesByTab[10] = { frames: { frames: new Map([[0, structuredClone(frame)]]), gaps: [] } };
        sessions.get("s")!.agentCreatedTabs.add(10);
        return { tab_id: 10, url: "https://fixture.test/delayed-commit" };
      },
    ),
  ).toMatchObject({ tab_id: 10 });

  // Simulate async navigation commit: Page.frameNavigated -> invalidate(10) -> new doc observed.
  controller.invalidate(10);
  tabs[10] = { id: 10, windowId: 100, active: true, url: "https://fixture.test/delayed-commit" };
  framesByTab[10] = {
    frames: {
      frames: new Map([[0, { ...structuredClone(frame), document: "doc-committed-10" }]]),
      gaps: [],
    },
  };
  await controller.observeTab(10);

  expect(
    await controller.run(
      { id: "sel-7-after-10", method: "tool.tab_select", params: { session_id: "s", tab_id: 7 } },
      cdp,
      signal,
      async () => {
        tabs[10]!.active = false;
        tabs[7]!.active = true;
        return { tab_id: 7 };
      },
    ),
  ).toEqual({ tab_id: 7 });

  expect(
    await controller.run(
      { id: "close-10", method: "tool.tab_close", params: { session_id: "s", tab_id: 10 } },
      cdp,
      signal,
      async (runner) => {
        await runner.runBrowserMutation!(async () => {
          delete tabs[10];
        });
        return { tab_id: 10 };
      },
    ),
  ).toEqual({ tab_id: 10 });

  // Human intervention on a newly created unobserved tab immediately revokes recovery.
  expect(
    await controller.run(
      {
        id: "new-11",
        method: "tool.tab_create",
        params: { session_id: "s", url: "https://fixture.test/human-touched" },
      },
      cdp,
      signal,
      async () => {
        tabs[7]!.active = false;
        tabs[11] = {
          id: 11,
          windowId: 100,
          active: true,
          url: "https://fixture.test/human-touched",
        };
        framesByTab[11] = {
          frames: {
            frames: new Map([[0, { ...structuredClone(frame), document: "doc-11" }]]),
            gaps: [],
          },
        };
        sessions.get("s")!.agentCreatedTabs.add(11);
        return { tab_id: 11, url: "https://fixture.test/human-touched" };
      },
    ),
  ).toMatchObject({ tab_id: 11 });

  controller.receive(11, 0, {
    ...structuredClone(frame),
    document: "doc-11",
    revision: 1,
    human: 1,
    lastInput: 10_000,
  });
  expect(
    await controller.run(
      { id: "close-11-blocked", method: "tool.tab_close", params: { session_id: "s", tab_id: 11 } },
      cdp,
      signal,
      async () => ({ tab_id: 11 }),
    ),
  ).toMatchObject({ code: "permission_denied" });
});

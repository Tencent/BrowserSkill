import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootEventSource, type TabEventSource } from "@/browser-driver/frame-handles";
import {
  RECORD_CANCEL,
  RECORD_FINISH,
  RECORD_QUERY,
  RECORD_START,
  RECORD_STEP,
  RECORD_STOP,
} from "@/lib/record-bridge";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { EXTENSION_VERSION } from "@/transport/handshake";
import { validateToolResult } from "@/transport/protocol";
import type { RecordStopResult, TraceV3 } from "@/transport/types";
import {
  attachRecordFinishListener,
  attachRecordQueryListener,
  attachRecordStepListener,
  handleRecordStart as rawHandleRecordStart,
  handleRecordStop as rawHandleRecordStop,
  resetBrowserObservationForTests,
} from "../record";
import { handleSessionStop } from "../session";

const AGENT_WINDOW_ID = 100;
const TAB_ID = 4;
const START_URL = "https://example.com/";
const RECORD_START_V3 = {
  session_id: "abcd",
  url: START_URL,
};
const stepSequenceByProducer = new Map<string, number>();

function asTraceV3(trace: TraceV3): TraceV3 {
  if (!("version" in trace)) {
    throw new Error("expected v3 trace");
  }
  return trace;
}

type RuntimeListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => unknown;

function chromeEvent<T extends (...args: never[]) => unknown>() {
  const listeners = new Set<T>();
  return {
    addListener: (listener: T) => {
      listeners.add(listener);
    },
    removeListener: (listener: T) => {
      listeners.delete(listener);
    },
    emit: (...args: Parameters<T>) => {
      for (const listener of [...listeners]) listener(...args);
    },
  };
}

function installChrome() {
  const runtimeOnMessage = chromeEvent<RuntimeListener>();
  const tabsOnActivated = chromeEvent<(activeInfo: chrome.tabs.TabActiveInfo) => unknown>();
  const webNavigationOnCompleted =
    chromeEvent<(details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => unknown>();
  const webNavigationOnCommitted =
    chromeEvent<
      (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => unknown
    >();
  vi.stubGlobal("chrome", {
    runtime: { onMessage: runtimeOnMessage },
    tabs: {
      onActivated: tabsOnActivated,
      onCreated: chromeEvent(),
      onUpdated: chromeEvent(),
    },
    webNavigation: {
      onCompleted: webNavigationOnCompleted,
      onCommitted: webNavigationOnCommitted,
    },
  });
  return { runtimeOnMessage, tabsOnActivated, webNavigationOnCompleted, webNavigationOnCommitted };
}

function fakeManager() {
  return {
    get: (id: string) =>
      id === "abcd"
        ? {
            sessionId: "abcd",
            agentWindowId: AGENT_WINDOW_ID,
            refStore: { resolve: () => null, replace: () => {} },
            borrowedTabs: new Map(),
          }
        : null,
    findByWindowId: (windowId: number) =>
      windowId === AGENT_WINDOW_ID ? { sessionId: "abcd" } : null,
  } as unknown as SessionManager;
}

/** One AX tree per capture; the last one repeats once the script runs out. */
function axTree(rootName: string, controls: string[] = []): unknown {
  return {
    nodes: [
      {
        nodeId: "1",
        backendDOMNodeId: 1,
        role: { type: "role", value: "RootWebArea" },
        name: { type: "computed", value: rootName },
        childIds: controls.map((_, index) => `${index + 2}`),
      },
      ...controls.map((name, index) => ({
        nodeId: `${index + 2}`,
        parentId: "1",
        backendDOMNodeId: index + 2,
        role: { type: "role", value: "button" },
        name: { type: "computed", value: name },
      })),
    ],
  };
}

type FakeCdp = CdpRunner & {
  emitEvent(tabId: number, method: string, params: unknown): void;
  /** Simulate captures racing a document swap. */
  setCaptureFailure(failing: boolean): void;
  /** Keep the page reporting DOM churn for this long, as a slow render would. */
  setBusyFor(ms: number): void;
};

/** Long enough that the recorder treats the page as done reacting. */
const LONG_IDLE_MS = 10_000;

/** AX-only page: DOMSnapshot calls throw so capture falls back to the AX tree. */
function makeFakeCdp(
  trees?: unknown[],
  options?: { failCaptures?: boolean; treesByTab?: Record<number, unknown> },
): FakeCdp {
  type EventListener = (source: TabEventSource, method: string, params: unknown) => void;
  const events: EventListener[] = [];
  const script = [...(trees ?? [])];
  let failing = options?.failCaptures ?? false;
  let busyUntil = 0;
  const handlers: Record<string, (params: unknown, tabId: number) => unknown> = {
    "Page.enable": () => ({}),
    "Network.enable": () => ({}),
    "Page.setLifecycleEventsEnabled": () => ({}),
    "Page.getFrameTree": () => ({
      frameTree: { frame: { id: "frame-1", loaderId: "loader-before" } },
    }),
    "Page.createIsolatedWorld": () => ({ executionContextId: 1 }),
    "Page.navigate": () => {
      for (const listener of [...events]) {
        listener(rootEventSource(TAB_ID), "Page.lifecycleEvent", {
          name: "load",
          frameId: "frame-1",
          loaderId: "loader-after",
        });
      }
      return { frameId: "frame-1", loaderId: "loader-after" };
    },
    "Page.getLayoutMetrics": () => ({
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    }),
    "Runtime.evaluate": (params: unknown) => {
      const expression = String((params as { expression?: string })?.expression ?? "");
      if (expression.includes("tokens.delete")) return { result: { value: true } };
      if (!expression.includes("bsk.record.quiet")) return { result: { value: "complete" } };
      const idleMs = Date.now() >= busyUntil ? LONG_IDLE_MS : 0;
      return { result: { value: { idleMs, readyState: "complete" } } };
    },
    "Accessibility.enable": () => ({}),
    "Accessibility.getFullAXTree": (_params, _tabId) => {
      if (failing) throw new Error("Execution context was destroyed");
      const tabTree = options?.treesByTab?.[_tabId];
      if (tabTree) return tabTree;
      if (script.length === 0) return axTree("Example Domain", ["Submit"]);
      return script.length === 1 ? script[0] : script.shift();
    },
  };

  return createStubCdpRunner({
    send: (async (_tabId: number, method: string, params: unknown) => {
      const handler = handlers[method];
      if (!handler) throw new Error(`unsupported CDP call ${method}`);
      return handler(params, _tabId);
    }) as CdpRunner["send"],
    setCaptureFailure: (next: boolean) => {
      failing = next;
    },
    setBusyFor: (ms: number) => {
      busyUntil = Date.now() + ms;
    },
    trackSessionTab: () => {},
    emitEvent: (tabId: number, method: string, params: unknown) => {
      for (const listener of [...events]) listener(rootEventSource(tabId), method, params);
    },
    onEvent: (_tabId: number, handler: EventListener) => {
      events.push(handler);
      return {
        dispose: () => {
          const index = events.indexOf(handler);
          if (index >= 0) events.splice(index, 1);
        },
      };
    },
  });
}

function makeTabsApi() {
  const tab = {
    id: TAB_ID,
    windowId: AGENT_WINDOW_ID,
    active: true,
    status: "complete",
    url: START_URL,
    title: "Example Domain",
  } as chrome.tabs.Tab;
  return {
    get: async () => tab,
    query: async () => [tab],
    /** Mirror the browser moving the tab, so captures record the live URL. */
    goTo(url: string, title: string) {
      Object.assign(tab, { url, title });
    },
  };
}

function makeMultiTabsApi(tabs: chrome.tabs.Tab[]) {
  const byId = new Map(tabs.flatMap((tab) => (typeof tab.id === "number" ? [[tab.id, tab]] : [])));
  return {
    get: async (tabId: number) => {
      const tab = byId.get(tabId);
      if (!tab) throw new Error(`tab ${tabId} closed`);
      return tab;
    },
    query: async (query: chrome.tabs.QueryInfo) =>
      [...byId.values()].filter(
        (tab) =>
          (query.windowId === undefined || tab.windowId === query.windowId) &&
          (query.active === undefined || tab.active === query.active),
      ),
    activate(tabId: number) {
      for (const tab of byId.values()) tab.active = tab.id === tabId;
    },
    goTo(tabId: number, url: string, title: string) {
      const tab = byId.get(tabId);
      if (!tab) throw new Error(`tab ${tabId} closed`);
      Object.assign(tab, { url, title });
    },
  };
}

async function drainWithTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  while (!settled && vi.getTimerCount() > 0) {
    await vi.advanceTimersToNextTimerAsync();
  }
  return promise;
}

function handleRecordStart(
  ...args: Parameters<typeof rawHandleRecordStart>
): ReturnType<typeof rawHandleRecordStart> {
  return drainWithTimers(rawHandleRecordStart(...args));
}

function handleRecordStop(
  ...args: Parameters<typeof rawHandleRecordStop>
): ReturnType<typeof rawHandleRecordStop> {
  return drainWithTimers(rawHandleRecordStop(...args));
}

/** Outlast a settle on a quiet page plus the per-tab observation cooldown. */
function settleWait(): Promise<void> {
  return vi.advanceTimersByTimeAsync(800).then(() => {});
}

function runtimeOnMessageEmit(
  chromeApi: ReturnType<typeof installChrome>,
  requestId: string,
  step: unknown,
  tabId = TAB_ID,
  active = true,
): ReturnType<typeof vi.fn> {
  const producerId = `test-producer-${tabId}`;
  const producerKey = `${requestId}:${producerId}`;
  const sequence = (stepSequenceByProducer.get(producerKey) ?? 0) + 1;
  stepSequenceByProducer.set(producerKey, sequence);
  const sendResponse = vi.fn();
  chromeApi.runtimeOnMessage.emit(
    { type: RECORD_STEP, requestId, producerId, sequence, step },
    { tab: { id: tabId, active }, frameId: 0 } as chrome.runtime.MessageSender,
    sendResponse,
  );
  return sendResponse;
}

describe("recorded user steps reach the exported trace", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    stepSequenceByProducer.clear();
    resetBrowserObservationForTests();
    vi.unstubAllGlobals();
  });

  it("keeps a click captured after start, even when the step listener has no cdp", async () => {
    const { runtimeOnMessage } = installChrome();
    const manager = fakeManager();
    const cdp = makeFakeCdp();
    const tabsApi = makeTabsApi();

    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });

    const startDeps = { tabsApi, sendToTab, cdp };
    const started = await handleRecordStart(manager, RECORD_START_V3, startDeps);
    expect(started).toEqual({ tab_id: TAB_ID, recording: true });
    expect(requestId).not.toBe("");

    // Background attaches this listener at service-worker startup, where no
    // CDP runner is available — the recording must supply its own.
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessage.emit(
      {
        type: RECORD_STEP,
        requestId,
        producerId: "test-producer-4",
        sequence: 1,
        step: {
          op: "click",
          page_url: START_URL,
          target: { role: "button", name: "Submit", tag: "button" },
          geometry: {
            rect: { x: 0, y: 0, w: 10, h: 10 },
            tag: "button",
          },
        },
      },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      () => {},
    );

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.recorder.bsk).toBe(EXTENSION_VERSION);
    expect(trace.steps).toHaveLength(1);
    expect(trace).not.toHaveProperty("requests");
    const [step] = trace.steps;
    expect(step?.op).toBe("click");
    expect(step?.state).toBeTruthy();
    expect(step?.result.state).toBeTruthy();
    expect(trace.states.length).toBeGreaterThan(0);
  });

  it("exports requests by action time even when CDP and content messages arrive out of order", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const cdp = makeFakeCdp();
    const tabsApi = makeTabsApi();
    let requestId = "";
    const sendToTab = vi.fn(
      async (_tabId: number, message: { type: string; requestId: string }) => {
        if (message.type === RECORD_START) requestId = message.requestId;
        return { ok: true };
      },
    );
    const deps = { tabsApi, sendToTab, cdp };
    const started = await handleRecordStart(
      manager,
      { ...RECORD_START_V3, capture_network: true },
      deps,
    );
    expect(started).toEqual({ tab_id: TAB_ID, recording: true });
    attachRecordStepListener({ tabsApi, sendToTab });

    const epoch = Date.now() - 100;
    const request = (
      id: string,
      offset: number,
      frameId = "frame-1",
      tabId = TAB_ID,
      documentURL = START_URL,
      type = "Fetch",
    ) => {
      cdp.emitEvent(tabId, "Network.requestWillBeSent", {
        requestId: id,
        wallTime: (epoch + offset) / 1_000,
        type,
        frameId,
        documentURL,
        request: { method: "POST", url: new URL(id, START_URL).href },
      });
    };
    const click = (offset: number) =>
      runtimeOnMessageEmit(chromeApi, requestId, {
        op: "click",
        captured_at_ms: epoch + offset,
        page_url: START_URL,
        target: { role: "button", name: "Submit", tag: "button" },
      });

    request("background", 0);
    request("search", 20);
    click(10);
    click(30);
    request("save", 40);
    request("other-frame", 50, "frame-2");
    request("other-tab", 60, "frame-1", TAB_ID + 1);
    cdp.emitEvent(TAB_ID, "Page.navigatedWithinDocument", {
      frameId: "frame-1",
      url: `${START_URL}results`,
    });
    request("spa-fetch", 110, "frame-1", TAB_ID, `${START_URL}results`);
    request("full-navigation", 120, "frame-1", TAB_ID, `${START_URL}results`, "Document");
    request("new-document-fetch", 130, "frame-1", TAB_ID, `${START_URL}results`);
    for (let i = 0; i < 995; i++) request(`background-${i}`, 1_000 + i);
    for (const [id, status] of [
      ["save", 500],
      ["search", 200],
    ] as const) {
      cdp.emitEvent(TAB_ID, "Network.responseReceived", { requestId: id, response: { status } });
    }

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    expect(validateToolResult("tool.record_stop", stopped)).toBeUndefined();
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(trace.requests).toHaveLength(1_000);
    expect(trace.requests_dropped).toBe(2);
    expect(trace.requests?.slice(0, 7)).toEqual([
      { step_id: null, method: "POST", url: `${START_URL}background`, status: null },
      { step_id: 1, method: "POST", url: `${START_URL}search`, status: 200 },
      { step_id: 2, method: "POST", url: `${START_URL}save`, status: 500 },
      { step_id: null, method: "POST", url: `${START_URL}other-frame`, status: null },
      { step_id: 2, method: "POST", url: `${START_URL}spa-fetch`, status: null },
      { step_id: 2, method: "POST", url: `${START_URL}full-navigation`, status: null },
      { step_id: null, method: "POST", url: `${START_URL}new-document-fetch`, status: null },
    ]);
  });

  it("keeps a fill followed by a click in recorded order", async () => {
    const { runtimeOnMessage } = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();

    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });

    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp: makeFakeCdp() });
    attachRecordStepListener({ tabsApi, sendToTab });

    let sequence = 0;
    const emit = (step: unknown) => {
      sequence += 1;
      runtimeOnMessage.emit(
        { type: RECORD_STEP, requestId, producerId: "test-producer-4", sequence, step },
        { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
        () => {},
      );
    };

    const fill = {
      op: "fill",
      page_url: START_URL,
      target: { role: "textbox", name: "Search", tag: "input" },
      value: "hello",
      commit: "enter",
    };
    emit(fill);
    const duplicateAck = vi.fn();
    runtimeOnMessage.emit(
      {
        type: RECORD_STEP,
        requestId,
        producerId: "test-producer-4",
        sequence: 1,
        step: fill,
      },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      duplicateAck,
    );
    expect(duplicateAck).toHaveBeenCalledWith({ ok: true, sequence: 1 });
    emit({
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "Submit", tag: "button" },
    });

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["fill", "click"]);
    expect(trace.steps.map((step) => step.id)).toEqual([1, 2]);
    for (const step of trace.steps) {
      expect(step.state).toBeTruthy();
      expect(step.result.state).toBeTruthy();
    }
  });

  it("keeps a browser-observed navigation as a step", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async () => ({ ok: true }));

    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp: makeFakeCdp() });

    const destination = "https://example.com/next";
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: destination,
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    // Let findRecordingForTab's tab lookup and the settle capture resolve.
    await vi.advanceTimersByTimeAsync(0);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps).toHaveLength(1);
    const [step] = trace.steps;
    expect(step?.op).toBe("navigate");
    expect(step?.state).toBeTruthy();
    expect(step?.result.state).toBeTruthy();
  });

  it("records a reload of the page the recording is on", async () => {
    // Issue #139: a reload commits to the URL the tab is already on, so it used to
    // be dropped as the duplicate half of a navigation and the trace had no step
    // for it, even though replaying the flow may depend on the refresh.
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async () => ({ ok: true }));

    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp: makeFakeCdp() });

    const details = { tabId: TAB_ID, frameId: 0, url: START_URL };
    chromeApi.webNavigationOnCommitted.emit({
      ...details,
      transitionType: "reload",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    chromeApi.webNavigationOnCompleted.emit(
      details as unknown as chrome.webNavigation.WebNavigationFramedCallbackDetails,
    );
    // Let findRecordingForTab's tab lookup and the settle capture resolve.
    await vi.advanceTimersByTimeAsync(0);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps).toHaveLength(1);
    const [step] = trace.steps;
    expect(step).toMatchObject({ op: "navigate", to: START_URL, cause: "reload" });
    expect(step?.state).toBeTruthy();
    expect(step?.result.state).toBeTruthy();
  });

  it("reports an address-bar navigation from the page it started on, not the redirect hop", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([
        axTree("Example Domain", ["Learn more"]),
        axTree("腾讯 iWiki"),
        axTree("工作台 - 腾讯iWiki", ["文档C+D"]),
      ]),
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    const commit = (url: string, transitionType: string, transitionQualifiers: string[] = []) => {
      chromeApi.webNavigationOnCommitted.emit({
        tabId: TAB_ID,
        frameId: 0,
        url,
        transitionType,
        transitionQualifiers,
      } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    };

    // Typed https://iwiki.woa.com/ in the address bar; the site bounces to
    // /dashboard, so the bare host is a hop the flow never acts on.
    tabsApi.goTo("https://iwiki.woa.com/", "腾讯 iWiki");
    commit("https://iwiki.woa.com/", "typed");
    await settleWait();

    tabsApi.goTo("https://iwiki.woa.com/dashboard", "工作台 - 腾讯iWiki");
    commit("https://iwiki.woa.com/dashboard", "link", ["server_redirect"]);
    await settleWait();

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: "https://iwiki.woa.com/dashboard",
      target: { role: "button", name: "文档C+D", tag: "button" },
    });

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.states.map((state) => state.url)).toEqual([
      START_URL,
      "https://iwiki.woa.com/dashboard",
    ]);
    expect(trace.states.map((state) => state.id)).toEqual(["s1", "s2"]);
    expect(trace.steps[0]).toMatchObject({
      op: "navigate",
      id: 1,
      state: "s1",
      result: { state: "s2" },
      to: "https://iwiki.woa.com/dashboard",
      cause: "user_typed",
    });
    expect(trace.steps[1]).toMatchObject({ op: "click", id: 2, state: "s2" });
    // The dashboard page lists the click performed on it, numbered as shipped.
    expect(trace.states[1]?.body).toContain("steps_here: [2]");
  }, 15_000);

  it("coalesces OAuth redirect hops into one navigate so the next click binds to the landing page", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const loginUrl = "https://passport.example/login";
    const callbackUrl = "https://passport.example/callback";
    const dashboardUrl = "https://app.example/dashboard";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([
        axTree("Example Domain"),
        axTree("OA登录", ["发起验证"]),
        axTree("工作台", ["新建"]),
        axTree("工作台", ["新建", "文档"]),
      ]),
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    const commit = (url: string, transitionType: string, transitionQualifiers: string[] = []) => {
      chromeApi.webNavigationOnCommitted.emit({
        tabId: TAB_ID,
        frameId: 0,
        url,
        transitionType,
        transitionQualifiers,
      } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    };

    tabsApi.goTo(loginUrl, "OA登录");
    commit(loginUrl, "link");
    await settleWait();

    // Phone / IdP confirmation comes back as a redirect chain — intermediate
    // hops must not leave lastSettled stuck on the login page.
    tabsApi.goTo(callbackUrl, "OA登录");
    commit(callbackUrl, "link", ["server_redirect"]);
    tabsApi.goTo(dashboardUrl, "工作台");
    commit(dashboardUrl, "link", ["client_redirect"]);
    await settleWait();

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: dashboardUrl,
      target: { role: "button", name: "新建", tag: "button" },
    });
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    // Login → dashboard may collapse into one navigate in the reducer; what
    // matters is the click is bound to the dashboard observation, not login.
    const click = trace.steps.find((step) => step.op === "click");
    expect(click).toMatchObject({
      op: "click",
      target: { role: "button", name: "新建" },
    });
    const clickState = trace.states.find((state) => state.id === click?.state);
    expect(clickState?.url).toBe(dashboardUrl);
    expect(trace.steps.some((step) => step.op === "navigate" && step.to === dashboardUrl)).toBe(
      true,
    );
  }, 15_000);

  it("keeps the final action when recording stops before it has settled", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([axTree("编辑", ["发布"]), axTree("已发布")]),
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    // Click 发布, the page navigates to the published doc, and the user hits
    // finish immediately — no time for the post-action capture to land.
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "发布", tag: "button" },
      expects_navigation: true,
    });
    tabsApi.goTo("https://example.com/published", "已发布");
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: "https://example.com/published",
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["click"]);
    expect(trace.steps[0]).toMatchObject({ target: { name: "发布" } });
  }, 15_000);

  it("keeps an action whose post-action capture keeps failing", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    // Only the initial observation succeeds; every later capture throws.
    const cdp = makeFakeCdp([axTree("编辑", ["发布"])]);
    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp,
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "发布", tag: "button" },
      expects_navigation: true,
    });
    cdp.setCaptureFailure(true);
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    // No post-action observation exists anywhere, but the action still happened.
    expect(trace.steps.map((step) => step.op)).toEqual(["click"]);
    expect(trace.steps[0]?.state).toBe("s1");
    expect(trace.steps[0]?.result.state).toBe("s1");
  }, 15_000);

  it("retries a post-action capture that lost its execution context", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([axTree("编辑", ["发布"]), axTree("已发布", ["编辑"])]);
    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp,
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "发布", tag: "button" },
      expects_navigation: true,
    });
    // The document swaps while the settle capture runs, then the published
    // page becomes available.
    cdp.setCaptureFailure(true);
    tabsApi.goTo("https://example.com/published", "已发布");
    setTimeout(() => cdp.setCaptureFailure(false), 450);
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["click"]);
    expect(trace.steps[0]?.result.state).toBe("s2");
    expect(trace.states[1]?.url).toBe("https://example.com/published");
  }, 15_000);

  it("settles a still-unsettled action against the page as it stands at stop", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([axTree("编辑", ["发布"]), axTree("已发布", ["编辑"])]);
    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp,
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "发布", tag: "button" },
      expects_navigation: true,
    });
    // Every settle attempt fails; only the page as it stands at stop is
    // readable.
    cdp.setCaptureFailure(true);
    await settleWait();
    tabsApi.goTo("https://example.com/published", "已发布");
    cdp.setCaptureFailure(false);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["click"]);
    expect(trace.steps[0]?.state).toBe("s1");
    expect(trace.steps[0]?.result.state).toBe("s2");
    expect(trace.states[1]?.url).toBe("https://example.com/published");
  }, 15_000);

  it("keeps the observation of an action that navigates while it settles", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([
      axTree("列表", ["deepsearch"]),
      axTree("分组", ["添加配置"]),
      axTree("分组 已展开", ["添加配置", "确认"]),
      axTree("停止时的页面", ["无关"]),
    ]);
    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp,
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "treeitem", name: "deepsearch", tag: "div" },
      expects_navigation: true,
    });
    // The SPA swaps the URL while the settle for that click is still waiting.
    await vi.advanceTimersByTimeAsync(50);
    tabsApi.goTo("https://example.com/list?group=deepsearch", "分组");
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: "https://example.com/list?group=deepsearch",
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    await settleWait();

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: "https://example.com/list?group=deepsearch",
      target: { role: "button", name: "添加配置", tag: "button" },
    });
    await settleWait();

    // Whatever the page looks like when the user stops must not become the
    // landing state of an earlier step.
    tabsApi.goTo("https://example.com/elsewhere", "停止时的页面");
    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["click", "click"]);
    const [first, second] = trace.steps;
    expect(first?.result.state).toBe(second?.state);
    const landing = trace.states.find((state) => state.id === first?.result.state);
    expect(landing?.url).toBe("https://example.com/list?group=deepsearch");
  }, 15_000);

  it("lands a mid-flow step on where the flow continued, not on the page at stop", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([
      axTree("列表", ["deepsearch"]),
      axTree("分组", ["添加配置"]),
      axTree("分组 已展开", ["确认"]),
      axTree("停止时的页面", ["无关"]),
    ]);
    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp,
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    // First click: its own settle never produces an observation.
    cdp.setCaptureFailure(true);
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "treeitem", name: "deepsearch", tag: "div" },
    });
    await settleWait();

    // The flow visibly continues on the group page, which is therefore where
    // the first click landed.
    cdp.setCaptureFailure(false);
    tabsApi.goTo("https://example.com/list?group=deepsearch", "分组");
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: "https://example.com/list?group=deepsearch",
      target: { role: "button", name: "添加配置", tag: "button" },
    });
    await settleWait();

    tabsApi.goTo("https://example.com/elsewhere", "停止时的页面");
    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["click", "click"]);
    const [first, second] = trace.steps;
    // The next step started somewhere, and that is where this one landed.
    expect(first?.result.state).toBe(second?.state);
    const landing = trace.states.find((state) => state.id === first?.result.state);
    expect(landing?.url).not.toBe("https://example.com/elsewhere");
  }, 15_000);

  it("waits for a slow page to stop changing before recording where a click landed", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([axTree("列表", ["打开"]), axTree("详情", ["返回"])]);
    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp });
    attachRecordStepListener({ tabsApi, sendToTab });

    // The click starts a render that runs well past any fixed settle delay.
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "打开", tag: "button" },
    });
    cdp.setBusyFor(900);
    setTimeout(() => tabsApi.goTo("https://example.com/detail", "详情"), 800);
    await vi.advanceTimersByTimeAsync(2_000);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    const [step] = trace.steps;
    const landing = trace.states.find((state) => state.id === step?.result.state);
    expect(landing?.url).toBe("https://example.com/detail");
  }, 15_000);

  it("lets the next action end a settle that is still waiting on the page", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    const cdp = makeFakeCdp([
      axTree("编辑器 弹窗", ["输入标题", "确定"]),
      axTree("编辑器", ["发布"]),
    ]);
    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp });
    attachRecordStepListener({ tabsApi, sendToTab });

    // Typing keeps the page busy, so the fill has not settled when the user
    // confirms the dialog — the confirmation closes it and changes the page.
    cdp.setBusyFor(600);
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "fill",
      page_url: START_URL,
      target: { role: "textbox", name: "输入标题", tag: "input" },
      value: "标题",
      commit: "blur",
    });
    await vi.advanceTimersByTimeAsync(100);
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "确定", tag: "button" },
    });
    await vi.advanceTimersByTimeAsync(1_500);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps.map((step) => step.op)).toEqual(["fill", "click"]);
    const [fill, click] = trace.steps;
    // The fill cannot land on a page that only exists because of the click.
    expect(fill?.result.state).toBe(click?.state);
    expect(click?.result.state).not.toBe(click?.state);
  }, 15_000);

  it("ignores a capture that yields no step instead of rewriting the previous one", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    let requestId = "";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([
        axTree("Example Domain", ["Submit"]),
        axTree("Loading"),
        axTree("Done", ["Next"]),
      ]),
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "Submit", tag: "button" },
      expects_navigation: true,
    });
    // Let the click settle on the page it led to, so the current observation
    // is no longer the page the click happened on.
    tabsApi.goTo("https://example.com/next", "Done");
    await settleWait();

    // A click on an element the capture cannot name produces no step at all.
    runtimeOnMessageEmit(chromeApi, requestId, { op: "click", page_url: START_URL });

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps).toHaveLength(1);
    expect(trace.steps[0]).toMatchObject({
      op: "click",
      state: "s1",
      result: { state: "s2" },
      target: { name: "Submit" },
    });
    expect(trace.states.map((state) => state.url)).toEqual([START_URL, "https://example.com/next"]);
  }, 15_000);

  it("flushes content capture before draining the final recorded action", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      if (typed.type === RECORD_STOP) {
        runtimeOnMessageEmit(chromeApi, requestId, {
          op: "fill",
          page_url: START_URL,
          target: { role: "textbox", name: "Draft", tag: "input" },
          value: "saved at stop",
          commit: "blur",
        });
      }
      return { ok: true };
    });

    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp: makeFakeCdp() });
    attachRecordStepListener({ tabsApi, sendToTab });

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps).toEqual([expect.objectContaining({ op: "fill", value: "saved at stop" })]);
  });

  it("drains a redirect landing when stop begins during coalescing", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const sendToTab = vi.fn(async () => ({ ok: true }));
    const intermediateUrl = "https://idp.example/callback";
    const finalUrl = "https://app.example/home";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([axTree("Start"), axTree("Home")]),
    });

    tabsApi.goTo(finalUrl, "Home");
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: intermediateUrl,
      transitionType: "link",
      transitionQualifiers: ["server_redirect"],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    await Promise.resolve();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;

    expect(trace.steps).toEqual([expect.objectContaining({ op: "navigate", to: finalUrl })]);
  }, 15_000);

  it("registers a settled action capture under the live final URL", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const intermediateUrl = "https://example.com/loading";
    const finalUrl = "https://example.com/result";

    await handleRecordStart(manager, RECORD_START_V3, {
      tabsApi,
      sendToTab,
      cdp: makeFakeCdp([axTree("Search", ["Go"]), axTree("Result", ["Open"])]),
    });
    attachRecordStepListener({ tabsApi, sendToTab });

    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "Go", tag: "button" },
      expects_navigation: true,
    });
    tabsApi.goTo(intermediateUrl, "Loading");
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: intermediateUrl,
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    tabsApi.goTo(finalUrl, "Result");

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    const trace = (stopped as RecordStopResult).trace as TraceV3;
    const resultState = trace.states.find((state) => state.id === trace.steps[0]?.result.state);

    expect(resultState?.url).toBe(finalUrl);
  }, 15_000);

  it("lets a concurrent CLI stop await the browser finish winner", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let requestId = "";
    let releaseStop!: () => void;
    const stopReleased = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let announceStop!: () => void;
    const stopStarted = new Promise<void>((resolve) => {
      announceStop = resolve;
    });
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      if (typed.type === RECORD_STOP) {
        announceStop();
        await stopReleased;
      }
      return { ok: true };
    });

    await handleRecordStart(manager, RECORD_START_V3, { tabsApi, sendToTab, cdp: makeFakeCdp() });
    attachRecordFinishListener({ tabsApi, sendToTab });
    chromeApi.runtimeOnMessage.emit(
      { type: RECORD_FINISH, requestId },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      () => {},
    );
    await drainWithTimers(stopStarted);

    const cliStop = rawHandleRecordStop(manager, { session_id: "abcd" }, { tabsApi, sendToTab });
    releaseStop();
    const stopped = await drainWithTimers(cliStop);

    expect(asTraceV3((stopped as RecordStopResult).trace).stopped_by).toBe("user_finish");
  });

  it("returns a shared finish failure to a concurrent CLI stop", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let requestId = "";
    let releaseStop!: () => void;
    const stopReleased = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let announceStop!: () => void;
    const stopStarted = new Promise<void>((resolve) => {
      announceStop = resolve;
    });
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const frameCoordinator = {
      begin: vi.fn(),
      armTab: vi.fn(async () => true),
      sourceFor: vi.fn(() => null),
      stop: vi.fn(async () => {
        announceStop();
        await stopReleased;
        return false;
      }),
      cleanup: vi.fn(async () => {}),
      cancel: vi.fn(),
    };
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp(), frameCoordinator };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    attachRecordFinishListener(deps);
    chromeApi.runtimeOnMessage.emit(
      { type: RECORD_FINISH, requestId },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      () => {},
    );
    await drainWithTimers(stopStarted);

    const cliStop = rawHandleRecordStop(manager, { session_id: "abcd" }, deps);
    releaseStop();
    const result = await drainWithTimers(cliStop);

    expect(result).toMatchObject({ code: "protocol_error" });
  });

  it("starts trace v3 observation capture without explicit trace_version fields", async () => {
    const { runtimeOnMessage } = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, msg: unknown) => {
      const typed = msg as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp() };

    await handleRecordStart(manager, { session_id: "abcd", url: START_URL }, deps);
    attachRecordStepListener(deps);
    runtimeOnMessage.emit(
      {
        type: RECORD_STEP,
        requestId,
        producerId: "test-producer-4",
        sequence: 1,
        step: {
          op: "hover",
          page_url: START_URL,
          target: { role: "button", name: "Submit", tag: "button" },
        },
      },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      () => {},
    );
    runtimeOnMessage.emit(
      {
        type: RECORD_STEP,
        requestId,
        producerId: "test-producer-4",
        sequence: 2,
        step: {
          op: "click",
          page_url: START_URL,
          target: { role: "button", name: "Submit", tag: "button" },
        },
      },
      { tab: { id: TAB_ID } } as chrome.runtime.MessageSender,
      () => {},
    );

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(trace.version).toBe(3);
    expect(trace.states.length).toBeGreaterThan(0);
    expect(trace.steps.map((step) => step.op)).toEqual(["hover", "click"]);
  });

  it("rejects a start URL without a scheme", async () => {
    const sendToTab = vi.fn();
    const result = await handleRecordStart(
      fakeManager(),
      { session_id: "abcd", url: "example.com" },
      { tabsApi: makeTabsApi(), sendToTab, cdp: makeFakeCdp() },
    );
    expect(result).toMatchObject({ code: "invalid_params", message: /absolute/ });
    expect(sendToTab).not.toHaveBeenCalled();
  });

  it("does not record an unclaimed user tab inside a remote Agent Window", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const context = { ...manager.get("abcd")!, remote: true, agentCreatedTabs: new Set([TAB_ID]) };
    manager.get = (id) => (id === "abcd" ? context : null);
    const privateUrl = "https://private.example/secret";
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: privateUrl,
      } as chrome.tabs.Tab,
    ]);
    const cdp = makeFakeCdp(undefined, {
      treesByTab: { [TAB_ID]: axTree("Allowed"), 5: axTree("Private secret") },
    });
    const send = vi.spyOn(cdp, "send");
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, message: unknown) => {
      const typed = message as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp };
    const started = await handleRecordStart(manager, RECORD_START_V3, deps);
    expect(started).toMatchObject({ recording: true });
    attachRecordStepListener(deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    runtimeOnMessageEmit(
      chromeApi,
      requestId,
      {
        op: "click",
        page_url: privateUrl,
        target: { role: "button", name: "Secret", tag: "button" },
      },
      5,
    );
    chromeApi.webNavigationOnCompleted.emit({
      tabId: 5,
      frameId: 0,
      url: privateUrl,
    } as chrome.webNavigation.WebNavigationFramedCallbackDetails);
    await settleWait();
    tabsApi.activate(TAB_ID);
    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(JSON.stringify(trace)).not.toContain(privateUrl);
    expect(JSON.stringify(trace)).not.toContain("Private secret");
    expect(sendToTab.mock.calls.some(([tabId]) => tabId === 5)).toBe(false);
    expect(send.mock.calls.some(([tabId]) => tabId === 5)).toBe(false);
  });

  it("records tab transitions and binds actions to each tab's observation", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const secondUrl = "https://example.com/second";
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
        title: "First tab",
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: secondUrl,
        title: "Second tab",
      } as chrome.tabs.Tab,
    ]);
    const cdp = makeFakeCdp(undefined, {
      treesByTab: {
        [TAB_ID]: axTree("First tab", ["First action"]),
        5: axTree("Second tab", ["Second action"]),
      },
    });
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, message: unknown) => {
      const typed = message as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    attachRecordStepListener(deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await settleWait();
    runtimeOnMessageEmit(
      chromeApi,
      requestId,
      {
        op: "click",
        page_url: secondUrl,
        target: { role: "button", name: "Second action", tag: "button" },
      },
      5,
    );
    await settleWait();

    tabsApi.activate(TAB_ID);
    chromeApi.tabsOnActivated.emit({ tabId: TAB_ID, windowId: AGENT_WINDOW_ID });
    await settleWait();
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "First action", tag: "button" },
    });
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    const stateUrl = (stateId: string) => trace.states.find((state) => state.id === stateId)?.url;
    const switches = trace.steps.filter((step) => step.op === "switch_tab");
    const clicks = trace.steps.filter((step) => step.op === "click");

    expect(switches).toHaveLength(2);
    expect(clicks).toHaveLength(2);
    expect(stateUrl(switches[0]!.state)).toBe(START_URL);
    expect(stateUrl(switches[0]!.result.state)).toBe(secondUrl);
    expect(stateUrl(clicks[0]!.state)).toBe(secondUrl);
    expect(stateUrl(switches[1]!.result.state)).toBe(START_URL);
    expect(stateUrl(clicks[1]!.state)).toBe(START_URL);
  });

  it("emits switch_tab steps unconditionally in trace v3", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: "https://example.com/second",
      } as chrome.tabs.Tab,
    ]);
    const deps = { tabsApi, sendToTab: vi.fn(async () => ({ ok: true })), cdp: makeFakeCdp() };

    await handleRecordStart(manager, { session_id: "abcd", url: START_URL }, deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(trace.steps.some((step) => step.op === "switch_tab")).toBe(true);
  });

  it("keeps the latest rapid tab activation when an earlier rearm acknowledges late", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeMultiTabsApi(
      [TAB_ID, 5, 6].map(
        (id) =>
          ({
            id,
            windowId: AGENT_WINDOW_ID,
            active: id === TAB_ID,
            status: "complete",
            url: id === TAB_ID ? START_URL : `https://example.com/tab-${id}`,
          }) as chrome.tabs.Tab,
      ),
    );
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let announceSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      announceSecond = resolve;
    });
    const sendToTab = vi.fn(async (tabId: number, message: unknown) => {
      if ((message as { type?: string }).type === RECORD_START && tabId === 5) {
        announceSecond();
        await secondGate;
      }
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp() };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await drainWithTimers(secondStarted);
    tabsApi.activate(6);
    chromeApi.tabsOnActivated.emit({ tabId: 6, windowId: AGENT_WINDOW_ID });
    await settleWait();
    releaseSecond();
    await vi.advanceTimersByTimeAsync(50);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    const switches = trace.steps.filter((step) => step.op === "switch_tab");
    const stateUrl = (stateId: string) => trace.states.find((state) => state.id === stateId)?.url;
    expect(switches).toHaveLength(1);
    expect(stateUrl(switches[0]!.result.state)).toBe("https://example.com/tab-6");
  });

  it("stops a recording whose current tab is a blob: document without content scripts", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const blobUrl = "blob:https://example.com/5f0c1d2e-preview";
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: blobUrl,
      } as chrome.tabs.Tab,
    ]);
    let requestId = "";
    const sendToTab = vi.fn(async (tabId: number, message: unknown) => {
      const typed = message as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      if (tabId === 5) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      return { ok: true };
    });
    const frameCoordinator = {
      begin: vi.fn(),
      armTab: vi.fn(async (_requestId: string, tabId: number) => tabId === TAB_ID),
      sourceFor: vi.fn(
        (_requestId: string, producerId: string, sender: chrome.runtime.MessageSender) => ({
          tabId: sender.tab?.id ?? TAB_ID,
          documentId: `document-${sender.tab?.id ?? TAB_ID}`,
          browserFrameId: 0,
          producerId,
        }),
      ),
      stop: vi.fn(async () => true),
      cleanup: vi.fn(async () => {}),
      cancel: vi.fn(),
    };
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp(), frameCoordinator };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    attachRecordStepListener(deps);
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "Open PDF blob", tag: "button" },
    });
    await settleWait();

    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    chromeApi.webNavigationOnCommitted.emit({
      tabId: 5,
      frameId: 0,
      url: blobUrl,
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);

    expect(stopped).not.toHaveProperty("code");
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(trace.steps.map((step) => step.op)).toEqual(["click", "switch_tab"]);
    expect(sendToTab).toHaveBeenCalledWith(5, expect.objectContaining({ type: RECORD_STOP }));
  }, 15_000);

  it("reports why a recording could not be flushed", async () => {
    installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const frameCoordinator = {
      begin: vi.fn(),
      armTab: vi.fn(async () => true),
      sourceFor: vi.fn(() => null),
      stop: vi.fn(async () => false),
      cleanup: vi.fn(async () => {}),
      cancel: vi.fn(),
    };
    const deps = {
      tabsApi,
      sendToTab: vi.fn(async () => ({ ok: true })),
      cdp: makeFakeCdp(),
      frameCoordinator,
    };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);

    expect(stopped).toMatchObject({ code: "protocol_error" });
    expect((stopped as { message: string }).message).toContain(
      "recording documents did not confirm their final steps",
    );
  });

  it("does not retry an in-flight tab rearm after recording stops", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: "https://example.com/second",
      } as chrome.tabs.Tab,
    ]);
    let failRearm!: () => void;
    const rearmGate = new Promise<never>((_resolve, reject) => {
      failRearm = () => reject(new Error("rearm failed after stop"));
    });
    let announceRearm!: () => void;
    const rearmStarted = new Promise<void>((resolve) => {
      announceRearm = resolve;
    });
    const sendToTab = vi.fn(async (tabId: number, message: unknown) => {
      if ((message as { type?: string }).type === RECORD_START && tabId === 5) {
        announceRearm();
        await rearmGate;
      }
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp() };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await drainWithTimers(rearmStarted);

    const stoppedPromise = rawHandleRecordStop(manager, { session_id: "abcd" }, deps);
    await vi.waitFor(() => {
      expect(sendToTab).toHaveBeenCalledWith(5, expect.objectContaining({ type: RECORD_STOP }));
    });
    failRearm();
    const stopped = await drainWithTimers(stoppedPromise);
    await vi.advanceTimersByTimeAsync(600);

    const startsForSecondTab = sendToTab.mock.calls.filter(
      ([tabId, message]) => tabId === 5 && (message as { type?: string }).type === RECORD_START,
    );
    expect(startsForSecondTab).toHaveLength(1);
    expect(asTraceV3((stopped as RecordStopResult).trace).steps).toHaveLength(0);
  });

  it("keeps pending action settles scoped to their tab during an immediate switch", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const secondUrl = "https://example.com/second";
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: secondUrl,
      } as chrome.tabs.Tab,
    ]);
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, message: unknown) => {
      const typed = message as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp() };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    attachRecordStepListener(deps);
    runtimeOnMessageEmit(chromeApi, requestId, {
      op: "click",
      page_url: START_URL,
      target: { role: "button", name: "First action", tag: "button" },
    });
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    runtimeOnMessageEmit(
      chromeApi,
      requestId,
      {
        op: "click",
        page_url: secondUrl,
        target: { role: "button", name: "Second action", tag: "button" },
      },
      5,
    );
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    const stateUrl = (stateId: string) => trace.states.find((state) => state.id === stateId)?.url;

    expect(trace.steps.map((step) => step.op)).toEqual(["click", "switch_tab", "click"]);
    expect(stateUrl(trace.steps[0]!.result.state)).toBe(START_URL);
    expect(stateUrl(trace.steps[1]!.result.state)).toBe(secondUrl);
    expect(stateUrl(trace.steps[2]!.state)).toBe(secondUrl);
  });

  it("tracks the same navigation URL independently for each tab", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: "https://example.com/second",
      } as chrome.tabs.Tab,
    ]);
    const deps = { tabsApi, sendToTab: vi.fn(async () => ({ ok: true })), cdp: makeFakeCdp() };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await settleWait();
    tabsApi.goTo(5, START_URL, "Same URL in second tab");
    chromeApi.webNavigationOnCommitted.emit({
      tabId: 5,
      frameId: 0,
      url: START_URL,
      transitionType: "typed",
      transitionQualifiers: ["from_address_bar"],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    await settleWait();

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(
      trace.steps.filter((step) => step.op === "navigate" && step.to === START_URL),
    ).toHaveLength(1);
  });

  it("drops late input and frame navigation from an inactive tab", async () => {
    const chromeApi = installChrome();
    const manager = fakeManager();
    const secondUrl = "https://example.com/second";
    const tabsApi = makeMultiTabsApi([
      {
        id: TAB_ID,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
      {
        id: 5,
        windowId: AGENT_WINDOW_ID,
        active: false,
        status: "complete",
        url: secondUrl,
      } as chrome.tabs.Tab,
    ]);
    let requestId = "";
    const sendToTab = vi.fn(async (_tabId: number, message: unknown) => {
      const typed = message as { type?: string; requestId?: string };
      if (typed.type === RECORD_START && typed.requestId) requestId = typed.requestId;
      return { ok: true };
    });
    const deps = { tabsApi, sendToTab, cdp: makeFakeCdp() };

    await handleRecordStart(manager, RECORD_START_V3, deps);
    attachRecordStepListener(deps);
    tabsApi.activate(5);
    chromeApi.tabsOnActivated.emit({ tabId: 5, windowId: AGENT_WINDOW_ID });
    await settleWait();
    const lateAck = runtimeOnMessageEmit(
      chromeApi,
      requestId,
      {
        op: "fill",
        page_url: START_URL,
        target: { role: "textbox", name: "Draft", tag: "input" },
        value: "late",
      },
      TAB_ID,
      false,
    );
    expect(lateAck).toHaveBeenCalledWith({ ok: true, sequence: 1 });
    chromeApi.webNavigationOnCommitted.emit({
      tabId: TAB_ID,
      frameId: 0,
      url: "https://example.com/late",
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    chromeApi.webNavigationOnCommitted.emit({
      tabId: 5,
      frameId: 7,
      url: "https://frame.example/late",
      transitionType: "link",
      transitionQualifiers: [],
    } as unknown as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    await vi.advanceTimersByTimeAsync(50);

    const stopped = await handleRecordStop(manager, { session_id: "abcd" }, deps);
    const trace = asTraceV3((stopped as RecordStopResult).trace);
    expect(trace.steps.map((step) => step.op)).toEqual(["switch_tab"]);
  });

  it("cancels active recording and resets automation-bypass refcounts on borrowed tabs during handleSessionStop using injected deps", async () => {
    installChrome();
    const realManager = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: AGENT_WINDOW_ID, initialTabIds: [] }),
        remove: async () => {},
        ensureActiveTab: async () => 99,
      },
    });
    const ctx = await realManager.start("borrowed-rec");
    ctx.borrowedTabs.set(99, { tabId: 99, originalWindowId: 200, originalIndex: 0 });

    const tabsApi = makeMultiTabsApi([
      {
        id: 99,
        windowId: AGENT_WINDOW_ID,
        active: true,
        status: "complete",
        url: START_URL,
      } as chrome.tabs.Tab,
    ]);
    const sentMessages: Array<{ tabId: number; message: unknown }> = [];
    const sendToTab = vi.fn(async (tabId: number, message: unknown) => {
      sentMessages.push({ tabId, message });
      return { ok: true };
    });
    const bypassOverlay = vi.fn(async () => {});
    const cdp = makeFakeCdp();

    await handleRecordStart(
      realManager,
      { session_id: "borrowed-rec", tab_id: 99 },
      { tabsApi, sendToTab, bypassOverlay, cdp },
    );
    expect(bypassOverlay).toHaveBeenCalledWith(99, true);

    sentMessages.length = 0;
    bypassOverlay.mockClear();

    const stopRes = await handleSessionStop(
      realManager,
      { session_id: "borrowed-rec" },
      {
        cdp: {
          detachSession: vi.fn(async () => {}),
          releaseSessionTab: vi.fn(async () => {}),
        },
        tabsQuery: tabsApi,
        tabManagement: {
          tabs: {
            get: tabsApi.get,
            create: vi.fn(async () => ({ id: 1 }) as chrome.tabs.Tab),
            remove: vi.fn(async () => {}),
            update: vi.fn(async (id) => tabsApi.get(id)),
            move: vi.fn(async (id, props) => {
              const tab = await tabsApi.get(id);
              tab.windowId = props.windowId ?? tab.windowId;
              return tab;
            }),
            query: tabsApi.query,
            group: vi.fn(async () => 1),
          },
          windows: {
            get: vi.fn(async (id) => ({ id, type: "normal" }) as chrome.windows.Window),
            getLastFocused: vi.fn(
              async () => ({ id: 200, type: "normal" }) as chrome.windows.Window,
            ),
            create: vi.fn(async () => ({ id: 300, type: "normal" }) as chrome.windows.Window),
            remove: vi.fn(async () => {}),
          },
          agentOverlayReset: { resetAgentOverlays: vi.fn(async () => {}) },
        },
        recording: { tabsApi, sendToTab, bypassOverlay, cdp },
      },
    );
    expect(stopRes).toEqual({ returned_tab_ids: [99] });
    expect(
      sentMessages.some(
        (entry) =>
          entry.tabId === 99 && (entry.message as { type?: string })?.type === RECORD_CANCEL,
      ),
    ).toBe(true);
    expect(bypassOverlay).toHaveBeenCalledWith(99, false);
  });

  it("replies { active: false } to RECORD_QUERY when recording is winding down or rearm fails", async () => {
    const { runtimeOnMessage } = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    let releaseStop!: () => void;
    const sendToTab = vi.fn(async (_tabId: number, message: { type?: string }) => {
      if (message.type === RECORD_STOP) {
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
      }
      return { ok: true };
    });
    const cdp = makeFakeCdp();
    const detachQuery = attachRecordQueryListener({ tabsApi, sendToTab, cdp });

    try {
      const started = await handleRecordStart(manager, RECORD_START_V3, {
        tabsApi,
        sendToTab,
        cdp,
      });
      expect("code" in started).toBe(false);

      // Begin stopping so `recording.finishAttempt` is in progress (winding down).
      const stopping = handleRecordStop(
        manager,
        { session_id: "abcd" },
        {
          tabsApi,
          sendToTab,
          cdp,
        },
      );
      await vi.waitFor(() => expect(releaseStop).toBeTypeOf("function"));

      const queryReply = vi.fn();
      runtimeOnMessage.emit(
        { type: RECORD_QUERY },
        { tab: { id: TAB_ID, active: true } as chrome.tabs.Tab } as chrome.runtime.MessageSender,
        queryReply,
      );
      await vi.waitFor(() => expect(queryReply).toHaveBeenCalledWith({ active: false }));

      releaseStop();
      const stopped = await stopping;
      expect("code" in stopped).toBe(false);
    } finally {
      detachQuery();
    }
  });

  it("retires provisional recording and cancels tabs recovered via RECORD_QUERY when startup aborts", async () => {
    const { runtimeOnMessage } = installChrome();
    const manager = fakeManager();
    const tabsApi = makeTabsApi();
    const abort = new AbortController();
    let releaseNav!: () => void;
    const sendToTab = vi.fn(async () => ({ ok: true }));
    const baseCdp = makeFakeCdp();
    const cdp = {
      ...baseCdp,
      send: vi.fn(async (tabId: number, method: string, params?: Record<string, unknown>) => {
        if (method === "Page.navigate") {
          await new Promise<void>((resolve) => {
            releaseNav = resolve;
          });
          return { frameId: "f1" };
        }
        return baseCdp.send(tabId, method, params);
      }) as typeof baseCdp.send,
    };
    const detachQuery = attachRecordQueryListener({ tabsApi, sendToTab, cdp });

    try {
      const starting = rawHandleRecordStart(manager, RECORD_START_V3, {
        tabsApi,
        sendToTab,
        cdp,
        signal: abort.signal,
      });
      await vi.waitFor(() => expect(releaseNav).toBeTypeOf("function"));

      // Destination page queries while startup navigation is still pending and mounts the overlay.
      const queryReply = vi.fn();
      runtimeOnMessage.emit(
        { type: RECORD_QUERY },
        { tab: { id: TAB_ID, active: true } as chrome.tabs.Tab } as chrome.runtime.MessageSender,
        queryReply,
      );
      await vi.waitFor(() =>
        expect(queryReply).toHaveBeenCalledWith(
          expect.objectContaining({ active: true, requestId: expect.any(String) }),
        ),
      );
      const recoveredRequestId = queryReply.mock.calls[0]?.[0]?.requestId as string;

      // Startup is cancelled before navigation finishes.
      abort.abort();
      releaseNav();
      const result = await starting;
      expect(result).toMatchObject({ code: "cancelled" });

      // The provisional recording must send RECORD_CANCEL to the tab that mounted via RECORD_QUERY.
      expect(sendToTab).toHaveBeenCalledWith(TAB_ID, {
        type: RECORD_CANCEL,
        requestId: recoveredRequestId,
      });

      // Subsequent RECORD_QUERY sees no active recording.
      const afterReply = vi.fn();
      runtimeOnMessage.emit(
        { type: RECORD_QUERY },
        { tab: { id: TAB_ID, active: true } as chrome.tabs.Tab } as chrome.runtime.MessageSender,
        afterReply,
      );
      await vi.waitFor(() => expect(afterReply).toHaveBeenCalledWith({ active: false }));
    } finally {
      detachQuery();
    }
  });
});

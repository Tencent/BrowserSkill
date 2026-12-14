import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CdpDebuggerApi, ChromiumCdp } from "@/browser-driver/chromium-cdp";
import { CdpReadTimeoutError } from "@/browser-driver/command-deadline";
import { rootEventSource, type TabEventSource } from "@/browser-driver/frame-handles";
import { guardedRunner } from "@/cooperation/action-guard";
import { SessionManager } from "@/session-manager/manager";
import type { WaitUntil } from "@/transport/types";
import {
  handleNavigate,
  handleNavigateBack,
  handleNavigateForward,
  handleReload,
  type NavigationDeps,
} from "../navigation";
import { type CdpRunner, createStubCdpRunner } from "../shared";

type Listener = (source: TabEventSource, method: string, params: unknown) => void;
type CustomSend = (method: string) => Promise<unknown> | undefined;
const HTTP_URL = "http://127.0.0.1:41234/index.html";
const CURR_URL = "http://127.0.0.1:41234/curr.html";
const DEFAULT_REPLIES: Record<string, unknown> = {
  "Runtime.evaluate": { result: { value: "complete" } },
  "Page.getFrameTree": {
    frameTree: { frame: { id: "frame-1", loaderId: "loader-before", url: "about:blank" } },
  },
  "Page.getNavigationHistory": {
    currentIndex: 1,
    entries: [
      { id: 11, url: "http://127.0.0.1:41234/prev.html" },
      { id: 12, url: CURR_URL },
      { id: 13, url: "http://127.0.0.1:41234/next.html" },
    ],
  },
  "Page.navigate": { frameId: "frame-1", loaderId: "loader-after" },
};
let sm: SessionManager;

beforeEach(async () => {
  sm = new SessionManager({
    agentWindow: {
      create: vi.fn(async () => ({ windowId: 100, initialTabIds: [] })),
      remove: vi.fn(async () => {}),
      ensureActiveTab: vi.fn(async () => 4),
    },
  });
  await sm.start("s1");
});
afterEach(() => vi.useRealTimers());

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTabs(url = "about:blank") {
  let cur = url;
  const tab = (id: number) => ({ id, windowId: 100, active: true, url: cur }) as chrome.tabs.Tab;
  return {
    tabsApi: { get: vi.fn(async (id: number) => tab(id)), query: vi.fn(async () => [tab(4)]) },
    setUrl: (next: string) => {
      cur = next;
    },
  };
}

const cdpReply = (method: string, stall?: string, onSend?: CustomSend) =>
  onSend?.(method) ??
  (method === stall ? new Promise(() => {}) : Promise.resolve(DEFAULT_REPLIES[method] ?? {}));

function makeFixture(opts?: { stall?: string; initialUrl?: string; onSend?: CustomSend }) {
  const listeners: Listener[] = [];
  const sent: string[] = [];
  const { tabsApi, setUrl } = makeTabs(opts?.initialUrl);
  const cdp: CdpRunner = createStubCdpRunner({
    send: vi.fn((_id: number, m: string) => {
      sent.push(m);
      return cdpReply(m, opts?.stall, opts?.onSend);
    }) as CdpRunner["send"],
    trackSessionTab: vi.fn(),
    onEvent: vi.fn((_id: number, fn: Listener) => {
      listeners.push(fn);
      return {
        dispose: () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
    }),
  });
  const fire = (method: string, params: Record<string, unknown>) => {
    for (const fn of [...listeners]) fn(rootEventSource(4), method, params);
  };
  return { cdp, sent, tabsApi, listeners, setUrl, fire };
}

function makeChromium(opts?: { stall?: string; idleDetachMs?: number; onSend?: CustomSend }) {
  const events = new Set<(s: chrome.debugger.Debuggee, m: string, p: unknown) => void>();
  const sent: string[] = [];
  const detach = vi.fn(async () => {});
  const api = {
    attach: vi.fn(async () => {}),
    detach,
    sendCommand: vi.fn((_t: chrome.debugger.Debuggee, m: string) => {
      sent.push(m);
      return cdpReply(m, opts?.stall, opts?.onSend);
    }),
    onEvent: {
      addListener: (fn: never) => events.add(fn),
      removeListener: (fn: never) => events.delete(fn),
    },
    onDetach: { addListener: () => {}, removeListener: () => {} },
  } as unknown as CdpDebuggerApi;
  const { tabsApi, setUrl } = makeTabs();
  const fire = (method: string, params: unknown) => {
    for (const fn of [...events]) fn({ tabId: 4 }, method, params);
  };
  return {
    cdp: new ChromiumCdp(api, { idleDetachMs: opts?.idleDetachMs ?? 0 }),
    tabsApi,
    sent,
    setUrl,
    detach,
    fire,
  };
}

const flush = async (n = 50) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function track<T>(p: Promise<T>) {
  let settled = false;
  return {
    promise: p.then((v) => {
      settled = true;
      return v;
    }),
    isSettled: () => settled,
  };
}

function emitLoad(
  fire: (m: string, p: Record<string, unknown>) => void,
  loaderId: string,
  url = HTTP_URL,
  events = ["load"],
) {
  fire("Page.frameNavigated", { frame: { id: "frame-1", loaderId, url } });
  for (const name of events) fire("Page.lifecycleEvent", { frameId: "frame-1", loaderId, name });
}

const WAIT_UNTILS = ["commit", "domcontentloaded", "load", "networkidle"] as const;
const PRE_NAV = ["Page.enable", "Network.enable", "Runtime.evaluate", "Page.getFrameTree"] as const;
const NAV_COMMANDS = [
  ["navigate", "Page.navigate"],
  ["navigate_back", "Page.navigateToHistoryEntry"],
  ["navigate_forward", "Page.navigateToHistoryEntry"],
  ["reload", "Page.reload"],
] as const;

function runNav(
  kind: (typeof NAV_COMMANDS)[number][0],
  f: Pick<NavigationDeps, "cdp" | "tabsApi">,
  opts?: { url?: string; wait_until?: WaitUntil; timeout_ms?: number; signal?: AbortSignal },
) {
  const base = {
    session_id: "s1",
    wait_until: opts?.wait_until ?? ("load" as const),
    timeout_ms: opts?.timeout_ms ?? 5_000,
  };
  const deps = { cdp: f.cdp, tabsApi: f.tabsApi, signal: opts?.signal };
  if (kind === "navigate") return handleNavigate(sm, { ...base, url: opts?.url ?? HTTP_URL }, deps);
  if (kind === "navigate_back") return handleNavigateBack(sm, base, deps);
  if (kind === "navigate_forward") return handleNavigateForward(sm, base, deps);
  return handleReload(sm, base, deps);
}

describe("issue #842: bounded navigation command dispatch and abort responsiveness", () => {
  it.each(WAIT_UNTILS)("completes stalled Page.navigate (%s) via lifecycle events", async (wu) => {
    vi.useFakeTimers();
    const f = makeFixture({ stall: "Page.navigate", initialUrl: "https://example.com/" });
    const work = track(runNav("navigate", f, { wait_until: wu }));
    await vi.waitFor(() => expect(f.sent).toContain("Page.navigate"));
    f.setUrl(HTTP_URL);
    emitLoad(f.fire, "loader-http", HTTP_URL, ["DOMContentLoaded", "load", "networkIdle"]);
    await flush();
    expect(work.isSettled()).toBe(true);
    expect(await work.promise).toMatchObject({ tab_id: 4, final_url: HTTP_URL, reached: wu });
    expect(f.listeners).toHaveLength(0);
  });

  it.each(NAV_COMMANDS)("bounds stalled %s on timeout_ms and AbortSignal", async (kind, stall) => {
    vi.useFakeTimers();
    const f1 = makeFixture({ stall });
    const w1 = track(runNav(kind, f1, { timeout_ms: 100 }));
    await vi.waitFor(() => expect(f1.sent).toContain(stall));
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(await w1.promise).toMatchObject({ tab_id: 4, reached: "timeout" });
    expect(f1.listeners).toHaveLength(0);

    const f2 = makeFixture({ stall });
    const abort = new AbortController();
    const w2 = track(runNav(kind, f2, { timeout_ms: 30_000, signal: abort.signal }));
    await vi.waitFor(() => expect(f2.sent).toContain(stall));
    abort.abort();
    await flush();
    expect(w2.isSettled()).toBe(true);
    expect(await w2.promise).toMatchObject({ code: "cancelled" });
    expect(f2.listeners).toHaveLength(0);
  });

  it.each(PRE_NAV)("aborts immediately when %s stalls before Page.navigate", async (stall) => {
    vi.useFakeTimers();
    const f = makeFixture({ stall });
    const abort = new AbortController();
    const work = track(runNav("navigate", f, { timeout_ms: 30_000, signal: abort.signal }));
    await vi.waitFor(() => expect(f.sent).toContain(stall));
    abort.abort();
    await flush();
    expect(await work.promise).toMatchObject({ code: "cancelled" });
    expect(f.sent).not.toContain("Page.navigate");
    expect(f.listeners).toHaveLength(0);
  });

  it.each(["timeout", "abort"] as const)("bounds stalled readTabUrl on %s", async (mode) => {
    vi.useFakeTimers();
    const f = makeFixture();
    f.tabsApi.get.mockImplementation(() => new Promise<chrome.tabs.Tab>(() => {}));
    const abort = new AbortController();
    const work = track(runNav("navigate", f, { signal: abort.signal }));
    await vi.waitFor(() => expect(f.sent).toContain("Page.navigate"));
    f.fire("Page.lifecycleEvent", { frameId: "frame-1", loaderId: "loader-after", name: "load" });
    await vi.waitFor(() => expect(f.tabsApi.get).toHaveBeenCalledOnce());
    expect(work.isSettled()).toBe(false);
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(1_000);
    else abort.abort();
    await flush();
    expect(await work.promise).toMatchObject({ tab_id: 4, reached: "load", final_url: undefined });
  });

  it("bounds stalled Page.getNavigationHistory in handleNavigateBack", async () => {
    vi.useFakeTimers();
    const f = makeFixture({ stall: "Page.getNavigationHistory", initialUrl: CURR_URL });
    const work = track(runNav("navigate_back", f, { timeout_ms: 100 }));
    await vi.waitFor(() => expect(f.sent).toContain("Page.getNavigationHistory"));
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(await work.promise).toMatchObject({
      tab_id: 4,
      previous_url: CURR_URL,
      reached: "timeout",
      error_text: expect.stringContaining("timed out reading navigation history"),
    });
  });

  it("ignores pre-dispatch and retired independent navigations while guardedRunner.prepare is pending", async () => {
    vi.useFakeTimers();
    const f = makeFixture({ stall: "Page.navigate", initialUrl: "https://example.com/start" });
    const gate = deferred();
    const guardedCdp = guardedRunner(f.cdp, {
      prepare: vi.fn(async (_input, m) => {
        if (m === "Page.navigate") await gate.promise;
      }),
    });
    const work = track(runNav("navigate", { cdp: guardedCdp, tabsApi: f.tabsApi }));
    await flush();
    expect(f.sent).not.toContain("Page.navigate");

    emitLoad(f.fire, "loader-indep", "https://example.com/other");
    await flush();
    expect(work.isSettled()).toBe(false);

    gate.resolve();
    await vi.waitFor(() => expect(f.sent).toContain("Page.navigate"));
    f.fire("Page.lifecycleEvent", { frameId: "frame-1", loaderId: "loader-indep", name: "load" });
    await flush();
    expect(work.isSettled()).toBe(false);

    f.setUrl(HTTP_URL);
    emitLoad(f.fire, "loader-req");
    await flush();
    expect(await work.promise).toMatchObject({ tab_id: 4, final_url: HTTP_URL, reached: "load" });
    expect(f.listeners).toHaveLength(0);
  });

  it.each([
    "commit",
    "load",
  ] as const)("never accepts error document (%s) before Page.navigate errorText", async (wu) => {
    vi.useFakeTimers();
    const navReply = deferred<{ frameId: string; errorText?: string }>();
    const f = makeFixture({
      onSend: (m) => (m === "Page.navigate" ? navReply.promise : undefined),
    });
    const work = track(runNav("navigate", f, { url: "http://127.0.0.1:1/", wait_until: wu }));
    await vi.waitFor(() => expect(f.sent).toContain("Page.navigate"));
    f.fire("Page.frameNavigated", {
      frame: {
        id: "frame-1",
        loaderId: "loader-err",
        url: "chrome-error://chromewebdata/",
        unreachableUrl: "http://127.0.0.1:1/",
      },
    });
    f.fire("Page.lifecycleEvent", { frameId: "frame-1", loaderId: "loader-err", name: "load" });
    await flush();
    expect(work.isSettled()).toBe(false);

    navReply.resolve({ frameId: "frame-1", errorText: "net::ERR_CONNECTION_REFUSED" });
    await flush();
    expect(await work.promise).toMatchObject({
      code: "cdp_failed",
      message: expect.stringContaining("net::ERR_CONNECTION_REFUSED"),
    });
    expect(f.listeners).toHaveLength(0);
  });

  it("preserves beforeunload dismissal after non-detach rejection and unwinds on detach", async () => {
    vi.useFakeTimers();
    const withDialogError = (msg: string) => {
      const f = makeFixture({
        onSend: (m) => {
          if (m !== "Page.navigate") return undefined;
          f.fire("Page.javascriptDialogOpening", { type: "beforeunload", message: "Stay?" });
          return Promise.reject(new Error(msg));
        },
      });
      return f;
    };

    const f1 = withDialogError("Navigation failed");
    const w1 = track(runNav("navigate", f1));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w1.isSettled()).toBe(false);
    f1.fire("Page.javascriptDialogClosed", { result: false });
    await flush();
    expect(await w1.promise).toMatchObject({
      code: "cancelled",
      data: { reason: "user_cancelled", effect_state: "none" },
    });

    const f2 = withDialogError("Debugger detached");
    const w2 = track(runNav("navigate", f2));
    await flush();
    expect(w2.isSettled()).toBe(true);
    expect(await w2.promise).toMatchObject({ code: "cdp_failed", message: "Debugger detached" });
    expect(f2.listeners).toHaveLength(0);
  });

  it("rejects iframe load on stalled reload after Page.getFrameTree timeout", async () => {
    vi.useFakeTimers();
    const f = makeFixture({
      onSend: (m) =>
        m === "Page.getFrameTree" || m === "Page.reload" ? new Promise(() => {}) : undefined,
    });
    const work = track(runNav("reload", f, { timeout_ms: 500 }));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.sent).toContain("Page.reload");
    f.fire("Page.lifecycleEvent", { frameId: "iframe-1", loaderId: "iframe-l", name: "load" });
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(work.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(450);
    expect(await work.promise).toMatchObject({ tab_id: 4, reached: "timeout" });
  });

  it("isolates ChromiumCdp readGate on normal completion and propagates caller abort", async () => {
    const f1 = makeChromium({ stall: "Page.navigate" });
    const nav1 = runNav("navigate", f1, { timeout_ms: 2_000 });
    await vi.waitFor(() => expect(f1.sent).toContain("Page.navigate"));
    f1.setUrl(HTTP_URL);
    emitLoad(f1.fire, "loader-http");
    await expect(nav1).resolves.toMatchObject({ tab_id: 4, final_url: HTTP_URL, reached: "load" });
    await expect(f1.cdp.send(4, "Page.getFrameTree", {})).resolves.toBeDefined();

    let evals = 0;
    const probe2 = deferred<{ result: { value: string } }>();
    const f2 = makeChromium({
      onSend: (m) => (m === "Runtime.evaluate" && ++evals === 2 ? probe2.promise : undefined),
    });
    const nav2 = runNav("navigate", f2, { timeout_ms: 2_000 });
    await vi.waitFor(() => expect(evals).toBe(2));
    emitLoad(f2.fire, "loader-after");
    await expect(nav2).resolves.toMatchObject({ tab_id: 4, reached: "load" });
    await expect(f2.cdp.send(4, "Page.getFrameTree", {})).resolves.toBeDefined();
    probe2.resolve({ result: { value: "loading" } });

    const preEval = deferred<{ result: { value: string } }>();
    const f3 = makeChromium({
      onSend: (m) => (m === "Runtime.evaluate" ? preEval.promise : undefined),
    });
    const abort = new AbortController();
    const nav3 = runNav("navigate", f3, { signal: abort.signal });
    await vi.waitFor(() => expect(f3.sent).toContain("Runtime.evaluate"));
    abort.abort();
    await expect(nav3).resolves.toMatchObject({ code: "cancelled" });
    await expect(f3.cdp.send(4, "Page.getFrameTree", {})).rejects.toBeInstanceOf(
      CdpReadTimeoutError,
    );
    preEval.resolve({ result: { value: "complete" } });
    await flush();
    await expect(f3.cdp.send(4, "Page.getFrameTree", {})).resolves.toBeDefined();
  });

  it("retains ChromiumCdp past idleDetachMs while Page.navigate is pending and detaches cleanly on late rejection", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      const navReq = deferred();
      const f = makeChromium({
        idleDetachMs: 50,
        onSend: (m) => (m === "Page.navigate" ? navReq.promise : undefined),
      });
      const work = runNav("navigate", f, { timeout_ms: 2_000 });
      await vi.waitFor(() => expect(f.sent).toContain("Page.navigate"));
      f.setUrl(HTTP_URL);
      emitLoad(f.fire, "loader-http");
      await flush();
      expect(await work).toMatchObject({ tab_id: 4, final_url: HTTP_URL, reached: "load" });

      await vi.advanceTimersByTimeAsync(150);
      await flush();
      expect(f.cdp.isAttached(4)).toBe(true);
      expect(f.detach).not.toHaveBeenCalled();

      navReq.reject(new Error("late Page.navigate rejection"));
      await flush();
      await vi.advanceTimersByTimeAsync(60);
      await flush();
      await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
      expect(f.cdp.isAttached(4)).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

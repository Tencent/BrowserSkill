// @vitest-environment node
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CdpDebuggerApi, ChromiumCdp } from "@/browser-driver/chromium-cdp";
import { SessionManager } from "@/session-manager/manager";
import { handleObserve, handleSnapshot } from "@/tools/observation";
import { CooperationController } from "./controller";
import { PAGE_HIDDEN_WARNING } from "./observation-wake";
import type { CooperationFrames, FrameState } from "./types";

type Send = <T = Record<string, unknown>>(m: string, p?: object, s?: string) => Promise<T>;
type SockEv = { method?: string; params?: object; sessionId?: string };

const HTML = `<!doctype html><html><head><meta charset="utf-8" /><style>
.row { opacity: 0; transition: opacity 0.436s cubic-bezier(0.4, 0, 0.2, 1); padding: 8px; }
.row.on { opacity: 1; }
</style></head><body><main>
<h1>SPA Market Table</h1><span style="opacity: 0.01">INJ_STATIC_STEALTH_OPACITY</span><div id="t" role="table"></div>
</main><script>
window.framesRun = 0; window.rowsMounted = false;
const tick = () => { window.framesRun++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
requestAnimationFrame(() => {
  for (const txt of ["BTC/USDT $92,410.00", "ETH/USDT $3,180.50"]) {
    const el = document.createElement("div");
    el.className = "row"; el.setAttribute("role", "row"); el.textContent = txt;
    document.getElementById("t").appendChild(el);
  }
  window.rowsMounted = true;
  requestAnimationFrame(() => document.querySelectorAll(".row").forEach((r) => r.classList.add("on")));
});
</script></body></html>`;

async function evalOn<T>(send: Send, sid: string, expression: string): Promise<T> {
  const r = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
    "Runtime.evaluate",
    { expression, returnByValue: true },
    sid,
  );
  expect(r.exceptionDetails).toBeUndefined();
  return r.result.value;
}

const makeFrame = (url: string, hidden: boolean, rows = 0): CooperationFrames => ({
  frames: new Map<number, FrameState>([
    [
      0,
      {
        document: "doc",
        url,
        hidden,
        focusIsDocument: true,
        revision: rows,
        structure: rows,
        human: 0,
        busy: false,
        editing: false,
        lastInput: 0,
        fields: [],
        events: [],
      },
    ],
  ]),
  gaps: [],
});

function createBridge(
  send: Send,
  tabId: number,
  targetId: string,
  listeners: Set<(m: SockEv) => void>,
) {
  let sid = "";
  const calls: { method: string }[] = [];
  const evs = new Set<(s: chrome.debugger.Debuggee, m: string, p?: object) => void>();
  const detaches = new Set<(s: chrome.debugger.Debuggee, r: string) => void>();
  const onMsg = (m: SockEv) => {
    if (sid && m.sessionId === sid && m.method)
      for (const fn of evs) fn({ tabId }, m.method, m.params);
  };
  listeners.add(onMsg);
  const api: CdpDebuggerApi = {
    attach: async () => {
      const r = await send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      sid = r.sessionId;
    },
    detach: async () => {
      listeners.delete(onMsg);
      if (sid) {
        const cur = sid;
        sid = "";
        await send("Target.detachFromTarget", { sessionId: cur }).catch(() => {});
      }
      for (const fn of detaches) fn({ tabId }, "canceled_by_user");
    },
    sendCommand: async (_t, method, params) => {
      calls.push({ method });
      return send(method, params, sid);
    },
    onEvent: {
      addListener: (f: never) => evs.add(f),
      removeListener: (f: never) => evs.delete(f),
    } as unknown as CdpDebuggerApi["onEvent"],
    onDetach: {
      addListener: (f: never) => detaches.add(f),
      removeListener: (f: never) => detaches.delete(f),
    } as unknown as CdpDebuggerApi["onDetach"],
  };
  return { cdp: new ChromiumCdp(api), calls, sid: () => sid };
}

type CaseOpts = {
  owned?: number[];
  state?: chrome.windows.windowStateEnum;
  read?: (s: string) => Promise<CooperationFrames>;
};

async function withTab(
  send: Send,
  url: string,
  listeners: Set<(m: SockEv) => void>,
  tabId: number,
  opts: CaseOpts,
  fn: (env: {
    cdp: ChromiumCdp;
    calls: { method: string }[];
    sid: () => string;
    manager: SessionManager;
    sessionId: string;
    controller: CooperationController;
    tabsApi: { get: () => Promise<chrome.tabs.Tab>; query: () => Promise<chrome.tabs.Tab[]> };
  }) => Promise<void>,
) {
  const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
    url,
    background: true,
  });
  const b = createBridge(send, tabId, targetId, listeners);
  try {
    await b.cdp.ensureAttached(tabId);
    const end = Date.now() + 5_000;
    const ready = `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`;
    while (!(await evalOn<boolean>(send, b.sid(), ready))) {
      if (Date.now() > end) throw new Error("Load timed out");
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 350));
    const stalled = await evalOn(
      send,
      b.sid(),
      "({ h: document.hidden, f: window.framesRun, m: window.rowsMounted })",
    );
    expect(stalled).toEqual({ h: true, f: 0, m: false });
    b.calls.length = 0;

    const owned = opts.owned ?? [tabId];
    const windowId = 100 + tabId;
    const manager = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId, initialTabIds: owned }),
        remove: async () => {},
        ensureActiveTab: async () => owned[0]!,
      },
    });
    const { sessionId } = await manager.start(`c-${tabId}`);
    const tab = { id: tabId, windowId, active: false, url } as chrome.tabs.Tab;
    const tabsApi = { get: async () => tab, query: async () => [tab] };
    const win = { id: windowId, focused: false, state: opts.state ?? "normal" };
    vi.stubGlobal("chrome", { tabs: tabsApi, windows: { get: async () => win } });
    const controller = new CooperationController({
      sessions: manager,
      readFrames: async () => (opts.read ? opts.read(b.sid()) : { frames: new Map(), gaps: [] }),
      resumeFrames: async () => {},
      changed: () => {},
    });
    await fn({ ...b, manager, sessionId, controller, tabsApi });
  } finally {
    await b.cdp.detachAll();
    b.cdp.dispose();
    await send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

describe.skipIf(!process.env.BSK_TEST_CHROME)("occluded-tab observation wake (#831)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("wakes occluded tabs for sync/observe, strips stealth text, and warns on minimized/non-owned tabs", async () => {
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(HTML);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing address");
    const url = `http://127.0.0.1:${addr.port}/`;
    const listeners = new Set<(m: SockEv) => void>();

    try {
      const chromeUrl = new URL(
        "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href;
      const { withChrome } = await import(chromeUrl);
      const chromeOpts = {
        executable: process.env.BSK_TEST_CHROME,
        deviceScale: 1,
        zoom: 1,
        headless: false,
        startupTimeout: 30_000,
        onEvent: (m: SockEv) => {
          for (const fn of listeners) fn(m);
        },
      };
      await withChrome(chromeOpts, async (send: Send) => {
        const { targetInfos } = await send<{ targetInfos: { targetId: string; type: string }[] }>(
          "Target.getTargets",
        );
        const pageId = targetInfos.find((t) => t.type === "page")!.targetId;
        const ctrlSid = (
          await send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: pageId,
            flatten: true,
          })
        ).sessionId;
        const ctrlExpr = "({ hidden: document.hidden, focus: document.hasFocus() })";
        const ctrlBefore = await evalOn(send, ctrlSid, ctrlExpr);

        const assertWoken = async (
          text: string | undefined,
          calls: { method: string }[],
          sid: string,
        ) => {
          expect(text).toContain("BTC/USDT");
          expect(text).toContain("$92,410.00");
          expect(text).toContain("ETH/USDT");
          expect(text).not.toContain("INJ_STATIC_STEALTH_OPACITY");
          expect(text).not.toContain(PAGE_HIDDEN_WARNING);
          expect(await evalOn<boolean>(send, sid, "document.hidden")).toBe(true);
          expect(calls.map((c) => c.method)).not.toContain("Page.bringToFront");
        };
        const assertNoWake = async (
          text: string | undefined,
          calls: { method: string }[],
          sid: string,
        ) => {
          expect(text).toContain(PAGE_HIDDEN_WARNING);
          expect(calls.filter((c) => c.method === "Emulation.setFocusEmulationEnabled")).toEqual(
            [],
          );
          expect(await evalOn<number>(send, sid, "window.framesRun")).toBe(0);
        };

        const readLive = async (s: string) => {
          const v = await evalOn<{ h: boolean; r: number }>(
            send,
            s,
            "({ h: document.visibilityState === 'hidden', r: document.querySelectorAll('.row').length })",
          );
          return makeFrame(url, v.h, v.r);
        };
        await withTab(send, url, listeners, 7, { read: readLive }, async (e) => {
          const res = await e.controller.command(
            { session_id: e.sessionId, tab_id: 7, action: "sync" },
            e.cdp,
            new AbortController().signal,
          );
          expect(res).toMatchObject({ kind: "baseline" });
          await assertWoken(
            "observation" in res && res.observation ? res.observation.text : "",
            e.calls,
            e.sid(),
          );
          const f0 = await evalOn<number>(send, e.sid(), "window.framesRun");
          await new Promise((r) => setTimeout(r, 250));
          expect(await evalOn<number>(send, e.sid(), "window.framesRun")).toBe(f0);
          expect(await evalOn(send, ctrlSid, ctrlExpr)).toEqual(ctrlBefore);
        });

        await withTab(send, url, listeners, 8, {}, async (e) => {
          const req = {
            id: "o",
            method: "tool.observe",
            params: { session_id: e.sessionId, tab_id: 8 },
          };
          const res = (await e.controller.run(req, e.cdp, new AbortController().signal, (r) =>
            handleObserve(
              e.manager,
              { session_id: e.sessionId, tab_id: 8 },
              { cdp: r, tabsApi: e.tabsApi },
            ),
          )) as { text?: string; code?: string };
          expect(res.code).toBeUndefined();
          await assertWoken(res.text, e.calls, e.sid());
        });

        const minOpts: CaseOpts = { state: "minimized", read: async () => makeFrame(url, true) };
        await withTab(send, url, listeners, 9, minOpts, async (e) => {
          const res = await e.controller.command(
            { session_id: e.sessionId, tab_id: 9, action: "sync" },
            e.cdp,
            new AbortController().signal,
          );
          await assertNoWake(
            "observation" in res && res.observation ? res.observation.text : "",
            e.calls,
            e.sid(),
          );
        });

        await withTab(send, url, listeners, 10, { owned: [70] }, async (e) => {
          const req = {
            id: "s",
            method: "tool.snapshot",
            params: { session_id: e.sessionId, tab_id: 10 },
          };
          const res = (await e.controller.run(req, e.cdp, new AbortController().signal, (r) =>
            handleSnapshot(
              e.manager,
              { session_id: e.sessionId, tab_id: 10 },
              { cdp: r, tabsApi: e.tabsApi },
            ),
          )) as { text?: string; code?: string };
          expect(res.code).toBeUndefined();
          await assertNoWake(res.text, e.calls, e.sid());
        });
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  }, 60_000);
});

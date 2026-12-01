import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { CooperationController } from "./controller";
import { type ObservationWakeOptions, withObservationWake } from "./observation-wake";

type WakeInput = Partial<ObservationWakeOptions> & Pick<ObservationWakeOptions, "cdp" | "session">;
type SendFn = (tabId: number, method: string, params?: Record<string, unknown>) => Promise<unknown>;

async function createSession(owned = [7]) {
  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: owned }),
      remove: async () => {},
      ensureActiveTab: async () => owned[0] ?? 7,
    },
  });
  return { manager, session: await manager.start("wake-unit") };
}

function stubChrome(
  win: Partial<chrome.windows.Window> | (() => Promise<unknown>) = {
    focused: false,
    state: "normal",
  },
  tab?: Partial<chrome.tabs.Tab>,
) {
  const full =
    tab &&
    ({ id: 7, windowId: 100, active: false, url: "https://a.test/", ...tab } as chrome.tabs.Tab);
  vi.stubGlobal("chrome", {
    ...(full ? { tabs: { get: async () => full, query: async () => [full] } } : {}),
    windows: { get: vi.fn(typeof win === "function" ? win : async () => ({ id: 100, ...win })) },
  });
}

const cdpOf = (send: SendFn, extra?: Partial<CdpRunner>) =>
  createStubCdpRunner({ send: send as CdpRunner["send"], ...extra });

const optsOf = (over: WakeInput): ObservationWakeOptions => ({
  tabId: 7,
  windowId: 100,
  active: false,
  url: "https://a.test/",
  canWake: () => true,
  signal: new AbortController().signal,
  ...over,
});

const wake = (over: WakeInput) =>
  withObservationWake(optsOf(over), async ({ woke, remainedHidden }) => [woke, remainedHidden]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("withObservationWake", () => {
  it("fast-paths visible, active+focused, leased, and blocked URLs with zero CDP calls", async () => {
    const { session } = await createSession();
    const send = vi.fn<SendFn>(async () => ({}));
    const cdp = cdpOf(send);
    const leased = cdpOf(send, { ownsBackgroundExecution: () => true });
    stubChrome({ focused: true, state: "normal" });

    expect(await wake({ cdp, session, knownHidden: false })).toEqual([false, false]);
    expect(await wake({ cdp, session, active: true })).toEqual([false, false]);
    expect(await wake({ cdp, session, url: "chrome://a", knownHidden: true })).toEqual([
      false,
      false,
    ]);
    expect(await wake({ cdp: leased, session, knownHidden: true })).toEqual([false, false]);
    expect(send).not.toHaveBeenCalled();
  });

  it("wakes hidden owned tabs with 32x32 screencast keepalive, settles, and restores focus", async () => {
    const { session } = await createSession();
    const order: string[] = [];
    const send = vi.fn<SendFn>(async (_t, m, p) => {
      order.push(m === "Emulation.setFocusEmulationEnabled" ? `focus:${String(p?.enabled)}` : m);
      if (m !== "Runtime.evaluate") return {};
      return { result: { value: p?.expression === "document.visibilityState" ? "hidden" : true } };
    });
    const cdp = cdpOf(send, { getAttachmentId: () => "att-1" });
    stubChrome();

    const out = await withObservationWake(optsOf({ cdp, session }), async (ctx) => {
      order.push(`observe:${ctx.woke}:${ctx.remainedHidden}`);
      return "ok";
    });
    expect(out).toBe("ok");
    expect(order).toEqual([
      "Runtime.evaluate",
      "focus:true",
      "Page.startScreencast",
      "Runtime.evaluate",
      "Page.stopScreencast",
      "observe:true:false",
      "focus:false",
    ]);
    const expectedSc = { format: "png", maxWidth: 32, maxHeight: 32 };
    expect(send).toHaveBeenCalledWith(7, "Page.startScreencast", expectedSc);
  });

  it("skips minimized, non-owned, ineligible, lookup-failed, and mid-dispatch minimized tabs", async () => {
    const { session } = await createSession();
    const send = vi.fn<SendFn>(async (_t, m, p) => ({
      result: {
        value:
          m === "Runtime.evaluate" && p?.expression === "document.visibilityState"
            ? "hidden"
            : true,
      },
    }));
    const cdp = cdpOf(send);

    stubChrome({ state: "minimized" });
    expect(await wake({ cdp, session, knownHidden: true })).toEqual([false, true]);
    stubChrome({ id: 200, state: "normal" });
    const foreign = { cdp, session, tabId: 99, windowId: 200, allowNonOwnedProbe: true };
    expect(await wake(foreign)).toEqual([false, true]);
    const blocked = { cdp, session, knownHidden: true, canWake: () => false };
    expect(await wake(blocked)).toEqual([false, true]);
    stubChrome(async () => Promise.reject(new Error("fail")));
    expect(await wake({ cdp, session })).toEqual([false, true]);

    let n = 0;
    stubChrome(async () => ({
      id: 100,
      focused: false,
      state: ++n === 1 ? "normal" : "minimized",
    }));
    expect(await wake({ cdp, session, knownHidden: true })).toEqual([false, true]);
    const focus = send.mock.calls.filter(([, m]) => m === "Emulation.setFocusEmulationEnabled");
    expect(focus).toHaveLength(0);
  });

  it("reports remainedHidden on settle failure or mid-settle attachment swap", async () => {
    const { session } = await createSession();
    stubChrome();

    const failCdp = cdpOf(async (_t, m) =>
      m === "Runtime.evaluate" ? { result: { value: false } } : {},
    );
    expect(await wake({ cdp: failCdp, session, knownHidden: true })).toEqual([true, true]);

    let att = "att-1";
    const disables: unknown[] = [];
    const swapCdp = cdpOf(
      async (_t, m, p) => {
        if (m === "Emulation.setFocusEmulationEnabled" && p?.enabled === false) disables.push(p);
        if (m === "Runtime.evaluate") {
          att = "att-2";
          return { result: { value: true } };
        }
        return {};
      },
      { getAttachmentId: () => att },
    );
    expect(await wake({ cdp: swapCdp, session, knownHidden: true })).toEqual([true, true]);
    expect(disables).toHaveLength(0);
  });

  it("aborts wake on timeout/signal and fences hung teardown with cdp.detach", async () => {
    vi.useFakeTimers();
    const { session } = await createSession();
    stubChrome();

    let guard: { signal?: AbortSignal; onDispatch?: () => void } | undefined;
    const hangWake = cdpOf(async () => ({}), {
      getAttachmentId: () => "att-late",
      sendToFrame: vi.fn(async (_h, _m, _p, g) => {
        guard = g;
        return new Promise(() => {});
      }) as CdpRunner["sendToFrame"],
    });
    const timedOut = wake({ cdp: hangWake, session, knownHidden: true });
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(timedOut).resolves.toEqual([false, true]);
    expect(guard?.signal?.aborted).toBe(true);
    expect(() => guard?.onDispatch?.()).toThrow();

    const detach = vi.fn(async () => {});
    const hangStop = cdpOf(
      async (_t, m, p) =>
        m === "Emulation.setFocusEmulationEnabled" && p?.enabled === false
          ? new Promise(() => {})
          : { result: { value: true } },
      { getAttachmentId: () => "att-42", detach },
    );
    const early = withObservationWake(optsOf({ cdp: hangStop, session, knownHidden: true }), (c) =>
      c.releaseWake(),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(early).resolves.toBe(false);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(7, "att-42");

    const ac = new AbortController();
    const aborted = wake({ cdp: hangWake, session, knownHidden: true, signal: ac.signal });
    ac.abort(new Error("cancelled"));
    await expect(aborted).rejects.toThrow("cancelled");
  });
});

describe("CooperationController observation wake integration", () => {
  it("skips cursor reads, warns on hidden non-owned tabs, and coordinates concurrent wake", async () => {
    const { manager, session } = await createSession([7]);
    const ctrl = new CooperationController({
      sessions: manager,
      readFrames: async () => ({ frames: new Map(), gaps: [] }),
      resumeFrames: async () => {},
      changed: () => {},
    });
    const focus: boolean[] = [];
    const detach = vi.fn(async () => {});
    const send = vi.fn<SendFn>(async (_t, m, p) => {
      if (m === "Emulation.setFocusEmulationEnabled") {
        focus.push(Boolean(p?.enabled));
        return {};
      }
      if (m === "Runtime.evaluate" && p?.expression === "document.visibilityState")
        return { result: { value: focus.at(-1) ? "visible" : "hidden" } };
      return { result: { value: true } };
    });
    const cdp = cdpOf(send, { getAttachmentId: () => "att-c", detach });
    const call = (
      method: string,
      params: Record<string, unknown>,
      fn: (r: CdpRunner) => Promise<unknown>,
    ) =>
      ctrl.run(
        { id: method, method, params: { session_id: session.sessionId, ...params } },
        cdp,
        new AbortController().signal,
        fn,
      );
    const hiddenFlag = async (r: CdpRunner) => Boolean(r.observationPageHidden);

    stubChrome({}, { id: 7 });
    expect(await call("tool.observe", { tab_id: 7, cursor: "p2" }, hiddenFlag)).toBe(false);
    expect(send).not.toHaveBeenCalled();

    stubChrome({ id: 200 }, { id: 99, windowId: 200, url: "https://user.test/" });
    expect(await call("tool.snapshot", { tab_id: 99 }, hiddenFlag)).toBe(true);
    expect(focus).toEqual([]);

    stubChrome({}, { id: 7 });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = call("tool.observe", { tab_id: 7 }, async () => {
      entered();
      await gate;
      return "first";
    });
    await started;
    expect(focus).toEqual([true]);

    const overlapErr = await call("tool.click", { tab_id: 7, ref: "e1" }, async () => "ok");
    expect(overlapErr).toMatchObject({
      code: "permission_denied",
      message: expect.stringContaining("settling"),
    });
    expect(await call("tool.observe", { tab_id: 7 }, hiddenFlag)).toBe(false);
    expect(focus).toEqual([true]);

    release();
    await expect(first).resolves.toBe("first");
    expect(focus).toEqual([true, false]);
    expect(detach).not.toHaveBeenCalled();
  });
});

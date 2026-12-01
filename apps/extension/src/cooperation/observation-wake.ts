import { toRootFrameHandle } from "@/browser-driver/frame-handles";
import { type ScreencastLease, screencasts } from "@/browser-driver/screencast-coordinator";
import { isAgentControlledTab, type SessionContext } from "@/session-manager/manager";
import { type CdpRunner, cdpBlockedUrlReason } from "@/tools/shared";

export const PAGE_HIDDEN_WARNING =
  "@warning page is hidden (document.visibilityState=hidden); background animations and deferred SPA renders may be stalled.";

const PROBE_TIMEOUT_MS = 1_000;
const WAKE_COMMAND_TIMEOUT_MS = 1_500;
const SETTLE_TIMEOUT_MS = 2_000;
const TEARDOWN_TIMEOUT_MS = 1_000;
const activeSettling = new Map<number, Promise<void>>();

export interface ObservationWakeOptions {
  cdp: CdpRunner;
  session: SessionContext;
  tabId: number;
  windowId: number;
  active: boolean;
  url?: string;
  knownHidden?: boolean;
  canWake: () => boolean;
  claimWake?: () => (() => void) | false;
  allowNonOwnedProbe?: boolean;
  signal: AbortSignal;
}

export interface ObservationWakeHandle {
  woke: boolean;
  remainedHidden: boolean;
  releaseWake: () => Promise<boolean>;
  dispose: () => Promise<void>;
}

const SETTLE_EXPRESSION = `(() => new Promise((resolve) => {
  const CAP = 600, MIN = 0.05; let done = false, raf = 0, t = 0;
  const finish = (ok) => { if (done) return; done = true; cancelAnimationFrame(raf); clearTimeout(t); resolve(ok); };
  const fadingIn = () => {
    let anims; try { anims = document.getAnimations?.() ?? []; } catch { return false; }
    for (const a of anims) {
      const fx = a?.effect, el = fx?.target;
      if (a.playState !== "running" || typeof fx?.getKeyframes !== "function" || !(el instanceof Element) || !el.isConnected) continue;
      const st = getComputedStyle(el), op = Number.parseFloat(st.opacity), rate = typeof a.playbackRate === "number" ? a.playbackRate : 1;
      if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || !Number.isFinite(op) || op >= MIN || rate === 0) continue;
      const ct = fx.getComputedTiming?.(), lt = typeof ct?.localTime === "number" ? ct.localTime : 0, dl = typeof ct?.delay === "number" ? ct.delay : 0;
      if (rate > 0 && dl - lt >= CAP) continue;
      let kfs; try { kfs = fx.getKeyframes(); } catch { continue; }
      const ops = kfs.flatMap((k) => (k?.opacity == null ? [] : [Number.parseFloat(String(k.opacity))].filter(Number.isFinite)));
      if (!ops.length) continue;
      const dir = fx.getTiming?.()?.direction ?? "normal";
      if (((rate < 0) !== (dir === "reverse" || dir === "alternate-reverse") ? ops[0] : ops[ops.length - 1]) >= MIN) return true;
    }
    return false;
  };
  t = setTimeout(() => finish(false), 1000);
  raf = requestAnimationFrame(() => (raf = requestAnimationFrame(() => (raf = requestAnimationFrame(() => {
    clearTimeout(t); t = 0; if (!fadingIn()) return finish(true);
    const t0 = performance.now(); t = setTimeout(() => finish(false), CAP);
    const poll = () => { if (!done) { if (!fadingIn()) finish(true); else if (performance.now() - t0 >= CAP) finish(false); else raf = requestAnimationFrame(poll); } };
    raf = requestAnimationFrame(poll);
  })))));
}))()`;

const NOOP_RELEASE = async () => true;
const NOOP_DISPOSE = async () => {};
const noop = (remainedHidden: boolean): ObservationWakeHandle => ({
  woke: false,
  remainedHidden,
  releaseWake: NOOP_RELEASE,
  dispose: NOOP_DISPOSE,
});

function waitBounded<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const end = (fn: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () =>
      end(() => reject(signal?.reason ?? new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(
      () => end(() => reject(new DOMException("Timed out", "TimeoutError"))),
      ms,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    promise.then(
      (v) => end(() => resolve(v)),
      (e) => end(() => reject(e)),
    );
  });
}

async function lookupWindow(windowId: number, signal: AbortSignal) {
  if (typeof chrome === "undefined" || typeof chrome.windows?.get !== "function")
    return { supported: false, win: undefined as chrome.windows.Window | undefined, failed: false };
  try {
    const win = await waitBounded(chrome.windows.get(windowId), PROBE_TIMEOUT_MS, signal);
    return { supported: true, win, failed: !win };
  } catch (e) {
    if (signal.aborted) throw e;
    return { supported: true, win: undefined, failed: true };
  }
}

export async function acquireObservationWake(
  opts: ObservationWakeOptions,
): Promise<ObservationWakeHandle> {
  const { cdp, session, tabId, windowId, active, url, knownHidden, canWake, claimWake, signal } =
    opts;
  if (
    knownHidden === false ||
    signal.aborted ||
    cdpBlockedUrlReason(url) ||
    cdp.ownsBackgroundExecution?.(session.sessionId, tabId) === true
  )
    return noop(false);

  const inflight = activeSettling.get(tabId);
  if (inflight) {
    try {
      await waitBounded(inflight, SETTLE_TIMEOUT_MS, signal);
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }

  const attach = async () => {
    cdp.trackSessionTab?.(session.sessionId, tabId);
    await cdp.ensureAttachedToUrl?.(tabId, url);
    signal.throwIfAborted();
  };
  const isOwned = isAgentControlledTab(session, tabId);
  const winInfo = await lookupWindow(windowId, signal);
  signal.throwIfAborted();

  let hidden: boolean | undefined = knownHidden;
  if (hidden === undefined) {
    const activeFocused = active && (!winInfo.supported || winInfo.win?.focused === true);
    if (activeFocused || (!isOwned && !opts.allowNonOwnedProbe)) return noop(false);
    try {
      await attach();
      const expr = { expression: "document.visibilityState", returnByValue: true };
      const reply = await waitBounded(
        cdp.send<{ result?: { value?: unknown } }>(tabId, "Runtime.evaluate", expr, signal),
        PROBE_TIMEOUT_MS,
        signal,
      );
      hidden = reply?.result?.value === "hidden";
    } catch (e) {
      if (signal.aborted) throw e;
      return noop(false);
    }
  }
  if (!hidden) return noop(false);
  if (!isOwned || winInfo.failed || winInfo.win?.state === "minimized" || !canWake())
    return noop(true);

  const root = toRootFrameHandle(tabId);
  const cleanups: (() => void)[] = [];
  const retain = cdp.retainTabAttachment?.(tabId);
  if (retain) cleanups.push(retain);

  let restoreFocus = false;
  let teardownPromise: Promise<boolean> | undefined;
  let attachmentId: string | undefined;
  let renderingLease: ScreencastLease | undefined;
  let resolveSettling: (() => void) | undefined;
  let settlingPromise: Promise<void> | undefined;

  const pin = () => (attachmentId !== undefined ? { attachmentId, allowReattach: false } : {});
  const stopRendering = async () => {
    const lease = renderingLease;
    renderingLease = undefined;
    await lease?.release().catch(() => {});
  };
  const finishSettling = () => {
    if (settlingPromise && activeSettling.get(tabId) === settlingPromise)
      activeSettling.delete(tabId);
    resolveSettling?.();
    resolveSettling = settlingPromise = undefined;
  };
  const stopFocus = (): Promise<boolean> => {
    if (teardownPromise) return teardownPromise;
    if (!restoreFocus) return Promise.resolve(true);
    restoreFocus = false;
    if (attachmentId !== undefined && cdp.getAttachmentId?.(tabId) !== attachmentId)
      return Promise.resolve(true);
    teardownPromise = (async () => {
      await stopRendering();
      try {
        const g = attachmentId !== undefined ? pin() : undefined;
        const call = cdp.sendToFrame(
          root,
          "Emulation.setFocusEmulationEnabled",
          { enabled: false },
          g,
        );
        await waitBounded(call, TEARDOWN_TIMEOUT_MS);
        return true;
      } catch {
        if (attachmentId !== undefined && cdp.getAttachmentId?.(tabId) === attachmentId)
          await cdp.detach?.(tabId, attachmentId).catch(() => {});
        else if (attachmentId === undefined) await cdp.detach?.(tabId).catch(() => {});
        return false;
      }
    })();
    return teardownPromise;
  };
  const dispose = async () => {
    finishSettling();
    await stopFocus();
    for (const fn of cleanups.splice(0).reverse()) fn();
  };
  const bail = async () => {
    await dispose();
    return noop(true);
  };

  try {
    await attach();
    const freshWin = await lookupWindow(windowId, signal);
    signal.throwIfAborted();
    if (freshWin.failed || freshWin.win?.state === "minimized" || !canWake()) return await bail();
    if (claimWake) {
      const claimed = claimWake();
      if (!claimed) return await bail();
      cleanups.push(claimed);
    }
    attachmentId = cdp.getAttachmentId?.(tabId);
    settlingPromise = new Promise<void>((r) => {
      resolveSettling = r;
    });
    activeSettling.set(tabId, settlingPromise);

    const wakeAbort = new AbortController();
    const onAbort = () => wakeAbort.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const wakeTimer = setTimeout(
      () => wakeAbort.abort(new DOMException("Timed out", "TimeoutError")),
      WAKE_COMMAND_TIMEOUT_MS,
    );
    try {
      const guard = {
        signal: wakeAbort.signal,
        ...(attachmentId !== undefined ? { attachmentId } : {}),
        onDispatch: () => {
          wakeAbort.signal.throwIfAborted();
          if (!isAgentControlledTab(session, tabId) || !canWake()) throw new Error("Ineligible");
          attachmentId ??= cdp.getAttachmentId?.(tabId);
          restoreFocus = true;
        },
      };
      const call = cdp.sendToFrame(
        root,
        "Emulation.setFocusEmulationEnabled",
        { enabled: true },
        guard,
      );
      await waitBounded(call, WAKE_COMMAND_TIMEOUT_MS, wakeAbort.signal);
      restoreFocus = true;
    } catch (e) {
      wakeAbort.abort(e);
      if (signal.aborted) throw e;
      return await bail();
    } finally {
      clearTimeout(wakeTimer);
      signal.removeEventListener("abort", onAbort);
    }

    let settled = false;
    try {
      if (!active && attachmentId !== undefined) {
        renderingLease = await screencasts(cdp)
          .acquire(tabId, { format: "png", maxWidth: 32, maxHeight: 32 }, signal)
          .catch(() => undefined);
      }
      const params = { expression: SETTLE_EXPRESSION, awaitPromise: true, returnByValue: true };
      const evalCall = cdp.sendToFrame<{
        result?: { value?: unknown };
        exceptionDetails?: unknown;
      }>(root, "Runtime.evaluate", params, { signal, ...pin() });
      const reply = await waitBounded(evalCall, SETTLE_TIMEOUT_MS, signal);
      settled =
        reply?.exceptionDetails === undefined &&
        reply?.result?.value === true &&
        (attachmentId === undefined || cdp.getAttachmentId?.(tabId) === attachmentId);
    } catch (e) {
      if (signal.aborted) throw e;
    } finally {
      await stopRendering();
      finishSettling();
    }
    return { woke: true, remainedHidden: !settled, releaseWake: stopFocus, dispose };
  } catch (e) {
    await dispose();
    throw e;
  }
}

export async function withObservationWake<T>(
  options: ObservationWakeOptions,
  observe: (ctx: ObservationWakeHandle) => Promise<T>,
): Promise<T> {
  const wake = await acquireObservationWake(options);
  try {
    return await observe(wake);
  } finally {
    await wake.dispose();
  }
}

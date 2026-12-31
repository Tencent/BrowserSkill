import { toRootFrameHandle } from "@/browser-driver/frame-handles";
import { AGENT_WINDOW_HOME } from "@/session-manager/agent-window";
import type { SessionContext } from "@/session-manager/manager";
import { beginTabCreation } from "@/session-manager/tab-creation";
import type { RpcError } from "@/transport/types";
import { type CdpRunner, type ChromeTabsApi, isRpcError } from "./shared";
import { isAbortError } from "./vom/capture-abort";

export interface InputWindowsApi {
  get(windowId: number): Promise<Pick<chrome.windows.Window, "id" | "focused" | "state">>;
}

export interface InputReadinessDeps {
  cdp: CdpRunner;
  tabsApi?: Pick<ChromeTabsApi, "get">;
  windowsApi?: InputWindowsApi;
  signal?: AbortSignal;
  deadline?: number;
  /** Keep native pointer input from activating an unfocused Agent Window on Linux. */
  preserveWindowFocus?: boolean;
  /** The containing transaction owns cleanup, including replies that outlive the click. */
  registerCleanup?: (cleanup: () => Promise<void>) => () => void;
}

export interface ReadyInput {
  hidden: boolean;
  /** Call immediately before sending a click, key press or wheel event. */
  markSent(): void;
}
function abortError(signal?: AbortSignal): RpcError | null {
  return signal?.aborted
    ? { code: "cancelled", message: "input aborted", data: { effect_state: "none" } }
    : null;
}

class InputPaintUnconfirmedError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error));
    this.name = error instanceof Error ? error.name : "Error";
  }
}

/** CDP commands cannot be cancelled; consume late replies without delaying cleanup. */
function waitForInputReply<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  timeout = 5000,
  deadline = Infinity,
  timeoutMessage = "Renderer did not become ready for input",
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(new DOMException("input aborted", "AbortError"));
    };
    const timer = setTimeout(
      () => {
        cleanup();
        reject(new DOMException(timeoutMessage, "TimeoutError"));
      },
      Math.max(0, Math.min(timeout, deadline - Date.now())),
    );
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    pending.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** Two animation frames on a visible page: the renderer completed a rendering update. */
async function waitForRendererFrames(
  cdp: CdpRunner,
  tabId: number,
  failure: string,
  signal?: AbortSignal,
  deadline?: number,
): Promise<void> {
  if (signal?.aborted) throw new DOMException("input aborted", "AbortError");
  const probeDeadline = Math.min(deadline ?? Infinity, Date.now() + 5000);
  const guard = {
    signal,
    onDispatch() {
      if (Date.now() >= probeDeadline) throw new DOMException(failure, "TimeoutError");
    },
  };
  const probe = async () => {
    const frame = await cdp.getMainFrameHandle(tabId, signal);
    // The browser's frame clock is independent of page wrappers around rAF
    // and timers. Use it even if the page has paused its own callbacks.
    const { executionContextId } = await cdp.sendToFrame<{ executionContextId: number }>(
      frame,
      "Page.createIsolatedWorld",
      { frameId: frame.frameId, worldName: "bsk-input" },
      guard,
    );
    if (!Number.isInteger(executionContextId)) throw new Error("Input probe has no isolated world");
    return cdp.sendToFrame<{ result?: { value?: boolean } }>(
      frame,
      "Runtime.evaluate",
      {
        contextId: executionContextId,
        expression: `new Promise(resolve => {
      let frame;
      const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(false); }, 4000);
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
        clearTimeout(timer); resolve(true);
      }); });
    })`,
        awaitPromise: true,
        returnByValue: true,
      },
      guard,
    );
  };
  const reply = await waitForInputReply(probe(), signal, 5000, probeDeadline, failure);
  if (reply.result?.value !== true) throw new Error(failure);
}

/** After waking, wait for wheel scrolling to reach the renderer before hiding it again. */
export async function waitForInputPaint(
  cdp: CdpRunner,
  tabId: number,
  signal?: AbortSignal,
  deadline?: number,
): Promise<void> {
  try {
    await waitForRendererFrames(
      cdp,
      tabId,
      "Renderer did not finish painting input",
      signal,
      deadline,
    );
  } catch (error) {
    // This helper runs only after the wheel dispatch was acknowledged.
    throw new InputPaintUnconfirmedError(error);
  }
}

function sampleVisibility(tabId: number, deps: InputReadinessDeps): Promise<string | undefined> {
  return waitForInputReply(
    deps.cdp.send<{ result: { value?: string } }>(tabId, "Runtime.evaluate", {
      expression: "document.visibilityState",
      returnByValue: true,
    }),
    deps.signal,
    5000,
    deps.deadline,
    "Timed out reading input target visibility",
  ).then((reply) => reply.result.value);
}

/** Recover an owned lease whose override Chrome dropped outside the applied-state cache.
 * Only the lease owner changes focus emulation; its override stays enabled for later tools.
 * Wait on animation frames, not a surface read: after a re-show, Chrome can leave
 * `Page.captureScreenshot({ fromSurface })` pending while frames already run. */
async function restoreLeasedInput(
  ctx: SessionContext,
  tabId: number,
  deps: InputReadinessDeps,
): Promise<RpcError | undefined> {
  const notReady = (message: string): RpcError => ({
    code: "cdp_failed",
    message,
    data: { reason: "input_not_ready", effect_state: "none" },
  });
  const restore = deps.cdp.restoreBackgroundExecution?.bind(deps.cdp);
  if (!restore)
    return notReady("Input target is hidden despite an owned background-execution lease");
  try {
    await waitForInputReply(
      restore(ctx.sessionId, tabId),
      deps.signal,
      5000,
      deps.deadline,
      "Timed out restoring background-execution lease",
    );
    // Frames stay suspended while hidden, so check visibility before waiting on them.
    if ((await sampleVisibility(tabId, deps)) !== "visible")
      return notReady("Input target is not visible after restoring its background-execution lease");
    await waitForRendererFrames(
      deps.cdp,
      tabId,
      "Renderer did not produce a frame after restoring its background-execution lease",
      deps.signal,
      deps.deadline,
    );
    return;
  } catch (error) {
    // Cancellation and deadlines keep their own codes in the caller.
    if (isAbortError(error) || (error instanceof Error && error.name === "TimeoutError"))
      throw error;
    return notReady(
      `Could not restore the owned background-execution lease: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** True when a navigation has started or already committed since input preparation began. */
async function isTabNavigating(
  tabId: number,
  documentRevision: number,
  ctx: SessionContext,
  deps: InputReadinessDeps,
): Promise<boolean> {
  if (ctx.refStore.documentRevision(tabId) !== documentRevision) return true;
  const tabsApi = deps.tabsApi ?? globalThis.chrome?.tabs;
  const tab = await tabsApi?.get?.(tabId).catch(() => undefined);
  return tab?.status === "loading" || Boolean(tab?.pendingUrl);
}

async function lacksForegroundPresentation(
  ctx: SessionContext,
  tabId: number,
  deps: InputReadinessDeps,
): Promise<boolean> {
  const tabsApi = deps.tabsApi ?? globalThis.chrome?.tabs;
  const windowsApi = deps.windowsApi ?? globalThis.chrome?.windows;
  const tab = await tabsApi?.get?.(tabId).catch(() => undefined);
  if (tab && tab.active === false) return true;
  const windowId = typeof tab?.windowId === "number" ? tab.windowId : ctx.agentWindowId;
  const win = await windowsApi?.get?.(windowId).catch(() => undefined);
  if (!win) return false;
  return win.state === "minimized" || win.focused === false;
}

async function needsInactiveInputTab(ctx: SessionContext, tabId: number): Promise<boolean> {
  // Headless Chrome reports windows as unfocused without a desktop activation path.
  if (globalThis.navigator?.userAgent.includes("HeadlessChrome/")) return false;
  const api = globalThis.chrome;
  const platform = await api?.runtime?.getPlatformInfo?.().catch(() => undefined);
  if (platform?.os !== "linux" || !api.windows?.get || !api.tabs?.get) return false;
  const [tab, window] = await Promise.all([
    api.tabs.get(tabId),
    api.windows.get(ctx.agentWindowId),
  ]);
  if (tab.windowId !== ctx.agentWindowId) throw new Error("Input tab left the Agent Window");
  return tab.active && !window.focused;
}

/** An inactive tab has no attached Aura view to activate the window during CDP input.
 * Focus emulation keeps the renderer responsive while a different tab is selected. */
async function temporarilyUnselectInputTab(
  ctx: SessionContext,
  tabId: number,
  checkActive: () => void,
): Promise<(() => Promise<void>) | undefined> {
  const windowId = ctx.agentWindowId;
  const tabs = await chrome.tabs.query({ windowId });
  const target = tabs.find((tab) => tab.id === tabId);
  if (!target) throw new Error("Input tab left the Agent Window");
  if (!target.active) return;
  const home = tabs.find(
    (tab) =>
      tab.id !== undefined &&
      tab.id !== tabId &&
      ctx.agentCreatedTabs.has(tab.id) &&
      !(ctx.temporaryInputTabs?.has(tab.id) ?? false) &&
      tab.url === AGENT_WINDOW_HOME &&
      !tab.pendingUrl,
  );
  let alternateId = home?.id;
  let temporaryId: number | undefined;
  let alternateSelected = false;
  let cleanup: Promise<void> | undefined;
  const release = () => {
    cleanup ??= (async () => {
      let restoreError: unknown;
      try {
        if (alternateSelected && alternateId !== undefined) {
          const [current, selected] = await Promise.all([
            chrome.tabs.get(tabId).catch(() => undefined),
            chrome.tabs.query({ windowId, active: true }),
          ]);
          // A popup or the user may have selected another tab while input ran.
          if (current?.windowId === windowId && selected[0]?.id === alternateId) {
            await chrome.tabs.update(tabId, { active: true });
          }
          if (alternateId !== temporaryId) {
            ctx.temporaryInputTabs?.delete(alternateId);
          }
        }
      } catch (err) {
        restoreError = err;
      } finally {
        if (temporaryId !== undefined) {
          const tab = await chrome.tabs.get(temporaryId).catch(() => undefined);
          if (!tab) {
            ctx.agentCreatedTabs.delete(temporaryId);
            ctx.temporaryInputTabs?.delete(temporaryId);
          } else if (tab.windowId === windowId) {
            await chrome.tabs.remove(temporaryId);
            ctx.agentCreatedTabs.delete(temporaryId);
            ctx.temporaryInputTabs?.delete(temporaryId);
          }
        }
      }
      if (restoreError) throw restoreError;
    })();
    return cleanup;
  };
  try {
    checkActive();
    if (alternateId === undefined) {
      const finishCreation = beginTabCreation(ctx);
      try {
        const tab = await chrome.tabs.create({ windowId, url: AGENT_WINDOW_HOME, active: false });
        const createdId = tab.id;
        if (createdId === undefined) throw new Error("Could not create a temporary input tab");
        alternateId = temporaryId = createdId;
        ctx.agentCreatedTabs.add(createdId);
        (ctx.temporaryInputTabs ??= new Set()).add(createdId);
      } finally {
        finishCreation();
      }
    }
    const [current, window] = await Promise.all([
      chrome.tabs.get(tabId),
      chrome.windows.get(windowId),
    ]);
    if (current.windowId !== windowId) throw new Error("Input tab left the Agent Window");
    checkActive();
    if (current.active && !window.focused) {
      (ctx.temporaryInputTabs ??= new Set()).add(alternateId);
      let selected: chrome.tabs.Tab | undefined;
      try {
        selected = await chrome.tabs.update(alternateId, { active: true });
      } catch (err) {
        if (alternateId !== temporaryId) {
          ctx.temporaryInputTabs?.delete(alternateId);
        }
        throw err;
      }
      if (!selected?.active || selected.windowId !== windowId) {
        if (alternateId !== temporaryId) {
          ctx.temporaryInputTabs?.delete(alternateId);
        }
        throw new Error("Could not unselect the input tab in the Agent Window");
      }
      alternateSelected = true;
      return release;
    }
    if (temporaryId !== undefined) {
      await release();
    }
    return;
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}

/** Prepare hidden native input without raising the Agent Window or retrying the action.
 * Focus ownership relies on the daemon's per-session queue and exclusive tab ownership. */
export async function withInputReady<T extends object>(
  ctx: SessionContext,
  tabId: number,
  deps: InputReadinessDeps,
  action: (input: ReadyInput) => Promise<T | RpcError>,
): Promise<T | RpcError> {
  const aborted = abortError(deps.signal);
  if (aborted) return aborted;
  const documentRevision = ctx.refStore.documentRevision(tabId);
  let restoreFocus = false;
  let hiddenSurface = false;
  let releaseTab: (() => Promise<void>) | undefined;
  let attachmentId: string | undefined;
  let inputSent = false;
  let ready = false;
  const checkActive = () => {
    if (deps.signal?.aborted) throw new DOMException("input aborted", "AbortError");
    if (Date.now() >= (deps.deadline ?? Infinity))
      throw new DOMException("input timed out", "TimeoutError");
  };
  let result: T | RpcError;
  let cleanupError: string | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const releaseFocus = () => {
    if (!cleanupPromise)
      cleanupPromise = (async () => {
        // Detaching clears the override. Never reattach a replaced target for cleanup.
        if (attachmentId !== undefined && deps.cdp.getAttachmentId?.(tabId) !== attachmentId)
          return;
        await deps.cdp.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
      })();
    return cleanupPromise;
  };
  const cleanupFocus = async () => {
    // A late or failed reply does not prove the override is gone. Fence the owned
    // attachment so a later operation cannot inherit or be disabled by it.
    const fence = () => {
      if (attachmentId !== undefined && deps.cdp.getAttachmentId?.(tabId) === attachmentId)
        void deps.cdp.detach?.(tabId, attachmentId).catch(() => {});
    };
    try {
      await waitForInputReply(
        releaseFocus(),
        undefined,
        1000,
        Infinity,
        "Timed out disabling focus emulation after input",
      );
    } catch (error) {
      // Chrome answers page commands only once a pending navigation commits, so a
      // link that is slow to respond delays this reply without losing it. The sent
      // command still reaches the next document, ahead of any later input.
      if (
        error instanceof Error &&
        error.name === "TimeoutError" &&
        (await isTabNavigating(tabId, documentRevision, ctx, deps))
      ) {
        void releaseFocus().catch(fence);
        return;
      }
      // If the CDP send itself rejected because the owned attachment detached or
      // was replaced during navigation/tab close, Chrome already dropped the override.
      if (
        !(error instanceof Error && error.name === "TimeoutError") &&
        attachmentId !== undefined &&
        deps.cdp.getAttachmentId?.(tabId) !== attachmentId
      ) {
        return;
      }
      fence();
      throw error;
    }
  };
  try {
    checkActive();
    deps.cdp.trackSessionTab?.(ctx.sessionId, tabId);
    // A persistent lease owns focus emulation for dispatcher-controlled tools;
    // unowned direct-handler paths retain the bounded 0.3.0 fallback below.
    const persistentLease = deps.cdp.ownsBackgroundExecution?.(ctx.sessionId, tabId) === true;
    const unselect = Boolean(deps.preserveWindowFocus && (await needsInactiveInputTab(ctx, tabId)));
    const cancelled = abortError(deps.signal);
    if (cancelled) return cancelled;
    checkActive();
    if (persistentLease) {
      if (unselect) {
        releaseTab = await temporarilyUnselectInputTab(ctx, tabId, checkActive);
        const cancelledAfterUnselect = abortError(deps.signal);
        if (cancelledAfterUnselect) return cancelledAfterUnselect;
        checkActive();
      }
      const visibility = await sampleVisibility(tabId, deps);
      const cancelledAfterSample = abortError(deps.signal);
      if (cancelledAfterSample) return cancelledAfterSample;
      checkActive();
      if (visibility === "hidden") {
        const notReady = await restoreLeasedInput(ctx, tabId, deps);
        if (notReady) return notReady;
        checkActive();
      } else if (visibility !== "visible") {
        throw new Error("Could not determine input target visibility");
      }
      hiddenSurface =
        unselect ||
        visibility === "hidden" ||
        (await lacksForegroundPresentation(ctx, tabId, deps));
      const cancelledAfterSurface = abortError(deps.signal);
      if (cancelledAfterSurface) return cancelledAfterSurface;
      checkActive();
    } else {
      const visibility = await sampleVisibility(tabId, deps);
      const cancelledAfterSample = abortError(deps.signal);
      if (cancelledAfterSample) return cancelledAfterSample;
      checkActive();
      if (visibility === "hidden" || unselect) {
        if (visibility !== "hidden" && visibility !== "visible") {
          throw new Error("Could not determine input target visibility");
        }
        attachmentId = deps.cdp.getAttachmentId?.(tabId);
        // Mark ownership before awaiting: a failed reply may still have enabled it.
        restoreFocus = true;
        hiddenSurface = true;
        deps.registerCleanup?.(cleanupFocus);
        await waitForInputReply(
          deps.cdp.sendToFrame(
            toRootFrameHandle(tabId),
            "Emulation.setFocusEmulationEnabled",
            { enabled: true },
            { signal: deps.signal, onDispatch: checkActive },
          ),
          deps.signal,
          5000,
          deps.deadline,
          "Timed out enabling focus emulation for hidden input",
        );
        checkActive();
        if (unselect) {
          releaseTab = await temporarilyUnselectInputTab(ctx, tabId, checkActive);
          const cancelledAfterUnselect = abortError(deps.signal);
          if (cancelledAfterUnselect) return cancelledAfterUnselect;
          checkActive();
          if ((await sampleVisibility(tabId, deps)) !== "visible") {
            throw new Error("Input target did not remain visible after unselecting tab");
          }
          checkActive();
        }
        // Focus emulation resumes renderer frames even in a minimized window,
        // where a compositor screenshot may never complete.
        await waitForRendererFrames(
          deps.cdp,
          tabId,
          "Renderer did not produce a frame after preparing hidden input",
          deps.signal,
          deps.deadline,
        );
      } else if (visibility !== "visible") {
        throw new Error("Could not determine input target visibility");
      }
    }
    const cancelledAfterEnable = abortError(deps.signal);
    if (cancelledAfterEnable) result = cancelledAfterEnable;
    else {
      if (ctx.refStore.documentRevision(tabId) !== documentRevision) {
        result = {
          code: "not_found",
          message: "Document changed while preparing input; observe again",
          data: { reason: "ref_not_found", effect_state: "none" },
        };
      } else {
        checkActive();
        // Recompute geometry after waking: the background viewport may have changed.
        ready = true;
        result = await action({
          hidden: hiddenSurface,
          markSent: () => {
            checkActive();
            inputSent = true;
          },
        });
      }
    }
  } catch (error) {
    const code =
      deps.signal?.aborted || isAbortError(error)
        ? "cancelled"
        : error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "cdp_failed";
    result = {
      code,
      message: error instanceof Error ? error.message : String(error),
      data: {
        effect_state: inputSent ? "unknown" : "none",
        ...(inputSent && error instanceof InputPaintUnconfirmedError
          ? { reason: "input_paint_unconfirmed" as const }
          : {}),
        ...(!ready && code !== "cancelled" ? { reason: "input_not_ready" as const } : {}),
      },
    };
  } finally {
    if (releaseTab) {
      try {
        await waitForInputReply(
          releaseTab(),
          undefined,
          1000,
          Infinity,
          "Timed out restoring active tab after input",
        );
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    if (restoreFocus) {
      if (deps.registerCleanup) {
        // Navigation to an attachment may delay this reply until Chrome creates
        // the download. Restore immediately, but let the transfer own the wait:
        // a cleanup timeout here would retire its listeners before that event.
        void releaseFocus().catch(() => {});
      } else {
        try {
          await cleanupFocus();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          cleanupError = cleanupError ? `${cleanupError}. ${message}` : message;
        }
      }
    }
  }
  // Actions can return structured errors instead of throwing. Keep both paths
  // consistent, including cancellation after an input acknowledgement was lost.
  if (isRpcError(result)) {
    result = {
      ...result,
      data: {
        ...result.data,
        effect_state: inputSent ? "unknown" : "none",
        ...(inputSent &&
        result.data?.reason !== "input_paint_unconfirmed" &&
        result.data?.reason !== "file_drop_failed"
          ? { reason: "input_outcome_unknown" as const }
          : {}),
      },
    };
  }
  if (cleanupError) {
    if (!isRpcError(result))
      result = {
        code: "cdp_failed",
        message: "Input completed but temporary input state could not be restored",
        data: { reason: "input_cleanup_failed", effect_state: "unknown" },
      };
    return { ...result, data: { ...result.data, cleanup_error: cleanupError } };
  }
  return result;
}

// Navigation tools — `tool.navigate`, `tool.navigate_back`,
// `tool.navigate_forward`, `tool.reload` (design §7, plan M7.1 / M7.2).
//
// Each handler:
// 1. Resolves the target tab (sandbox: must be in the session's Agent
//    Window — review M7).
// 2. Attaches CDP, enables `Page` lifecycle events.
// 3. Kicks off the actual navigation (`Page.navigate`,
//    `Page.navigateToHistoryEntry`, or `Page.reload`).
// 4. Awaits the requested `wait_until` lifecycle phase, bounded by
//    `timeout_ms` and the caller's `AbortSignal`. Listener cleanup is
//    explicit so an aborted call never leaves a dangling listener
//    behind (review M7 abort guidance).
//
// The returned shape mirrors bsk-protocol's `NavigateResult` /
// `NavigateBackResult` / `NavigateForwardResult` / `ReloadResult`.

import { waitForAbort } from "@/browser-driver/command-deadline";
import {
  isAgentControlledTab,
  type SessionContext,
  type SessionManager,
} from "@/session-manager/manager";
import type {
  NavigateBackParams,
  NavigateForwardParams,
  NavigateHistoryResult,
  NavigateParams,
  NavigateResult,
  ReloadParams,
  ReloadResult,
  RpcError,
  WaitUntil,
} from "@/transport/types";
import {
  type BrowserNavigationApi,
  chromeBrowserNavigationApi,
  navigateWithBrowserApi,
} from "./browser-navigation";
import { attachDialogs, markDialogCursor } from "./dialogs";
import { cdpError, isCdpExtensionAccessDenied } from "./errors";
import { NavigationDocument } from "./navigation-document";
import {
  type CdpRunner,
  type ChromeTabsApi,
  cdpBlockedUrlReason,
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  type ResolvedTargetTab,
  readReportedTimeoutMs,
  relativeUrlError,
  resolveTargetTab,
  toRootFrameHandle,
} from "./shared";

export interface NavigationDeps {
  cdp: CdpRunner;
  tabsApi: ChromeTabsApi;
  browserNavigation?: BrowserNavigationApi;
  /** Agent requests opt in; recording also reuses navigation without changing execution policy. */
  backgroundExecution?: boolean;
  /** Optional AbortSignal — M7 abort hook (M10.2 will wire the full chain). */
  signal?: AbortSignal;
  /** Override default timeout when the caller omits `timeout_ms`. */
  defaultTimeoutMs?: number;
}

const DEFAULT_NAV_TIMEOUT_MS = 30_000;
const DEFAULT_HISTORY_TIMEOUT_MS = 15_000;

/**
 * Translate a wire `wait_until` value into the lifecycle event name
 * CDP emits. Exported for unit tests.
 */
export function cdpLifecycleName(wu: WaitUntil): string {
  switch (wu) {
    case "load":
      return "load";
    case "domcontentloaded":
      return "DOMContentLoaded";
    case "networkidle":
      return "networkIdle";
    case "commit":
      return "commit";
  }
}

interface ReadyStateProbeReply {
  result?: { value?: unknown };
}

/**
 * Read `document.readyState` on the tab's main execution context.
 * Returns `null` when CDP cannot evaluate (detached tab, etc.).
 */
const CDP_READY_PROBE_TIMEOUT_MS = 1_500;
const CDP_PREFLIGHT_TIMEOUT_MS = 2_500;
const TAB_URL_READ_TIMEOUT_MS = 1_000;

async function boundedValue<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const bound = linkedAbortSignal(signal);
  const timer = setTimeout(bound.abort, timeoutMs);
  try {
    return await waitForAbort(work(), bound.signal);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    bound.cleanup();
  }
}

export async function probeMainFrameReadyState(
  cdp: CdpRunner,
  tabId: number,
  signal?: AbortSignal,
  cdpSignal?: AbortSignal,
): Promise<string | null> {
  const reply = await boundedValue(
    () =>
      cdp.send<ReadyStateProbeReply>(
        tabId,
        "Runtime.evaluate",
        { expression: "document.readyState", returnByValue: true },
        cdpSignal,
      ),
    CDP_READY_PROBE_TIMEOUT_MS,
    signal,
  );
  const value = reply?.result?.value;
  return typeof value === "string" ? value : null;
}

/** `wait_until` phases in navigation order (paint events excluded). */
const WAIT_UNTIL_PHASE_ORDER = ["commit", "DOMContentLoaded", "load", "networkIdle"] as const;

/**
 * Whether a lifecycle event name satisfies the requested phase (exact
 * match or a later phase in the navigation pipeline).
 */
export function lifecycleMeetsOrExceeds(observed: string, targetName: string): boolean {
  if (observed === targetName) return true;
  const oi = WAIT_UNTIL_PHASE_ORDER.indexOf(observed as (typeof WAIT_UNTIL_PHASE_ORDER)[number]);
  const ti = WAIT_UNTIL_PHASE_ORDER.indexOf(targetName as (typeof WAIT_UNTIL_PHASE_ORDER)[number]);
  if (oi < 0 || ti < 0) return false;
  return oi >= ti;
}

/**
 * Whether the main document has already reached (or passed) the CDP
 * lifecycle phase named by `targetName`, inferred from
 * `document.readyState`.
 */
export function lifecycleAlreadyReached(readyState: string, targetName: string): boolean {
  switch (targetName) {
    case "load":
      return readyState === "complete";
    case "DOMContentLoaded":
      return readyState === "interactive" || readyState === "complete";
    case "commit":
      return readyState === "interactive" || readyState === "complete" || readyState === "loading";
    case "networkIdle":
      // Must come from `Page.lifecycleEvent`; readyState does not imply network idle.
      return false;
    default:
      return false;
  }
}

/** When a readyState probe may short-circuit an in-flight lifecycle wait. */
export type LifecycleProbeMode = "after-navigation";

/**
 * Decide whether `document.readyState` is safe to treat as "already
 * done" for the requested lifecycle target.
 *
 * * `after-navigation` — following `navigate` / `reload` / history;
 *   rejects `complete`→`complete` with no observed lifecycle events so
 *   we do not confuse the previous document for the new load.
 */
export function shouldTrustReadyStateProbe(
  readyState: string,
  targetName: string,
  context: {
    mode: LifecycleProbeMode;
    beforeReadyState: string | null;
    sawRelevantLifecycle: boolean;
  },
): boolean {
  if (!lifecycleAlreadyReached(readyState, targetName)) return false;
  if (context.sawRelevantLifecycle) return true;
  if (context.beforeReadyState === "complete" && readyState === "complete") {
    return false;
  }
  return true;
}

/**
 * Wait for the lifecycle event matching `targetName` on `frameId`, or
 * resolve early when the AbortSignal fires / `timeoutMs` elapses.
 * Returns either `{ reached: "load" }` on success, or
 * `{ reached: "timeout", lastReached?: "<wait_until>" }` if the
 * timeout hit before the requested name.
 */
interface WaitOutcome {
  reached: "match" | "timeout" | "cancelled";
  lastLifecycle?: string;
}

interface LifecycleWait {
  promise: Promise<WaitOutcome>;
  refresh(): void;
  markDispatched(): void;
  hasPendingDialog(): boolean;
  dialogDecision(): Promise<boolean | undefined>;
  tryProbe(mode: LifecycleProbeMode, beforeReadyState?: string | null): Promise<void>;
}

/** Loader / frame guards for active navigations (stale document rejection). */
export interface LifecycleWaitGuard {
  loaderId?: string | (() => string | null | undefined);
  beforeLoaderId?: string | null;
  followNavigations?: boolean;
  sameDocument?: { frameId: string | null; url: string; allow?: () => boolean };
  requireDispatch?: boolean;
  callerSignal?: AbortSignal;
}

interface NavigatedFrame {
  id?: string;
  parentId?: string;
  loaderId?: string;
  url?: string;
  unreachableUrl?: string;
}

function isErrorDocumentFrame(frame?: NavigatedFrame): boolean {
  return Boolean(frame?.unreachableUrl || frame?.url?.startsWith("chrome-error://"));
}

function currentLoaderId(guard: LifecycleWaitGuard | undefined): string {
  if (!guard?.loaderId) return "";
  return typeof guard.loaderId === "function" ? (guard.loaderId() ?? "") : guard.loaderId;
}

/** Reject lifecycle events from the pre-navigation loader or wrong loader. */
export function eventLoaderIsRelevant(
  eventLoaderId: string | undefined,
  guard: LifecycleWaitGuard | undefined,
): boolean {
  const before = guard?.beforeLoaderId ?? null;
  if (eventLoaderId && before && eventLoaderId === before) return false;
  const expected = currentLoaderId(guard);
  if (expected.length > 0) {
    if (!eventLoaderId) return false;
    return eventLoaderId === expected;
  }
  return true;
}

function startLifecycleWait(
  cdp: CdpRunner,
  expectedTabId: number,
  frameId: string | (() => string | null | undefined),
  targetName: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  guard?: LifecycleWaitGuard,
): LifecycleWait {
  let refresh = () => {};
  let markDispatched = () => {};
  let hasPendingDialog = () => false;
  let beforeUnloadDecision: Promise<boolean | undefined> | undefined;
  let resolveBeforeUnload: ((accepted: boolean | undefined) => void) | undefined;
  let tryProbe = async (_mode: LifecycleProbeMode, _beforeReadyState?: string | null) => {};
  const releaseAttachment = cdp.retainTabAttachment?.(expectedTabId);
  const promise = new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let dispatched = !guard?.requireDispatch;
    let isErrorDocument = false;
    let sawRelevantLifecycle = false;
    let lastLifecycle: string | undefined;
    const document = new NavigationDocument();
    let preDispatchLoaderId: string | undefined = guard?.beforeLoaderId ?? undefined;
    document.retire(preDispatchLoaderId);
    const pendingRequests = new Set<string>();
    let navigationRevision = 0;
    let pendingLifecycle: { name: string; frameId?: string; loaderId?: string } | null = null;
    let pendingSameDocument: { frameId: string; revision: number } | undefined;
    let listenerSub: { dispose(): void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dialogBudgetUsed = false;
    let beforeUnloadPending = false;
    let abortHandler: (() => void) | null = null;
    hasPendingDialog = () => beforeUnloadPending;

    let observedMainFrameId = "";
    const currentFrameId = () =>
      (typeof frameId === "function" ? frameId() : frameId) || observedMainFrameId;

    const noteRelevantLifecycle = (name: string) => {
      sawRelevantLifecycle = true;
      lastLifecycle = name;
    };

    const lifecycleEventMatchesFrame = (eventFrameId?: string): boolean => {
      const expectedFrameId = currentFrameId();
      if (expectedFrameId.length === 0) return true;
      return eventFrameId === expectedFrameId;
    };

    const acceptLifecycleEvent = (
      name: string,
      eventFrameId?: string,
      eventLoaderId?: string,
    ): boolean => {
      if (!dispatched || isErrorDocument || document.isRetired(eventLoaderId)) return false;
      if (guard?.followNavigations && (document.id || document.pending)) {
        if (document.pending || eventLoaderId !== document.id) return false;
      } else if (!eventLoaderIsRelevant(eventLoaderId, guard)) return false;
      if (!lifecycleEventMatchesFrame(eventFrameId)) return false;
      noteRelevantLifecycle(name);
      return true;
    };

    const cleanup = () => {
      if (listenerSub) {
        listenerSub.dispose();
        listenerSub = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortHandler && signal) {
        signal.removeEventListener("abort", abortHandler);
        abortHandler = null;
      }
    };

    const finish = (outcome: WaitOutcome) => {
      if (
        settled ||
        ((!dispatched || isErrorDocument || beforeUnloadPending) && outcome.reached === "match")
      )
        return;
      if (beforeUnloadPending) resolveBeforeUnload?.(undefined);
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const maybeFinishPending = () => {
      if (settled || !dispatched || isErrorDocument || !pendingLifecycle) return;
      if (
        !acceptLifecycleEvent(
          pendingLifecycle.name,
          pendingLifecycle.frameId,
          pendingLifecycle.loaderId,
        )
      ) {
        return;
      }
      if (lifecycleMeetsOrExceeds(pendingLifecycle.name, targetName)) {
        finish({ reached: "match", lastLifecycle: pendingLifecycle.name });
      }
    };
    const acceptSameDocument = () => {
      if (
        settled ||
        !dispatched ||
        isErrorDocument ||
        !pendingSameDocument ||
        pendingSameDocument.frameId !== currentFrameId() ||
        pendingSameDocument.revision !== navigationRevision ||
        guard?.sameDocument?.allow?.() === false ||
        pendingRequests.size ||
        !document.reuseInitial(preDispatchLoaderId)
      )
        return;
      pendingSameDocument = undefined;
      navigationRevision += 1;
      noteRelevantLifecycle("commit");
      if (targetName === "commit") {
        finish({ reached: "match", lastLifecycle: "commit" });
        return;
      }
      // Chrome replays this document's recorded phases, including network idle.
      // A reused document will not emit a new load event just for a URL change.
      void cdp
        .send(expectedTabId, "Page.setLifecycleEventsEnabled", { enabled: true })
        .catch(() => {});
    };
    refresh = () => {
      acceptSameDocument();
      maybeFinishPending();
    };
    markDispatched = () => {
      if (dispatched) return;
      dispatched = true;
      refresh();
    };

    tryProbe = async (mode: LifecycleProbeMode, beforeReadyState: string | null = null) => {
      if (settled || !dispatched || isErrorDocument) return;
      const version = document.version;
      const readyState = await probeMainFrameReadyState(
        cdp,
        expectedTabId,
        signal,
        guard?.callerSignal,
      );
      if (settled || isErrorDocument) return;
      if (guard?.followNavigations && (!document.isCurrent(version) || document.pending)) return;
      if (readyState === null) return;
      if (
        shouldTrustReadyStateProbe(readyState, targetName, {
          mode,
          beforeReadyState,
          sawRelevantLifecycle,
        })
      ) {
        finish({ reached: "match", lastLifecycle: targetName });
      }
    };

    // Request intent is not a commit. Reconcile buffered current-document
    // events after cancellation, without accepting a probe from an older turn.
    const reconcilePending = async () => {
      if (settled || !dispatched || !document.pending || pendingRequests.size) return;
      const version = document.version;
      const revision = navigationRevision;
      const frame = await readMainFrameInfo(cdp, expectedTabId, signal, guard?.callerSignal);
      if (
        settled ||
        !document.isCurrent(version) ||
        revision !== navigationRevision ||
        pendingRequests.size
      )
        return;
      if (frame.frameId !== currentFrameId() || frame.loaderId !== document.id) return;
      document.cancelPending();
      maybeFinishPending();
    };

    if (signal?.aborted) {
      finish({ reached: "cancelled", lastLifecycle });
      return;
    }

    if (cdp.onEvent) {
      listenerSub = cdp.onEvent(
        expectedTabId,
        (source: chrome.debugger.Debuggee, method: string, params: unknown) => {
          if (settled) return;
          if (source.tabId !== expectedTabId) return;
          if (!dispatched) {
            if (method === "Page.frameNavigated") {
              const { frame } = params as { frame?: NavigatedFrame };
              if (!frame?.parentId && lifecycleEventMatchesFrame(frame?.id) && frame?.loaderId) {
                document.retire(frame.loaderId);
                preDispatchLoaderId = frame.loaderId;
              }
            }
            return;
          }
          if (method === "Page.javascriptDialogOpening") {
            beforeUnloadPending = (params as { type?: string })?.type === "beforeunload";
            if (beforeUnloadPending)
              beforeUnloadDecision = new Promise((resolve) => {
                resolveBeforeUnload = resolve;
              });
            if (!dialogBudgetUsed) {
              dialogBudgetUsed = true;
              if (timer) clearTimeout(timer);
              timer = setTimeout(
                () => finish({ reached: "timeout", lastLifecycle }),
                timeoutMs + 60000,
              );
            }
            return;
          }
          if (method === "Page.javascriptDialogClosed" && beforeUnloadPending) {
            beforeUnloadPending = false;
            resolveBeforeUnload?.(!!(params as { result?: boolean })?.result);
            if (!(params as { result?: boolean })?.result)
              finish({ reached: "cancelled", lastLifecycle: "dialog_dismissed" });
            return;
          }

          if (guard?.followNavigations) {
            if (method === "Page.frameRequestedNavigation") {
              const p = params as { frameId?: string; disposition?: string };
              if (
                p.frameId &&
                p.frameId === (currentFrameId() || guard.sameDocument?.frameId) &&
                (!p.disposition || p.disposition === "currentTab")
              ) {
                document.begin();
                navigationRevision += 1;
              }
              return;
            }
            if (method === "Network.requestWillBeSent") {
              const p = params as {
                requestId?: string;
                frameId?: string;
                loaderId?: string;
                type?: string;
              };
              const activeLoader =
                document.id ?? (pendingSameDocument ? preDispatchLoaderId : undefined);
              if (
                p.type === "Document" &&
                p.frameId === (currentFrameId() || guard.sameDocument?.frameId) &&
                p.requestId &&
                activeLoader &&
                p.loaderId !== activeLoader &&
                !document.isRetired(p.loaderId)
              ) {
                document.begin();
                navigationRevision += 1;
                pendingRequests.add(p.requestId);
              }
              return;
            }
            if (method === "Network.loadingFailed" || method === "Network.loadingFinished") {
              const p = params as { requestId?: string };
              if (p.requestId && pendingRequests.delete(p.requestId)) {
                navigationRevision += 1;
                void reconcilePending();
              }
              return;
            }
            if (
              method === "Page.frameStoppedLoading" ||
              method === "Page.navigatedWithinDocument"
            ) {
              const p = params as { frameId?: string; url?: string };
              if (
                method === "Page.navigatedWithinDocument" &&
                p.frameId &&
                p.frameId === guard.sameDocument?.frameId &&
                p.url === guard.sameDocument?.url
              ) {
                pendingSameDocument = { frameId: p.frameId, revision: navigationRevision };
                acceptSameDocument();
              }
              if (p.frameId === currentFrameId()) void reconcilePending();
              return;
            }
            if (method === "Page.frameNavigated") {
              const p = params as { frame?: NavigatedFrame; type?: string };
              const isMain = !p.frame?.parentId && lifecycleEventMatchesFrame(p.frame?.id);
              const errorDoc = isErrorDocumentFrame(p.frame);
              if (isMain && document.commit(p.frame?.loaderId)) {
                isErrorDocument = errorDoc;
                observedMainFrameId = p.frame?.id ?? "";
                navigationRevision += 1;
                pendingRequests.clear();
                pendingLifecycle = null;
                sawRelevantLifecycle = false;
                lastLifecycle = undefined;
                // A back/forward-cache restore re-activates a document that has
                // already loaded; Chrome emits no new DOMContentLoaded or load,
                // and replays a recorded networkIdle only when lifecycle events
                // are re-enabled on the restored document.
                if (!isErrorDocument && p.type === "BackForwardCacheRestore") {
                  noteRelevantLifecycle("load");
                  if (lifecycleMeetsOrExceeds("load", targetName)) {
                    finish({ reached: "match", lastLifecycle: "load" });
                    return;
                  }
                  void cdp
                    .send(expectedTabId, "Page.setLifecycleEventsEnabled", { enabled: true })
                    .catch(() => {});
                }
              } else if (isMain && errorDoc && eventLoaderIsRelevant(p.frame?.loaderId, guard)) {
                isErrorDocument = true;
              }
            }
          }
          if (!guard?.followNavigations && method === "Page.frameNavigated") {
            const { frame } = params as { frame?: NavigatedFrame };
            if (
              !frame?.parentId &&
              lifecycleEventMatchesFrame(frame?.id) &&
              eventLoaderIsRelevant(frame?.loaderId, guard)
            ) {
              isErrorDocument = isErrorDocumentFrame(frame);
            }
          }
          if (targetName === "commit" && method === "Page.frameNavigated") {
            const p = params as { frame?: NavigatedFrame };
            const expectedFrameId = currentFrameId();
            if (expectedFrameId.length > 0) {
              if (p.frame?.id !== expectedFrameId) return;
            } else if (p.frame?.parentId) {
              return;
            }
            if (isErrorDocument || isErrorDocumentFrame(p.frame)) return;
            if (!acceptLifecycleEvent("commit", p.frame?.id, p.frame?.loaderId)) return;
            finish({ reached: "match", lastLifecycle: "commit" });
            return;
          }

          if (method !== "Page.lifecycleEvent") return;
          const p = params as { name?: string; frameId?: string; loaderId?: string };
          if (!p?.name || isErrorDocument || document.isRetired(p.loaderId)) return;
          if (
            guard?.followNavigations &&
            document.pending &&
            p.loaderId === document.id &&
            lifecycleEventMatchesFrame(p.frameId)
          ) {
            // Keep evidence that this document met the wait condition until the
            // pending navigation is cancelled or a successor commits and clears it.
            if (!pendingLifecycle || !lifecycleMeetsOrExceeds(pendingLifecycle.name, targetName)) {
              pendingLifecycle = { name: p.name, frameId: p.frameId, loaderId: p.loaderId };
            }
            void reconcilePending();
            return;
          }
          if (currentFrameId().length === 0) {
            // A static empty `frameId` means the caller does not know
            // which frame to filter on (M9.2 `wait_for_navigation`
            // observes a navigation it did not initiate). Match by
            // tab-id only in that case. A callback form that
            // currently returns "" is the M7 navigate path — the
            // frame becomes known after `Page.navigate` resolves, so
            // we still stash until `refresh()` runs.
            if (typeof frameId !== "function" && !guard?.requireDispatch) {
              if (!acceptLifecycleEvent(p.name, p.frameId, p.loaderId)) return;
              if (lifecycleMeetsOrExceeds(p.name, targetName)) {
                finish({ reached: "match", lastLifecycle: p.name });
              }
              return;
            }
            if (guard?.followNavigations && (document.id || document.pending)) {
              if (document.pending || p.loaderId !== document.id) return;
            } else if (!eventLoaderIsRelevant(p.loaderId, guard)) return;
            if (!lifecycleEventMatchesFrame(p.frameId)) return;
            pendingLifecycle = { name: p.name, frameId: p.frameId, loaderId: p.loaderId };
            return;
          }
          if (!acceptLifecycleEvent(p.name, p.frameId, p.loaderId)) return;
          if (lifecycleMeetsOrExceeds(p.name, targetName)) {
            finish({ reached: "match", lastLifecycle: p.name });
          }
        },
      );
    }

    if (signal) {
      abortHandler = () => {
        finish({ reached: "cancelled", lastLifecycle });
      };
      signal.addEventListener("abort", abortHandler, { once: true });
    }

    timer = setTimeout(() => {
      finish({ reached: "timeout", lastLifecycle });
    }, timeoutMs);
  });

  return {
    promise: promise.finally(releaseAttachment),
    refresh: () => refresh(),
    markDispatched: () => markDispatched(),
    hasPendingDialog: () => hasPendingDialog(),
    dialogDecision: () => beforeUnloadDecision ?? Promise.resolve(undefined),
    tryProbe: (mode, beforeReadyState) => tryProbe(mode, beforeReadyState),
  };
}

/**
 * How long `wait_for_navigation` watches a settled document for a navigation
 * to start before reporting that the current document already satisfies the
 * wait. Covers navigations scheduled shortly after the preceding action.
 */
export const DEFAULT_NAVIGATION_START_GRACE_MS = 1_000;

export interface PassiveLifecycleWaitOptions {
  /** Whether the browser already reports a started, uncommitted navigation. */
  readNavigationPending?: () => Promise<boolean>;
  /** Override {@link DEFAULT_NAVIGATION_START_GRACE_MS}. */
  startGraceMs?: number;
}

export type PassiveWaitOutcome = WaitOutcome | { reached: "no_main_frame"; message: string };

interface PassiveEvent {
  method: string;
  params: unknown;
}

/**
 * Wait for a lifecycle phase on a navigation this handler did not start.
 * Used by `wait_for_navigation`.
 *
 * The current document's `readyState` only answers the wait when no
 * navigation is pending: a page that is still loading is followed to the
 * requested phase, and a settled page is watched for `startGraceMs` before
 * it counts as already reached. Once a main-frame navigation starts, only
 * the successor document can satisfy the wait. This keeps a click followed
 * by `wait_for_navigation` from returning on the old page while its
 * navigation is still scheduled or in flight.
 *
 * The listener is installed before the main frame is read; events received
 * meanwhile are replayed against that baseline, so a navigation that commits
 * during setup is still followed.
 */
export function waitForLifecyclePassive(
  cdp: CdpRunner,
  expectedTabId: number,
  targetName: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  options: PassiveLifecycleWaitOptions = {},
): Promise<PassiveWaitOutcome> {
  const startedAt = Date.now();
  const graceMs = Math.max(
    0,
    Math.min(options.startGraceMs ?? DEFAULT_NAVIGATION_START_GRACE_MS, timeoutMs),
  );
  const releaseAttachment = cdp.retainTabAttachment?.(expectedTabId);
  return new Promise<PassiveWaitOutcome>((resolve) => {
    let settled = false;
    let lastLifecycle: string | undefined;
    let frameId = "";
    let baseline: string | null = null;
    /** Events received before the baseline document is known. */
    let buffered: PassiveEvent[] | null = [];
    /** A main-frame navigation started; the baseline document no longer counts. */
    let navigating = false;
    /** A cross-document navigation started and has not committed or stopped yet. */
    let crossDocumentPending = false;
    /** A committed successor started another current-tab navigation (e.g. client redirect). */
    let successorPending = false;
    /** `loaderId` of the document committed after the wait started, if any. */
    let committed: string | null = null;
    /** The baseline document changed URL without a new document. */
    let sameDocument = false;
    /** Baseline had already settled at entry; accept its lifecycle only after grace. */
    let baselineRequiresGrace = false;
    /** The baseline already reached the phase; only the grace period can accept it. */
    let baselineSettled = false;
    let settledLifecycle: string | undefined;
    let initialReplayRequested = false;
    let probeRevision = 0;
    let dialogBudgetUsed = false;
    let listenerSub: { dispose(): void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      listenerSub?.dispose();
      listenerSub = null;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      timer = graceTimer = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (outcome: PassiveWaitOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onAbort = () => finish({ reached: "cancelled", lastLifecycle });
    const onTimeout = () => {
      if (baselineSettled && !navigating && !committed && !successorPending) {
        finish({ reached: "match", lastLifecycle: settledLifecycle ?? targetName });
        return;
      }
      finish({ reached: "timeout", lastLifecycle });
    };
    const isMainFrame = (id: string | undefined) => id === frameId;
    const stopGrace = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = null;
    };
    const replayLifecycleEvents = () => {
      void cdp
        .send(expectedTabId, "Page.setLifecycleEventsEnabled", { enabled: true })
        .catch(() => {});
    };
    const settleBaseline = (lifecycle: string) => {
      if (settled || navigating || committed || successorPending) return;
      if (sameDocument) {
        finish({ reached: "match", lastLifecycle: lifecycle });
        return;
      }
      baselineSettled = true;
      settledLifecycle = lifecycle;
      if (graceTimer) return;
      const remainingGrace = Math.max(0, graceMs - (Date.now() - startedAt));
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (!navigating && !committed && !successorPending)
          finish({ reached: "match", lastLifecycle: settledLifecycle ?? targetName });
      }, remainingGrace);
    };

    // Inspect the document the browser currently shows. A settled baseline
    // document must stay settled for the grace period; a committed successor
    // (including a back/forward-cache restore, which emits no new load) is
    // accepted as soon as it reaches the requested phase.
    const probe = async () => {
      if (settled) return;
      const revision = ++probeRevision;
      const expectedLoader = committed;
      const [readyState, frame] = await Promise.all([
        probeMainFrameReadyState(cdp, expectedTabId, signal, signal),
        expectedLoader ? readMainFrameInfo(cdp, expectedTabId, signal, signal) : undefined,
      ]);
      if (settled || revision !== probeRevision || readyState === null) return;
      if (expectedLoader) {
        if (
          !successorPending &&
          committed === expectedLoader &&
          frame?.loaderId === expectedLoader &&
          lifecycleAlreadyReached(readyState, targetName)
        )
          finish({ reached: "match", lastLifecycle: targetName });
        return;
      }
      if (committed) return;
      if (readyState === "complete" || lifecycleAlreadyReached(readyState, targetName))
        baselineRequiresGrace = true;
      if (navigating) return;
      if (lifecycleAlreadyReached(readyState, targetName)) {
        settleBaseline(targetName);
        return;
      }
      if (targetName === "networkIdle" && readyState === "complete" && !initialReplayRequested) {
        initialReplayRequested = true;
        replayLifecycleEvents();
      }
    };

    const handle = (method: string, params: unknown) => {
      if (settled) return;
      const p = (params ?? {}) as {
        name?: string;
        type?: string;
        frameId?: string;
        loaderId?: string;
        disposition?: string;
        navigationType?: string;
        frame?: { id?: string; parentId?: string; loaderId?: string };
      };
      switch (method) {
        case "Page.frameRequestedNavigation":
          if (isMainFrame(p.frameId) && (!p.disposition || p.disposition === "currentTab")) {
            navigating = true;
            crossDocumentPending = true;
            if (committed) successorPending = true;
            stopGrace();
          }
          return;
        case "Page.frameStartedNavigating":
          if (
            isMainFrame(p.frameId) &&
            p.navigationType !== "sameDocument" &&
            p.navigationType !== "historySameDocument"
          ) {
            navigating = true;
            crossDocumentPending = true;
            if (committed) successorPending = true;
            stopGrace();
          }
          return;
        case "Page.frameStartedLoading":
          if (isMainFrame(p.frameId)) {
            navigating = true;
            stopGrace();
          }
          return;
        case "Page.frameStoppedLoading":
          // A started navigation that never committed (204, download,
          // cancellation) leaves the current document in place.
          if (isMainFrame(p.frameId)) {
            if (successorPending) {
              successorPending = false;
              crossDocumentPending = false;
              void probe();
            } else if (navigating && !committed) {
              navigating = false;
              crossDocumentPending = false;
              void probe();
            }
          }
          return;
        case "Page.navigatedWithinDocument":
          // Same-document navigation reuses an already loaded document; Chrome
          // precedes it with `Page.frameStartedLoading` on the same document.
          if (isMainFrame(p.frameId) && !crossDocumentPending && !committed) {
            sameDocument = true;
            navigating = false;
            lastLifecycle = "commit";
            stopGrace();
            if (targetName === "commit") finish({ reached: "match", lastLifecycle: "commit" });
            else if (targetName === "networkIdle") replayLifecycleEvents();
            else void probe();
          }
          return;
        case "Page.frameNavigated": {
          const frame = p.frame;
          if (!frame || frame.parentId || !isMainFrame(frame.id) || !frame.loaderId) return;
          // A replayed commit of the baseline only counts when its start was seen.
          if (frame.loaderId === baseline && !committed && !navigating) return;
          navigating = true;
          crossDocumentPending = false;
          successorPending = false;
          committed = frame.loaderId;
          lastLifecycle = "commit";
          stopGrace();
          if (targetName === "commit") finish({ reached: "match", lastLifecycle: "commit" });
          else if (p.type === "BackForwardCacheRestore" && targetName === "networkIdle")
            replayLifecycleEvents();
          else void probe();
          return;
        }
        case "Page.lifecycleEvent": {
          if (!p.name || !isMainFrame(p.frameId)) return;
          if (committed) {
            if (successorPending || p.loaderId !== committed) return;
            lastLifecycle = p.name;
            if (lifecycleMeetsOrExceeds(p.name, targetName))
              finish({ reached: "match", lastLifecycle: p.name });
            return;
          }
          if (navigating || (baseline && p.loaderId && p.loaderId !== baseline)) return;
          lastLifecycle = p.name;
          if (!lifecycleMeetsOrExceeds(p.name, targetName)) return;
          if (baselineRequiresGrace && !sameDocument) {
            settleBaseline(p.name);
            return;
          }
          finish({ reached: "match", lastLifecycle: p.name });
          return;
        }
      }
    };

    if (signal?.aborted) {
      finish({ reached: "cancelled" });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(onTimeout, timeoutMs);

    listenerSub =
      cdp.onEvent?.(expectedTabId, (source, method, params) => {
        if (settled || source.tabId !== expectedTabId) return;
        if (method === "Page.javascriptDialogOpening") {
          // A blocking dialog (for example beforeunload) pauses the page.
          if (!dialogBudgetUsed) {
            dialogBudgetUsed = true;
            if (timer) clearTimeout(timer);
            timer = setTimeout(onTimeout, timeoutMs + 60_000);
          }
          return;
        }
        if (buffered) buffered.push({ method, params });
        else handle(method, params);
      }) ?? null;

    void (async () => {
      let frame: { id?: string; loaderId?: string } | undefined;
      let pending = false;
      try {
        const [tree, isPending] = await Promise.all([
          cdp.send<{ frameTree?: { frame?: { id?: string; loaderId?: string } } }>(
            expectedTabId,
            "Page.getFrameTree",
            {},
          ),
          options.readNavigationPending?.().catch(() => false) ?? Promise.resolve(false),
        ]);
        frame = tree.frameTree?.frame;
        pending = isPending;
      } catch (err) {
        finish({
          reached: "no_main_frame",
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (settled) return;
      if (!frame?.id) {
        finish({
          reached: "no_main_frame",
          message: "Page.getFrameTree did not return a main frame id",
        });
        return;
      }
      frameId = frame.id;
      baseline = frame.loaderId ?? null;
      if (pending) {
        navigating = true;
        crossDocumentPending = true;
      }
      const replay = buffered ?? [];
      buffered = null;
      for (const event of replay) handle(event.method, event.params);
      void probe();
    })();
  }).finally(releaseAttachment);
}

interface MainFrameInfo {
  frameId: string | null;
  loaderId: string | null;
}

async function readMainFrameInfo(
  cdp: CdpRunner,
  tabId: number,
  signal?: AbortSignal,
  cdpSignal?: AbortSignal,
): Promise<MainFrameInfo> {
  const tree = await boundedValue(
    () =>
      cdp.send<{ frameTree?: { frame?: { id?: string; loaderId?: string } } }>(
        tabId,
        "Page.getFrameTree",
        {},
        cdpSignal,
      ),
    CDP_READY_PROBE_TIMEOUT_MS,
    signal,
  );
  return {
    frameId: tree?.frameTree?.frame?.id ?? null,
    loaderId: tree?.frameTree?.frame?.loaderId ?? null,
  };
}

/** Shared tail for navigate / reload / history after the CDP command ran. */
function finishLifecycleWait(
  wait: LifecycleWait,
  waitPromise: Promise<WaitOutcome>,
  beforeReadyState: string | null,
): Promise<WaitOutcome> {
  void wait.tryProbe("after-navigation", beforeReadyState).catch(() => {});
  return waitPromise;
}

function linkedAbortSignal(signal: AbortSignal | undefined): {
  signal: AbortSignal;
  abort(): void;
  cleanup(): void;
} {
  const controller = new AbortController();
  let abortHandler: (() => void) | null = null;
  if (signal?.aborted) {
    controller.abort();
  } else if (signal) {
    abortHandler = () => controller.abort();
    signal.addEventListener("abort", abortHandler, { once: true });
  }
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    cleanup: () => {
      if (abortHandler && signal) {
        signal.removeEventListener("abort", abortHandler);
        abortHandler = null;
      }
    },
  };
}

/**
 * Subscribe to `Page.lifecycleEvent` so the listener is already
 * attached BEFORE the navigate / reload command is sent. Returns a
 * disposable + a way to fetch the latest known frameId — useful when
 * we don't know the frameId up front (history navigation re-uses the
 * existing frame, so we filter by tabId only).
 */
export async function ensureCdpReady(
  cdp: CdpRunner,
  tabId: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await cdp.send(tabId, "Page.enable", {}, signal);
  signal?.throwIfAborted();
  await cdp.send(tabId, "Page.setLifecycleEventsEnabled", { enabled: true }, signal);
}

async function readTabUrl(
  api: ChromeTabsApi,
  tabId: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const tab = await boundedValue(() => api.get(tabId), TAB_URL_READ_TIMEOUT_MS, signal);
  return tab?.url ?? undefined;
}

/** Navigation may leave an inaccessible document, so it owns CDP preparation. */
async function acquireNavigationExecution(
  manager: SessionManager,
  ctx: SessionContext,
  tabId: number,
  deps: NavigationDeps,
  signal = deps.signal,
): Promise<void> {
  signal?.throwIfAborted();
  if (
    !deps.backgroundExecution ||
    !deps.cdp.acquireBackgroundExecution ||
    !isAgentControlledTab(ctx, tabId)
  )
    return;
  if (manager.get(ctx.sessionId) !== ctx) throw new DOMException("Session ended", "AbortError");
  await deps.cdp.acquireBackgroundExecution?.(ctx.sessionId, tabId);
  if (manager.get(ctx.sessionId) !== ctx || !isAgentControlledTab(ctx, tabId)) {
    await deps.cdp.releaseSessionTab?.(ctx.sessionId, tabId);
    throw new DOMException("Target control ended during navigation setup", "AbortError");
  }
  signal?.throwIfAborted();
}

async function prepareNavigation(
  manager: SessionManager,
  ctx: SessionContext,
  target: ResolvedTargetTab,
  deps: NavigationDeps,
  timeoutMs = DEFAULT_NAV_TIMEOUT_MS,
): Promise<"browser" | "cdp"> {
  deps.signal?.throwIfAborted();
  deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
  if (cdpBlockedUrlReason(target.url) || cdpBlockedUrlReason(target.pendingUrl)) return "browser";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let preflightTimedOut = false;
  const preflightMs = Math.min(CDP_PREFLIGHT_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs / 2)));
  const preflightAbort = linkedAbortSignal(deps.signal);
  try {
    const preflight = (async () => {
      await acquireNavigationExecution(manager, ctx, target.tabId, deps, preflightAbort.signal);
      await ensureCdpReady(deps.cdp, target.tabId, preflightAbort.signal);
      // Successor request termination is part of navigation waiting, even if
      // optional network capture was unavailable during debugger attachment.
      await deps.cdp.send(target.tabId, "Network.enable", {}, preflightAbort.signal);
    })();
    void preflight.catch(() => {});
    await Promise.race([
      preflight,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          preflightTimedOut = true;
          preflightAbort.abort();
          reject(new Error("CDP navigation preflight timed out"));
        }, preflightMs);
        if (deps.signal) {
          onAbort = () => reject(new DOMException("Navigation cancelled", "AbortError"));
          if (deps.signal.aborted) onAbort();
          else deps.signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
    return "cdp";
  } catch (error) {
    // Only preflight access denial or an unresponsive departing renderer permits
    // browser-API fallback. Never replay an already-sent navigation.
    if (deps.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw error;
    }
    const reattachTimedOut =
      error instanceof Error &&
      error.message.includes("Chrome did not respond during debugger reattachment");
    const readTimedOut = error instanceof Error && error.name === "CdpReadTimeoutError";
    if (
      !isCdpExtensionAccessDenied(error) &&
      !preflightTimedOut &&
      !reattachTimedOut &&
      !readTimedOut
    ) {
      throw error;
    }
    return "browser";
  } finally {
    clearTimeout(timer);
    if (onAbort && deps.signal) deps.signal.removeEventListener("abort", onAbort);
    preflightAbort.cleanup();
  }
}

function navigationError(error: unknown, signal?: AbortSignal): RpcError {
  return signal?.aborted || (error instanceof Error && error.name === "AbortError")
    ? { code: "cancelled", message: "Navigation cancelled" }
    : cdpError(error);
}

function beforeUnloadDismissedError(): RpcError {
  return {
    code: "cancelled",
    message: "Agent dismissed beforeunload; navigation cancelled and the page was kept",
    data: { reason: "user_cancelled", effect_state: "none" },
  };
}

function isAbortOrDetachError(error: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return true;
  return (
    error instanceof Error &&
    (error.name === "AbortError" || /detached|target closed|session closed/i.test(error.message))
  );
}

async function runBoundedNavigationCommand<T>(
  cdp: CdpRunner,
  tabId: number,
  method: string,
  params: object,
  wait: LifecycleWait,
  waitAbort: ReturnType<typeof linkedAbortSignal>,
  callerSignal: AbortSignal | undefined,
  beforeReadyState: string | null,
  onCommandResult?: (result: T) => RpcError | undefined,
): Promise<WaitOutcome | RpcError> {
  const waitPromise = wait.promise;
  const stopWait = async () => {
    waitAbort.abort();
    return waitPromise;
  };
  const onDispatch = () => wait.markDispatched();
  let command: Promise<T>;
  try {
    if (typeof cdp.sendToFrame === "function") {
      command = cdp.sendToFrame<T>(toRootFrameHandle(tabId), method, params, {
        signal: waitAbort.signal,
        onDispatch,
      });
    } else {
      onDispatch();
      command = cdp.send<T>(tabId, method, params, waitAbort.signal);
    }
  } catch (error) {
    command = Promise.reject(error);
  }
  void command.catch(() => {});

  try {
    const raced = await Promise.race([
      command.then(
        (result) => ({ kind: "command" as const, result }),
        (error) => ({ kind: "error" as const, error }),
      ),
      waitPromise.then((outcome) => ({ kind: "wait" as const, outcome })),
    ]);

    if (raced.kind === "wait") return raced.outcome;

    if (raced.kind === "error") {
      if (
        wait.hasPendingDialog() &&
        !isAbortOrDetachError(raced.error, callerSignal) &&
        (await wait.dialogDecision()) === false
      ) {
        await stopWait();
        return beforeUnloadDismissedError();
      }
      const stopped = await stopWait();
      if ((await wait.dialogDecision()) === false || stopped.lastLifecycle === "dialog_dismissed")
        return beforeUnloadDismissedError();
      if (callerSignal?.aborted)
        return { reached: "cancelled", lastLifecycle: stopped.lastLifecycle };
      throw raced.error;
    }

    wait.markDispatched();
    if ((await wait.dialogDecision()) === false) {
      await stopWait();
      return beforeUnloadDismissedError();
    }
    if (callerSignal?.aborted) {
      const stopped = await stopWait();
      return { reached: "cancelled", lastLifecycle: stopped.lastLifecycle };
    }
    const commandError = onCommandResult?.(raced.result);
    if (commandError) {
      const stopped = await stopWait();
      return stopped.lastLifecycle === "dialog_dismissed"
        ? beforeUnloadDismissedError()
        : commandError;
    }
    return await finishLifecycleWait(wait, waitPromise, beforeReadyState);
  } finally {
    waitAbort.abort();
    waitAbort.cleanup();
  }
}

/** Recover only a failed preflight; never replay an already-dispatched navigation. */
async function recoverBrowserNavigation(
  deps: NavigationDeps,
  manager: SessionManager,
  ctx: SessionContext,
  target: ResolvedTargetTab,
  action: (api: BrowserNavigationApi) => Promise<unknown>,
  waitUntil: WaitUntil,
  timeoutMs: number,
  requestedUrl?: string,
  allowSameDocument = false,
  reportedTimeoutMs = timeoutMs,
): Promise<ReloadResult | RpcError> {
  const tabId = target.tabId;
  const controlled = isAgentControlledTab(ctx, tabId);
  const abort = linkedAbortSignal(deps.signal);
  const deadline = Date.now() + timeoutMs;
  const api = deps.browserNavigation ?? chromeBrowserNavigationApi;
  const checkControl = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const tab = await deps.tabsApi.get(tabId);
    signal.throwIfAborted();
    if (
      manager.get(ctx.sessionId) !== ctx ||
      tab.windowId !== target.windowId ||
      (controlled && !isAgentControlledTab(ctx, tabId))
    )
      throw new DOMException("Target control ended during navigation recovery", "AbortError");
    return tab;
  };
  try {
    const outcome = await navigateWithBrowserApi(
      api,
      tabId,
      () => action(api),
      waitUntil,
      timeoutMs,
      abort.signal,
      async (event, signal, sameDocument) => {
        // Chrome metadata may advance before its corresponding event arrives.
        // An obsolete handoff waits for that event; it is not a navigation error.
        const isCurrent = async () => {
          await checkControl(signal);
          const frame = await api.getFrame(tabId);
          signal.throwIfAborted();
          return !!event.documentId && frame?.documentId === event.documentId;
        };
        const withinDeadline = async <T>(
          work: () => Promise<T>,
        ): Promise<{ ok: true; value: T } | { ok: false }> => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return { ok: false };
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          try {
            const pending = work();
            void pending.catch(() => {});
            return await Promise.race([
              pending.then((value) => ({ ok: true as const, value })),
              new Promise<{ ok: false }>((resolve) => {
                timer = setTimeout(() => resolve({ ok: false }), remaining);
                onAbort = () => resolve({ ok: false });
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });
              }),
            ]);
          } finally {
            clearTimeout(timer);
            if (onAbort) signal.removeEventListener("abort", onAbort);
          }
        };
        try {
          if (!(await isCurrent())) return false;
          const tab = await checkControl(signal);
          if (cdpBlockedUrlReason(event.url ?? tab.url))
            throw new Error("Navigation remains on a restricted page");
          const acquired = await withinDeadline(() =>
            acquireNavigationExecution(manager, ctx, tabId, deps, signal),
          );
          if (!acquired.ok) {
            signal.throwIfAborted();
            return false;
          }
          if (!(await isCurrent())) return false;
          const enabled = await withinDeadline(() => deps.cdp.send(tabId, "Page.enable", {}));
          if (!enabled.ok) {
            signal.throwIfAborted();
            return false;
          }
          if (!(await isCurrent())) return false;
          if (waitUntil === "networkidle" || (sameDocument && waitUntil !== "commit")) {
            let frame: { frameId: string; loaderId: string | null } | null = null;
            while (!frame) {
              let readTimedOut = false;
              const treeRes = await withinDeadline(async () => {
                try {
                  return await deps.cdp.send<{
                    frameTree?: { frame?: { id?: string; loaderId?: string } };
                  }>(tabId, "Page.getFrameTree", {});
                } catch (error) {
                  if (error instanceof Error && error.name === "CdpReadTimeoutError") {
                    readTimedOut = true;
                    return undefined;
                  }
                  throw error;
                }
              });
              if (!treeRes.ok) {
                signal.throwIfAborted();
                return false;
              }
              if (!(await isCurrent())) return false;
              if (readTimedOut) {
                if (sameDocument) return false;
                const delayMs = Math.min(50, deadline - Date.now());
                if (delayMs <= 0) return false;
                const waited = await withinDeadline(
                  () => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
                );
                if (!waited.ok) {
                  signal.throwIfAborted();
                  return false;
                }
                if (!(await isCurrent())) return false;
                continue;
              }
              const frameId = treeRes.value?.frameTree?.frame?.id ?? null;
              if (!frameId) throw new Error("No main frame after navigation");
              frame = {
                frameId,
                loaderId: treeRes.value?.frameTree?.frame?.loaderId ?? null,
              };
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) return false;
            const waiting = linkedAbortSignal(signal);
            const wait = startLifecycleWait(
              deps.cdp,
              tabId,
              frame.frameId,
              cdpLifecycleName(waitUntil),
              remaining,
              waiting.signal,
              { loaderId: frame.loaderId ?? undefined, callerSignal: deps.signal },
            );
            try {
              const lifecycleEnabled = await withinDeadline(() =>
                deps.cdp.send(tabId, "Page.setLifecycleEventsEnabled", { enabled: true }),
              );
              if (!lifecycleEnabled.ok) {
                signal.throwIfAborted();
                return false;
              }
              if ((await wait.promise).reached !== "match") return false;
            } finally {
              waiting.abort();
              waiting.cleanup();
            }
          }
          return await isCurrent();
        } catch (error) {
          // Do not hide ownership loss or failures of the current document.
          if (signal.aborted) throw error;
          if (!(await isCurrent())) return false;
          throw error;
        }
      },
      requestedUrl,
      allowSameDocument,
    );
    if (outcome.reached === "failed") return outcome.error;
    if (outcome.reached === "cancelled" || abort.signal.aborted)
      return { code: "cancelled", message: "navigation recovery aborted" };
    const tab = await checkControl(abort.signal);
    return {
      tab_id: tabId,
      final_url: outcome.url ?? tab.url,
      reached: outcome.reached === "match" ? waitUntil : "timeout",
      ...(outcome.reached === "timeout"
        ? {
            error_text: `timed out waiting for ${waitUntil} during navigation recovery after ${reportedTimeoutMs}ms`,
          }
        : {}),
    };
  } catch (error) {
    return abort.signal.aborted
      ? { code: "cancelled", message: "navigation recovery aborted" }
      : navigationError(error);
  } finally {
    abort.abort();
    abort.cleanup();
  }
}

// ---------------------------------------------------------------------------
// tool.navigate
// ---------------------------------------------------------------------------

export async function handleNavigate(
  manager: SessionManager,
  params: NavigateParams,
  deps: NavigationDeps,
): Promise<NavigateResult | RpcError> {
  if (!params || typeof params.url !== "string" || params.url.length === 0) {
    return { code: "invalid_params", message: "navigate requires a url" };
  }
  const relative = relativeUrlError("navigate", params.url);
  if (relative) return relative;
  const ctxOrErr = lookupSession(manager, params, "navigate");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "navigate");
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const waitUntil: WaitUntil = params.wait_until ?? "load";
  const timeoutMs = params.timeout_ms ?? deps.defaultTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const reportedTimeoutMs = readReportedTimeoutMs(params) ?? timeoutMs;
  const startedAt = Date.now();

  try {
    if ((await prepareNavigation(manager, ctx, target, deps, timeoutMs)) === "browser") {
      const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
      const recovered = await recoverBrowserNavigation(
        deps,
        manager,
        ctx,
        target,
        (api) => api.update(target.tabId, { url: params.url }),
        waitUntil,
        remainingMs,
        params.url,
        true,
        reportedTimeoutMs,
      );
      if (isRpcError(recovered)) return recovered;
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, { ...recovered, url: params.url });
    }
    const expected = cdpLifecycleName(waitUntil);
    const beforeReadyState = await probeMainFrameReadyState(
      deps.cdp,
      target.tabId,
      deps.signal,
      deps.signal,
    );
    deps.signal?.throwIfAborted();
    const beforeFrame = await readMainFrameInfo(deps.cdp, target.tabId, deps.signal, deps.signal);
    deps.signal?.throwIfAborted();
    const sameDocumentUrl = new URL(params.url).href;
    let frameId = "";
    let loaderId = "";
    let sameDocumentNavigation = false;
    const waitAbort = linkedAbortSignal(deps.signal);
    const wait = startLifecycleWait(
      deps.cdp,
      target.tabId,
      () => frameId,
      expected,
      timeoutMs,
      waitAbort.signal,
      {
        loaderId: () => loaderId,
        beforeLoaderId: beforeFrame.loaderId,
        followNavigations: true,
        requireDispatch: true,
        callerSignal: deps.signal,
        sameDocument: {
          frameId: beforeFrame.frameId,
          url: sameDocumentUrl,
          allow: () => sameDocumentNavigation,
        },
      },
    );
    const outcome = await runBoundedNavigationCommand<{
      frameId: string;
      loaderId?: string;
      errorText?: string;
    }>(
      deps.cdp,
      target.tabId,
      "Page.navigate",
      { url: params.url },
      wait,
      waitAbort,
      deps.signal,
      beforeReadyState,
      (nav) => {
        frameId = nav.frameId ?? "";
        loaderId = nav.loaderId ?? "";
        sameDocumentNavigation = !nav.loaderId && !nav.errorText;
        if (nav.errorText) {
          return { code: "cdp_failed", message: `Page.navigate rejected: ${nav.errorText}` };
        }
        wait.refresh();
        return undefined;
      },
    );
    if (isRpcError(outcome)) return outcome;
    if (outcome.reached === "cancelled") {
      return outcome.lastLifecycle === "dialog_dismissed"
        ? beforeUnloadDismissedError()
        : { code: "cancelled", message: "navigate aborted" };
    }
    const finalUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
    if (outcome.reached === "match") {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        url: params.url,
        final_url: finalUrl,
        reached: waitUntil,
      });
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      tab_id: target.tabId,
      url: params.url,
      final_url: finalUrl,
      reached: "timeout",
      error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms${
        outcome.lastLifecycle ? `; last observed "${outcome.lastLifecycle}"` : ""
      }`,
    });
  } catch (err) {
    return navigationError(err, deps.signal);
  }
}

// ---------------------------------------------------------------------------
// Shared history navigation (back / forward / reload)
// ---------------------------------------------------------------------------

interface HistoryDeps extends NavigationDeps {}

interface HistoryEntry {
  id: number;
  url: string;
}

async function handleHistory(
  manager: SessionManager,
  params: { session_id?: string; tab_id?: number; wait_until?: WaitUntil; timeout_ms?: number },
  direction: "back" | "forward",
  deps: HistoryDeps,
): Promise<NavigateHistoryResult | RpcError> {
  const ctxOrErr = lookupSession(manager, params, `navigate_${direction}`);
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, `navigate_${direction}`);
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const waitUntil: WaitUntil = params.wait_until ?? "load";
  const timeoutMs = params.timeout_ms ?? deps.defaultTimeoutMs ?? DEFAULT_HISTORY_TIMEOUT_MS;
  const reportedTimeoutMs = readReportedTimeoutMs(params) ?? timeoutMs;
  const startedAt = Date.now();

  try {
    if ((await prepareNavigation(manager, ctx, target, deps, timeoutMs)) === "browser") {
      const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
      const recovered = await recoverBrowserNavigation(
        deps,
        manager,
        ctx,
        target,
        (api) => (direction === "back" ? api.goBack(target.tabId) : api.goForward(target.tabId)),
        waitUntil,
        remainingMs,
        undefined,
        true,
        reportedTimeoutMs,
      );
      if (isRpcError(recovered)) return recovered;
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        ...recovered,
        previous_url: target.url,
      });
    }
    const historyAbort = linkedAbortSignal(deps.signal);
    const historyTimer = setTimeout(
      historyAbort.abort,
      Math.max(1, timeoutMs - (Date.now() - startedAt)),
    );
    let history: { currentIndex: number; entries: HistoryEntry[] };
    try {
      history = await waitForAbort(
        deps.cdp.send<{ currentIndex: number; entries: HistoryEntry[] }>(
          target.tabId,
          "Page.getNavigationHistory",
          {},
          historyAbort.signal,
        ),
        historyAbort.signal,
      );
    } catch (err) {
      if (deps.signal?.aborted) {
        return { code: "cancelled", message: `navigate_${direction} aborted` };
      }
      if (historyAbort.signal.aborted) {
        const finalUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
        return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
          tab_id: target.tabId,
          previous_url: target.url,
          final_url: finalUrl,
          reached: "timeout",
          error_text: `timed out reading navigation history after ${reportedTimeoutMs}ms`,
        });
      }
      throw err;
    } finally {
      clearTimeout(historyTimer);
      historyAbort.cleanup();
    }
    const idx = history.currentIndex;
    const entries = history.entries ?? [];
    const targetIdx = direction === "back" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= entries.length) {
      return {
        code: "invalid_params",
        message:
          direction === "back"
            ? "no previous history entry to navigate back to"
            : "no forward history entry to navigate to",
      };
    }
    const previousUrl = entries[idx]?.url;
    const targetEntry = entries[targetIdx];

    const beforeFrame = await readMainFrameInfo(deps.cdp, target.tabId, deps.signal, deps.signal);
    deps.signal?.throwIfAborted();
    const expected = cdpLifecycleName(waitUntil);
    const beforeReadyState = await probeMainFrameReadyState(
      deps.cdp,
      target.tabId,
      deps.signal,
      deps.signal,
    );
    deps.signal?.throwIfAborted();
    const waitAbort = linkedAbortSignal(deps.signal);
    const wait = startLifecycleWait(
      deps.cdp,
      target.tabId,
      beforeFrame.frameId ?? "",
      expected,
      timeoutMs,
      waitAbort.signal,
      {
        beforeLoaderId: beforeFrame.loaderId,
        followNavigations: true,
        requireDispatch: true,
        callerSignal: deps.signal,
        sameDocument: { frameId: beforeFrame.frameId, url: targetEntry.url },
      },
    );
    const outcome = await runBoundedNavigationCommand(
      deps.cdp,
      target.tabId,
      "Page.navigateToHistoryEntry",
      { entryId: targetEntry.id },
      wait,
      waitAbort,
      deps.signal,
      beforeReadyState,
    );
    if (isRpcError(outcome)) return outcome;
    if (outcome.reached === "cancelled") {
      return outcome.lastLifecycle === "dialog_dismissed"
        ? beforeUnloadDismissedError()
        : { code: "cancelled", message: `navigate_${direction} aborted` };
    }
    const finalUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
    if (outcome.reached === "match") {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        previous_url: previousUrl,
        final_url: finalUrl,
        reached: waitUntil,
      });
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      tab_id: target.tabId,
      previous_url: previousUrl,
      final_url: finalUrl,
      reached: "timeout",
      error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms${
        outcome.lastLifecycle ? `; last observed "${outcome.lastLifecycle}"` : ""
      }`,
    });
  } catch (err) {
    return navigationError(err, deps.signal);
  }
}

export function handleNavigateBack(
  manager: SessionManager,
  params: NavigateBackParams,
  deps: NavigationDeps,
): Promise<NavigateHistoryResult | RpcError> {
  return handleHistory(manager, params, "back", deps);
}

export function handleNavigateForward(
  manager: SessionManager,
  params: NavigateForwardParams,
  deps: NavigationDeps,
): Promise<NavigateHistoryResult | RpcError> {
  return handleHistory(manager, params, "forward", deps);
}

// ---------------------------------------------------------------------------
// tool.reload
// ---------------------------------------------------------------------------

export async function handleReload(
  manager: SessionManager,
  params: ReloadParams,
  deps: NavigationDeps,
): Promise<ReloadResult | RpcError> {
  const ctxOrErr = lookupSession(manager, params, "reload");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "reload");
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const waitUntil: WaitUntil = params.wait_until ?? "load";
  const timeoutMs = params.timeout_ms ?? deps.defaultTimeoutMs ?? DEFAULT_HISTORY_TIMEOUT_MS;
  const reportedTimeoutMs = readReportedTimeoutMs(params) ?? timeoutMs;
  const ignoreCache = params.hard === true;
  const startedAt = Date.now();

  try {
    if ((await prepareNavigation(manager, ctx, target, deps, timeoutMs)) === "browser") {
      const previousUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
      deps.signal?.throwIfAborted();
      const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
      const recovered = await recoverBrowserNavigation(
        deps,
        manager,
        ctx,
        target,
        (api) => api.reload(target.tabId, { bypassCache: ignoreCache }),
        waitUntil,
        remainingMs,
        undefined,
        false,
        reportedTimeoutMs,
      );
      if (isRpcError(recovered)) return recovered;
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        ...recovered,
        previous_url: previousUrl,
      });
    }
    const previousUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
    deps.signal?.throwIfAborted();
    const beforeFrame = await readMainFrameInfo(deps.cdp, target.tabId, deps.signal, deps.signal);
    deps.signal?.throwIfAborted();
    const expected = cdpLifecycleName(waitUntil);
    const beforeReadyState = await probeMainFrameReadyState(
      deps.cdp,
      target.tabId,
      deps.signal,
      deps.signal,
    );
    deps.signal?.throwIfAborted();
    const waitAbort = linkedAbortSignal(deps.signal);
    const wait = startLifecycleWait(
      deps.cdp,
      target.tabId,
      beforeFrame.frameId ?? "",
      expected,
      timeoutMs,
      waitAbort.signal,
      {
        beforeLoaderId: beforeFrame.loaderId,
        followNavigations: true,
        requireDispatch: true,
        callerSignal: deps.signal,
      },
    );
    const outcome = await runBoundedNavigationCommand(
      deps.cdp,
      target.tabId,
      "Page.reload",
      { ignoreCache },
      wait,
      waitAbort,
      deps.signal,
      beforeReadyState,
    );
    if (isRpcError(outcome)) return outcome;
    if (outcome.reached === "cancelled") {
      return outcome.lastLifecycle === "dialog_dismissed"
        ? beforeUnloadDismissedError()
        : { code: "cancelled", message: "reload aborted" };
    }
    const finalUrl = await readTabUrl(deps.tabsApi, target.tabId, deps.signal);
    if (outcome.reached === "match") {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        previous_url: previousUrl,
        final_url: finalUrl,
        reached: waitUntil,
      });
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      tab_id: target.tabId,
      previous_url: previousUrl,
      final_url: finalUrl,
      reached: "timeout",
      error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms${
        outcome.lastLifecycle ? `; last observed "${outcome.lastLifecycle}"` : ""
      }`,
    });
  } catch (err) {
    return navigationError(err, deps.signal);
  }
}

export const __testing__ = {
  DEFAULT_NAV_TIMEOUT_MS,
  DEFAULT_HISTORY_TIMEOUT_MS,
};

/**
 * Firefox Page / Navigation / webNavigation lifecycle translator (S-04).
 *
 * Maps `Page.navigate`, `Page.reload`, `Page.getNavigationHistory`, and
 * `Page.navigateToHistoryEntry` onto `chrome.tabs` + `chrome.webNavigation`,
 * and synthesizes `Page.frameNavigated`, `Page.lifecycleEvent`,
 * `Page.loadEventFired`, and `Page.navigatedWithinDocument`.
 */

export type NavigationEventSink = (
  tabId: number,
  method: string,
  params: Record<string, unknown>,
) => void;

interface HistoryEntry {
  id: number;
  url: string;
  userTypedURL: string;
  title: string;
  transitionType: string;
}

interface TabHistory {
  entries: HistoryEntry[];
  currentIndex: number;
  nextId: number;
  loaderSeq: number;
  recordedLifecycles: string[];
  pendingHistoryNav: boolean;
  /** True when `navigate()` / `reload()` already pre-incremented `loaderSeq` for the upcoming commit. */
  pendingNavLoaderPending: boolean;
  /** Target URL of an active `navigate()` call (used to detect dropped initial `about:blank` updates). */
  pendingNavUrl?: string;
  /** Last root-frame URL observed via `webNavigation.onCommitted` (or same-doc route change). */
  committedUrl?: string;
  /** `loaderSeq` associated with `committedUrl`. */
  committedLoaderSeq?: number;
  /** Monotonic counter invalidated on every new navigation or commit so stale retry timers self-cancel. */
  navAttemptSeq: number;
}

function isBlankUrl(url: string | undefined): boolean {
  if (!url) return true;
  const trimmed = url.trim().toLowerCase();
  return trimmed === "" || trimmed === "about:blank" || trimmed === "about:newtab";
}

function urlsMatchNavigationTarget(
  observedUrl: string | undefined,
  requestedUrl: string | undefined,
): boolean {
  if (!observedUrl || !requestedUrl || isBlankUrl(observedUrl)) return false;
  if (observedUrl === requestedUrl) return true;
  try {
    const observed = new URL(observedUrl);
    const requested = new URL(requestedUrl);
    return (
      observed.origin === requested.origin &&
      observed.pathname === requested.pathname &&
      observed.search === requested.search
    );
  } catch {
    return false;
  }
}

const BLANK_NAV_RETRY_DELAYS_MS = [300, 700] as const;
const COMMITTED_COMPLETION_POLL_DELAYS_MS = [120, 350, 700, 1200, 1800, 2500, 3000, 3500] as const;
const HISTORY_FALLBACK_POLL_DELAYS_MS = [250, 600, 1200, 2000, 3000, 3500] as const;

function isSameDocumentHashUrl(currentUrl: string | undefined, nextUrl: string): boolean {
  if (!currentUrl || !nextUrl.includes("#")) return false;
  try {
    const a = new URL(currentUrl);
    const b = new URL(nextUrl);
    return (
      a.origin === b.origin &&
      a.pathname === b.pathname &&
      a.search === b.search &&
      a.hash !== b.hash
    );
  } catch {
    return false;
  }
}

export class FirefoxNavigationDomain {
  private readonly histories = new Map<number, TabHistory>();
  private readonly trackedTabs = new Set<number>();
  private readonly retryTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly completionTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private attached = false;

  constructor(
    private readonly emitEvent: NavigationEventSink,
    private readonly hooks: {
      onDocumentCommitted?: (tabId: number, frameId: number, url: string) => void;
      onRouteChanged?: (tabId: number, url: string) => void;
      onChildFrameCommitted?: (tabId: number, frameId: number) => void;
    } = {},
  ) {}

  trackTab(tabId: number): void {
    this.trackedTabs.add(tabId);
    this.attachListeners();
  }

  forgetTab(tabId: number): void {
    this.clearRetryTimer(tabId);
    this.clearCompletionTimer(tabId);
    this.trackedTabs.delete(tabId);
    this.histories.delete(tabId);
  }

  private clearRetryTimer(tabId: number): void {
    const timer = this.retryTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.retryTimers.delete(tabId);
    }
  }

  private clearCompletionTimer(tabId: number): void {
    const timer = this.completionTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.completionTimers.delete(tabId);
    }
  }

  private emitCommittedCompletion(
    tabId: number,
    history: TabHistory,
    targetUrl: string,
    title: string,
  ): void {
    this.clearCompletionTimer(tabId);
    if (history.recordedLifecycles.includes("load")) return;
    if (targetUrl) this.recordHistory(tabId, targetUrl, title);
    const loaderId = this.currentLoaderId(tabId);
    const timestamp = Date.now() / 1000;
    if (!history.recordedLifecycles.includes("DOMContentLoaded")) {
      this.recordLifecycle(tabId, "DOMContentLoaded");
      this.emitEvent(tabId, "Page.lifecycleEvent", {
        frameId: "0",
        loaderId,
        name: "DOMContentLoaded",
        timestamp,
      });
    }
    this.recordLifecycle(tabId, "load");
    this.recordLifecycle(tabId, "networkIdle");
    this.emitEvent(tabId, "Page.lifecycleEvent", {
      frameId: "0",
      loaderId,
      name: "load",
      timestamp,
    });
    this.emitEvent(tabId, "Page.loadEventFired", { timestamp });
  }

  /**
   * Firefox BFCache back/forward restorations (and occasional history/slow-subresource
   * commits) fire `webNavigation.onCommitted` while omitting `webNavigation.onCompleted`
   * and leaving `tab.status === "complete"` without another `tabs.onUpdated(complete)`.
   * Poll `chrome.tabs.get` on a short bounded schedule after commit and synthesize
   * completion once the tab reports `status === "complete"` on the committed URL.
   */
  private scheduleCommittedCompletionWatchdog(
    tabId: number,
    committedUrl: string,
    committedLoaderSeq: number,
    attemptSeq: number,
    checkIndex = 0,
  ): void {
    if (isBlankUrl(committedUrl) || checkIndex >= COMMITTED_COMPLETION_POLL_DELAYS_MS.length) {
      return;
    }
    if (typeof chrome === "undefined" || !chrome.tabs?.get) return;
    this.clearCompletionTimer(tabId);
    const delayMs = COMMITTED_COMPLETION_POLL_DELAYS_MS[checkIndex]!;
    const timer = setTimeout(() => {
      this.completionTimers.delete(tabId);
      if (typeof chrome === "undefined" || !chrome.tabs?.get) return;
      if (!this.trackedTabs.has(tabId)) return;
      const history = this.histories.get(tabId);
      if (
        !history ||
        history.navAttemptSeq !== attemptSeq ||
        history.loaderSeq !== committedLoaderSeq ||
        history.recordedLifecycles.includes("load")
      ) {
        return;
      }
      void chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (!this.trackedTabs.has(tabId)) return;
          const current = this.histories.get(tabId);
          if (
            !current ||
            current.navAttemptSeq !== attemptSeq ||
            current.loaderSeq !== committedLoaderSeq ||
            current.recordedLifecycles.includes("load")
          ) {
            return;
          }
          const observedUrl = tab?.url ?? "";
          if (tab?.status === "complete" && urlsMatchNavigationTarget(observedUrl, committedUrl)) {
            this.emitCommittedCompletion(tabId, current, observedUrl, tab.title ?? "");
            return;
          }
          this.scheduleCommittedCompletionWatchdog(
            tabId,
            committedUrl,
            committedLoaderSeq,
            attemptSeq,
            checkIndex + 1,
          );
        })
        .catch(() => {});
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.completionTimers.set(tabId, timer);
  }

  private scheduleHistoryCompletionWatchdog(
    tabId: number,
    targetUrl: string,
    previousUrl: string | undefined,
    attemptSeq: number,
    checkIndex = 0,
  ): void {
    if (
      !targetUrl ||
      isBlankUrl(targetUrl) ||
      targetUrl === previousUrl ||
      checkIndex >= HISTORY_FALLBACK_POLL_DELAYS_MS.length
    ) {
      return;
    }
    if (typeof chrome === "undefined" || !chrome.tabs?.get) return;
    this.clearCompletionTimer(tabId);
    const delayMs = HISTORY_FALLBACK_POLL_DELAYS_MS[checkIndex]!;
    const timer = setTimeout(() => {
      this.completionTimers.delete(tabId);
      if (typeof chrome === "undefined" || !chrome.tabs?.get) return;
      if (!this.trackedTabs.has(tabId)) return;
      const history = this.histories.get(tabId);
      if (!history || !history.pendingHistoryNav || history.navAttemptSeq !== attemptSeq) {
        return;
      }
      void chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (!this.trackedTabs.has(tabId)) return;
          const current = this.histories.get(tabId);
          if (!current || !current.pendingHistoryNav || current.navAttemptSeq !== attemptSeq) {
            return;
          }
          const observedUrl = tab?.url ?? "";
          if (tab?.status === "complete" && urlsMatchNavigationTarget(observedUrl, targetUrl)) {
            this.synthesizeCompletedNavigation(tabId, current, observedUrl, tab.title ?? "", true);
            return;
          }
          this.scheduleHistoryCompletionWatchdog(
            tabId,
            targetUrl,
            previousUrl,
            attemptSeq,
            checkIndex + 1,
          );
        })
        .catch(() => {});
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.completionTimers.set(tabId, timer);
  }

  private synthesizeCompletedNavigation(
    tabId: number,
    history: TabHistory,
    targetUrl: string,
    title: string,
    bumpLoaderSeq: boolean,
  ): void {
    this.clearRetryTimer(tabId);
    this.clearCompletionTimer(tabId);
    history.pendingHistoryNav = false;
    history.pendingNavLoaderPending = false;
    history.pendingNavUrl = undefined;
    history.navAttemptSeq += 1;
    if (bumpLoaderSeq) history.loaderSeq += 1;
    history.committedUrl = targetUrl || undefined;
    history.committedLoaderSeq = targetUrl ? history.loaderSeq : undefined;
    history.recordedLifecycles = ["commit", "DOMContentLoaded", "load", "networkIdle"];
    if (targetUrl) this.recordHistory(tabId, targetUrl, title);
    const loaderId = this.currentLoaderId(tabId);
    const timestamp = Date.now() / 1000;
    this.hooks.onDocumentCommitted?.(tabId, 0, targetUrl);
    this.emitEvent(tabId, "Page.frameNavigated", {
      frame: {
        id: "0",
        loaderId,
        url: targetUrl,
      },
    });
    this.emitEvent(tabId, "Page.lifecycleEvent", {
      frameId: "0",
      loaderId,
      name: "commit",
      timestamp,
    });
    this.emitEvent(tabId, "Page.lifecycleEvent", {
      frameId: "0",
      loaderId,
      name: "DOMContentLoaded",
      timestamp,
    });
    this.emitEvent(tabId, "Page.lifecycleEvent", {
      frameId: "0",
      loaderId,
      name: "load",
      timestamp,
    });
    this.emitEvent(tabId, "Page.loadEventFired", { timestamp });
  }

  private scheduleBlankNavigateRetry(
    tabId: number,
    url: string,
    attemptSeq: number,
    retryIndex = 0,
  ): void {
    if (isBlankUrl(url) || retryIndex >= BLANK_NAV_RETRY_DELAYS_MS.length) return;
    if (typeof chrome === "undefined" || !chrome.tabs?.get || !chrome.tabs?.update) return;
    this.clearRetryTimer(tabId);
    const delayMs = BLANK_NAV_RETRY_DELAYS_MS[retryIndex]!;
    const timer = setTimeout(() => {
      this.retryTimers.delete(tabId);
      if (typeof chrome === "undefined" || !chrome.tabs?.get || !chrome.tabs?.update) return;
      if (!this.trackedTabs.has(tabId)) return;
      const history = this.histories.get(tabId);
      if (!history || history.navAttemptSeq !== attemptSeq || !history.pendingNavLoaderPending) {
        return;
      }
      void chrome.tabs
        .get(tabId)
        .then(async (tab) => {
          if (!this.trackedTabs.has(tabId)) return;
          const current = this.histories.get(tabId);
          if (
            !current ||
            current.navAttemptSeq !== attemptSeq ||
            !current.pendingNavLoaderPending
          ) {
            return;
          }
          const observedUrl = tab?.url ?? "";
          const pendingUrl = (tab as { pendingUrl?: string } | null)?.pendingUrl ?? "";
          // Firefox occasionally finishes navigating without delivering webNavigation.onCommitted.
          if (tab?.status === "complete" && urlsMatchNavigationTarget(observedUrl, url)) {
            this.synthesizeCompletedNavigation(tabId, current, observedUrl, tab.title ?? "", false);
            return;
          }
          // Newly created Agent Window tabs on Firefox can drop the very first `tabs.update`
          // while initial `about:blank` bootstrapping settles; re-issue once if still blank.
          if (isBlankUrl(observedUrl) && isBlankUrl(pendingUrl)) {
            await chrome.tabs.update(tabId, { url }).catch(() => {});
          }
          this.scheduleBlankNavigateRetry(tabId, url, attemptSeq, retryIndex + 1);
        })
        .catch(() => {});
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.retryTimers.set(tabId, timer);
  }

  currentLoaderId(tabId: number): string {
    const h = this.histories.get(tabId);
    return `ff-loader-${tabId}-${h?.loaderSeq ?? 1}`;
  }

  async setLifecycleEventsEnabled(tabId: number, enabled: boolean): Promise<void> {
    this.trackTab(tabId);
    if (!enabled) return;
    const h = this.ensureHistory(tabId);
    let phases = [...h.recordedLifecycles];
    if (
      !phases.includes("load") &&
      !h.pendingNavLoaderPending &&
      !h.pendingHistoryNav &&
      typeof chrome !== "undefined" &&
      chrome.tabs?.get
    ) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.status === "complete") {
        phases = ["commit", "DOMContentLoaded", "load", "networkIdle"];
        h.recordedLifecycles = [...phases];
      }
    }
    if (phases.length === 0) return;
    const loaderId = this.currentLoaderId(tabId);
    const timestamp = Date.now() / 1000;
    queueMicrotask(() => {
      if (!this.trackedTabs.has(tabId)) return;
      if (this.currentLoaderId(tabId) !== loaderId) return;
      for (const name of phases) {
        this.emitEvent(tabId, "Page.lifecycleEvent", {
          frameId: "0",
          loaderId,
          name,
          timestamp,
        });
      }
    });
  }

  async navigate(tabId: number, url: string): Promise<{ frameId: string; loaderId?: string }> {
    this.trackTab(tabId);
    const history = this.ensureHistory(tabId);
    const currentUrl =
      history.entries[history.currentIndex]?.url ??
      (await chrome.tabs.get(tabId).catch(() => null))?.url;
    if (isSameDocumentHashUrl(currentUrl, url)) {
      await chrome.tabs.update(tabId, { url });
      return { frameId: "0" };
    }
    this.clearRetryTimer(tabId);
    this.clearCompletionTimer(tabId);
    history.navAttemptSeq += 1;
    const attemptSeq = history.navAttemptSeq;
    history.loaderSeq += 1;
    history.pendingNavLoaderPending = true;
    history.pendingNavUrl = url;
    history.committedUrl = undefined;
    history.committedLoaderSeq = undefined;
    history.recordedLifecycles = [];
    history.pendingHistoryNav = false;
    const loaderId = this.currentLoaderId(tabId);
    await chrome.tabs.update(tabId, { url });
    if (
      this.trackedTabs.has(tabId) &&
      history.navAttemptSeq === attemptSeq &&
      history.pendingNavLoaderPending
    ) {
      this.scheduleBlankNavigateRetry(tabId, url, attemptSeq);
    }
    return { frameId: "0", loaderId };
  }

  async reload(tabId: number, ignoreCache = false): Promise<void> {
    this.trackTab(tabId);
    const history = this.ensureHistory(tabId);
    this.clearRetryTimer(tabId);
    this.clearCompletionTimer(tabId);
    history.navAttemptSeq += 1;
    history.loaderSeq += 1;
    history.pendingNavLoaderPending = true;
    history.pendingNavUrl = history.entries[history.currentIndex]?.url;
    history.committedUrl = undefined;
    history.committedLoaderSeq = undefined;
    history.recordedLifecycles = [];
    history.pendingHistoryNav = false;
    await chrome.tabs.reload(tabId, { bypassCache: ignoreCache });
  }

  async getNavigationHistory(
    tabId: number,
  ): Promise<{ currentIndex: number; entries: HistoryEntry[] }> {
    const history = this.ensureHistory(tabId);
    if (history.entries.length === 0) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.url) {
        this.recordHistory(tabId, tab.url, tab.title ?? "");
      }
    }
    return {
      currentIndex: Math.max(0, history.currentIndex),
      entries: [...history.entries],
    };
  }

  async navigateToHistoryEntry(tabId: number, entryId: number): Promise<void> {
    const history = this.ensureHistory(tabId);
    const targetIndex = history.entries.findIndex((e) => e.id === entryId);
    if (targetIndex < 0) {
      throw new Error(`Navigation history entry ${entryId} not found`);
    }
    const delta = targetIndex - history.currentIndex;
    const previousUrl = history.entries[history.currentIndex]?.url;
    const targetEntry = history.entries[targetIndex]!;
    this.clearRetryTimer(tabId);
    this.clearCompletionTimer(tabId);
    history.navAttemptSeq += 1;
    const attemptSeq = history.navAttemptSeq;
    if (delta === -1) {
      history.currentIndex = targetIndex;
      // Do not bump `loaderSeq` or clear `recordedLifecycles` up front: a same-document
      // SPA `pushState` back traversal fires `onHistoryStateUpdated` and reuses the
      // existing `loaderId` when `Page.setLifecycleEventsEnabled` replays `load`.
      // Cross-document / BFCache traversals clear lifecycles via `onCommitted` or
      // `tabs.onUpdated` using `pendingHistoryNav`.
      history.pendingHistoryNav = true;
      history.pendingNavLoaderPending = false;
      history.pendingNavUrl = undefined;
      history.committedUrl = undefined;
      history.committedLoaderSeq = undefined;
      await chrome.tabs.goBack(tabId);
      if (
        this.trackedTabs.has(tabId) &&
        history.pendingHistoryNav &&
        history.navAttemptSeq === attemptSeq
      ) {
        this.scheduleHistoryCompletionWatchdog(tabId, targetEntry.url, previousUrl, attemptSeq);
      }
      return;
    }
    if (delta === 1) {
      history.currentIndex = targetIndex;
      history.pendingHistoryNav = true;
      history.pendingNavLoaderPending = false;
      history.pendingNavUrl = undefined;
      history.committedUrl = undefined;
      history.committedLoaderSeq = undefined;
      await chrome.tabs.goForward(tabId);
      if (
        this.trackedTabs.has(tabId) &&
        history.pendingHistoryNav &&
        history.navAttemptSeq === attemptSeq
      ) {
        this.scheduleHistoryCompletionWatchdog(tabId, targetEntry.url, previousUrl, attemptSeq);
      }
      return;
    }
    const entry = targetEntry;
    const currentUrl = previousUrl;
    history.currentIndex = targetIndex;
    if (!isSameDocumentHashUrl(currentUrl, entry.url)) {
      history.loaderSeq += 1;
      history.pendingNavLoaderPending = true;
      history.pendingNavUrl = entry.url;
      history.recordedLifecycles = [];
    } else {
      history.pendingNavLoaderPending = false;
      history.pendingNavUrl = undefined;
    }
    history.pendingHistoryNav = false;
    await chrome.tabs.update(tabId, { url: entry.url });
  }

  private ensureHistory(tabId: number): TabHistory {
    let h = this.histories.get(tabId);
    if (!h) {
      h = {
        entries: [],
        currentIndex: -1,
        nextId: 1,
        loaderSeq: 1,
        recordedLifecycles: [],
        pendingHistoryNav: false,
        pendingNavLoaderPending: false,
        navAttemptSeq: 0,
      };
      this.histories.set(tabId, h);
    }
    return h;
  }

  private recordLifecycle(tabId: number, name: string): void {
    const h = this.ensureHistory(tabId);
    if (!h.recordedLifecycles.includes(name)) {
      h.recordedLifecycles.push(name);
    }
  }

  private recordHistory(tabId: number, url: string, title = ""): void {
    const h = this.ensureHistory(tabId);
    const current = h.entries[h.currentIndex];
    if (current?.url === url) {
      if (title) current.title = title;
      return;
    }
    // Truncate forward stack if navigating after going back.
    if (h.currentIndex < h.entries.length - 1) {
      h.entries.splice(h.currentIndex + 1);
    }
    h.entries.push({
      id: h.nextId++,
      url,
      userTypedURL: url,
      title,
      transitionType: "link",
    });
    if (h.entries.length > 50) {
      h.entries.shift();
    }
    h.currentIndex = h.entries.length - 1;
  }

  private attachListeners(): void {
    if (this.attached || typeof chrome === "undefined" || !chrome.webNavigation) return;
    this.attached = true;

    chrome.webNavigation.onCommitted.addListener((details) => {
      if (!this.trackedTabs.has(details.tabId)) return;
      if (details.frameId === 0) {
        const history = this.ensureHistory(details.tabId);
        // Ignore a late initial `about:blank` commit while a non-blank `navigate(url)`
        // is still in flight so we don't consume its pre-allocated loaderId or retry watchdog.
        if (
          history.pendingNavLoaderPending &&
          history.pendingNavUrl &&
          !isBlankUrl(history.pendingNavUrl) &&
          isBlankUrl(details.url)
        ) {
          return;
        }
        this.clearRetryTimer(details.tabId);
        this.clearCompletionTimer(details.tabId);
        history.pendingHistoryNav = false;
        history.navAttemptSeq += 1;
        if (history.pendingNavLoaderPending) {
          history.pendingNavLoaderPending = false;
        } else {
          history.loaderSeq += 1;
        }
        history.pendingNavUrl = undefined;
        history.committedUrl = details.url;
        history.committedLoaderSeq = history.loaderSeq;
        history.recordedLifecycles = ["commit"];
        this.recordHistory(details.tabId, details.url);
      } else {
        this.hooks.onChildFrameCommitted?.(details.tabId, details.frameId);
      }
      this.hooks.onDocumentCommitted?.(details.tabId, details.frameId, details.url);
      const loaderId = this.currentLoaderId(details.tabId);
      const parentFrameId = (details as { parentFrameId?: number }).parentFrameId;
      this.emitEvent(details.tabId, "Page.frameNavigated", {
        frame: {
          id: String(details.frameId),
          ...(typeof parentFrameId === "number" && parentFrameId >= 0
            ? { parentId: String(parentFrameId) }
            : {}),
          loaderId,
          url: details.url,
        },
      });
      this.emitEvent(details.tabId, "Page.lifecycleEvent", {
        frameId: String(details.frameId),
        loaderId,
        name: "commit",
        timestamp: details.timeStamp / 1000,
      });
      if (details.frameId === 0) {
        const history = this.ensureHistory(details.tabId);
        this.scheduleCommittedCompletionWatchdog(
          details.tabId,
          details.url,
          history.loaderSeq,
          history.navAttemptSeq,
        );
      }
    });

    chrome.webNavigation.onDOMContentLoaded.addListener((details) => {
      if (!this.trackedTabs.has(details.tabId)) return;
      if (details.frameId === 0) this.recordLifecycle(details.tabId, "DOMContentLoaded");
      this.emitEvent(details.tabId, "Page.lifecycleEvent", {
        frameId: String(details.frameId),
        loaderId: this.currentLoaderId(details.tabId),
        name: "DOMContentLoaded",
        timestamp: details.timeStamp / 1000,
      });
    });

    chrome.webNavigation.onCompleted.addListener((details) => {
      if (!this.trackedTabs.has(details.tabId)) return;
      const loaderId = this.currentLoaderId(details.tabId);
      if (details.frameId === 0) {
        this.clearCompletionTimer(details.tabId);
        this.recordLifecycle(details.tabId, "load");
        this.recordLifecycle(details.tabId, "networkIdle");
      }
      this.emitEvent(details.tabId, "Page.lifecycleEvent", {
        frameId: String(details.frameId),
        loaderId,
        name: "load",
        timestamp: details.timeStamp / 1000,
      });
      if (details.frameId === 0) {
        this.emitEvent(details.tabId, "Page.loadEventFired", {
          timestamp: details.timeStamp / 1000,
        });
      }
    });

    const onSameDoc = (details: { tabId: number; frameId: number; url: string }) => {
      if (!this.trackedTabs.has(details.tabId)) return;
      if (details.frameId === 0) {
        const history = this.ensureHistory(details.tabId);
        this.clearCompletionTimer(details.tabId);
        history.pendingHistoryNav = false;
        history.committedUrl = details.url;
        history.committedLoaderSeq = history.loaderSeq;
        this.recordHistory(details.tabId, details.url);
        this.hooks.onRouteChanged?.(details.tabId, details.url);
        if (!history.recordedLifecycles.includes("load")) {
          this.scheduleCommittedCompletionWatchdog(
            details.tabId,
            details.url,
            history.loaderSeq,
            history.navAttemptSeq,
          );
        }
      }
      this.emitEvent(details.tabId, "Page.navigatedWithinDocument", {
        frameId: String(details.frameId),
        url: details.url,
      });
    };

    chrome.webNavigation.onHistoryStateUpdated.addListener(onSameDoc);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDoc);

    // Firefox BFCache back/forward restorations (and occasional slow-subresource
    // navigations) can transition `tab.status` to `"complete"` without firing
    // `webNavigation.onCommitted` / `webNavigation.onCompleted` for the root frame.
    // Synthesize the missing root navigation & load lifecycle once so `navigate` /
    // `goBack` does not stall until timeout while keeping same-document SPA
    // `pushState` traversals on their existing `loaderId`.
    chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
      if (!this.trackedTabs.has(tabId)) return;
      const history = this.ensureHistory(tabId);
      if (changeInfo.status === "loading") {
        // Firefox often delivers `tabs.onUpdated({ status: "loading" })` AFTER
        // `webNavigation.onCommitted` (or even `onDOMContentLoaded`) for the same
        // committed document. Keep `recordedLifecycles` intact for that in-flight
        // commit so a subsequent `tabs.onUpdated({ status: "complete" })` is not
        // dropped as uncommitted.
        const loadingUrl = changeInfo.url ?? tab?.url;
        const sameCommittedLoad =
          history.committedLoaderSeq === history.loaderSeq &&
          !history.recordedLifecycles.includes("load") &&
          history.committedUrl !== undefined &&
          (loadingUrl === undefined || urlsMatchNavigationTarget(loadingUrl, history.committedUrl));
        if (!sameCommittedLoad) {
          history.recordedLifecycles = [];
        }
        return;
      }
      if (changeInfo.status !== "complete") return;
      const wasPendingHistoryNav = history.pendingHistoryNav;
      if (!wasPendingHistoryNav && history.recordedLifecycles.includes("load")) return;
      const targetUrl =
        changeInfo.url ?? tab?.url ?? history.entries[history.currentIndex]?.url ?? "";
      if (wasPendingHistoryNav) {
        this.synthesizeCompletedNavigation(tabId, history, targetUrl, tab?.title ?? "", true);
        return;
      }
      const matchesCurrentCommit =
        history.committedLoaderSeq === history.loaderSeq &&
        history.committedUrl !== undefined &&
        urlsMatchNavigationTarget(targetUrl, history.committedUrl);
      if (!history.recordedLifecycles.includes("commit") && !matchesCurrentCommit) {
        // Never resolve a pending navigation from an initial `about:blank` completion.
        // Only synthesize if the tab actually completed on the requested non-blank URL
        // without delivering `webNavigation.onCommitted`.
        if (
          history.pendingNavLoaderPending &&
          urlsMatchNavigationTarget(targetUrl, history.pendingNavUrl)
        ) {
          this.synthesizeCompletedNavigation(tabId, history, targetUrl, tab?.title ?? "", false);
        }
        return;
      }
      this.emitCommittedCompletion(tabId, history, targetUrl, tab?.title ?? "");
    });
  }
}

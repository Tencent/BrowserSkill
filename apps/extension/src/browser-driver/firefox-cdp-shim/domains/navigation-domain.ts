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
}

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
    this.trackedTabs.delete(tabId);
    this.histories.delete(tabId);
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
    if (phases.length === 0 && typeof chrome !== "undefined" && chrome.tabs?.get) {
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
    history.loaderSeq += 1;
    history.recordedLifecycles = [];
    await chrome.tabs.update(tabId, { url });
    return { frameId: "0", loaderId: this.currentLoaderId(tabId) };
  }

  async reload(tabId: number, ignoreCache = false): Promise<void> {
    this.trackTab(tabId);
    const history = this.ensureHistory(tabId);
    history.loaderSeq += 1;
    history.recordedLifecycles = [];
    await chrome.tabs.reload(tabId, { bypassCache: ignoreCache });
  }

  async getNavigationHistory(tabId: number): Promise<{ currentIndex: number; entries: HistoryEntry[] }> {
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
    if (delta === -1) {
      history.currentIndex = targetIndex;
      await chrome.tabs.goBack(tabId);
      return;
    }
    if (delta === 1) {
      history.currentIndex = targetIndex;
      await chrome.tabs.goForward(tabId);
      return;
    }
    const entry = history.entries[targetIndex]!;
    history.currentIndex = targetIndex;
    await chrome.tabs.update(tabId, { url: entry.url });
  }

  private ensureHistory(tabId: number): TabHistory {
    let h = this.histories.get(tabId);
    if (!h) {
      h = { entries: [], currentIndex: -1, nextId: 1, loaderSeq: 1, recordedLifecycles: [] };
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
        history.loaderSeq += 1;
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
        this.recordHistory(details.tabId, details.url);
        this.hooks.onRouteChanged?.(details.tabId, details.url);
      }
      this.emitEvent(details.tabId, "Page.navigatedWithinDocument", {
        frameId: String(details.frameId),
        url: details.url,
      });
    };

    chrome.webNavigation.onHistoryStateUpdated.addListener(onSameDoc);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDoc);
  }
}

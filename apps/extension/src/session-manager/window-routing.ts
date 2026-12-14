import { isAgentControlledTab, type SessionContext, type SessionManager } from "./manager";
import { hasPendingTabCreation, waitForTabCreation } from "./tab-creation";

// Allow Chrome's navigation-target event to accompany its tab-created event.
// Explicit tool creations also have a completion barrier; this delay is never
// used to infer ownership or authorize an agent to operate a page.
const SOURCE_SETTLE_MS = 100;
const RETRY_DELAYS = [250, 1000, 3000];

const CHROMIUM_NEW_TAB_PROTOCOLS = new Set([
  "chrome:",
  "edge:",
  "brave:",
  "vivaldi:",
  "opera:",
  "browser:",
]);
const CHROMIUM_NEW_TAB_HOSTS = new Set([
  "newtab",
  "new-tab-page",
  "new-tab-page-third-party",
  "startpage",
]);

/** Whether `rawUrl` is a browser New Tab page opened via user UI (`+` / Ctrl+T). */
export function isBrowserNewTabUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "about:") {
    const page = parsed.pathname.toLowerCase();
    return page === "newtab" || page === "home" || page === "privatebrowsing";
  }
  if (!CHROMIUM_NEW_TAB_PROTOCOLS.has(protocol)) return false;
  const host = parsed.hostname.toLowerCase();
  if (CHROMIUM_NEW_TAB_HOSTS.has(host)) return true;
  const pathname = parsed.pathname.toLowerCase();
  return (
    host === "vivaldi-webui" && (pathname === "/startpage" || pathname.startsWith("/startpage/"))
  );
}

type TabArrival = Pick<chrome.tabs.Tab, "id" | "windowId" | "url" | "pendingUrl">;

function isUserNewTab(tab: TabArrival): boolean {
  return isBrowserNewTabUrl(tab.pendingUrl) || isBrowserNewTabUrl(tab.url);
}

function isRealDestinationUrl(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  return trimmed.toLowerCase() !== "about:blank";
}

function hasNonBootstrapUrl(tab: TabArrival): boolean {
  return isRealDestinationUrl(tab.pendingUrl) || isRealDestinationUrl(tab.url);
}

type RoutingApi = Pick<typeof chrome, "tabs" | "windows" | "webNavigation">;
type RouteOutcome = "done" | "deferred";
// A tool creation may still claim the source. Keep its identity through the
// creation barrier so that same-window descendants get the same decision.
interface UserOrigin {
  tabId: number;
  assisted: boolean;
}

interface Candidate {
  task: SessionContext;
  attempt: number;
  sawNonNewTabUrl: boolean;
  origin?: UserOrigin;
  deferred?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Keep unrelated external links out of live task windows while retaining user-opened tabs. */
export class AgentWindowRouting {
  private readonly candidates = new Map<number, Candidate>();
  private readonly tabWindows = new Map<number, number>();
  private readonly pageSourceWindows = new Map<number, number>();
  // Ordinary help/recording tabs can be local defaults during assistance only.
  private readonly assistedTabs = new Map<number, SessionContext>();
  private readonly userWindows: number[] = [];
  private readonly scanned = new WeakSet<SessionContext>();
  private focusedWindow = -1;
  private focusRevision = 0;
  private disposed = false;
  private mutations: Promise<void> = Promise.resolve();

  constructor(
    private readonly manager: SessionManager,
    private readonly api: RoutingApi = chrome,
    private readonly userControlled: (sessionId: string) => boolean = () => false,
    private readonly userHeld: (sessionId: string) => boolean = () => false,
  ) {
    api.tabs.onCreated.addListener(this.created);
    api.tabs.onAttached.addListener(this.attached);
    api.tabs.onUpdated.addListener(this.updated);
    api.tabs.onRemoved.addListener(this.forget);
    api.tabs.onDetached.addListener(this.forget);
    api.tabs.onReplaced?.addListener(this.replaced);
    api.webNavigation.onCreatedNavigationTarget.addListener(this.navigationTarget);
    api.windows.onFocusChanged.addListener(this.focusChanged);
    api.windows.onRemoved.addListener(this.windowRemoved);
    const revision = this.focusRevision;
    void api.windows
      .getAll({ windowTypes: ["normal"] })
      .then((windows) => {
        if (this.disposed) return;
        for (const window of windows) {
          if (window.id !== undefined && !this.manager.findByWindowId(window.id))
            this.userWindows.push(window.id);
        }
        // A live focus event is newer than this asynchronous startup snapshot.
        if (revision === this.focusRevision) {
          const focused = windows.find((window) => window.focused);
          if (focused?.id !== undefined) this.focusChanged(focused.id);
        }
      })
      .catch((error) => console.debug("[bsk] window routing initialization failed", error));
  }

  /** Startup events can precede registration of the new session's window. */
  sync(): void {
    for (const task of this.manager.list()) {
      if (this.scanned.has(task)) continue;
      this.scanned.add(task);
      void this.api.tabs
        .query({ windowId: task.agentWindowId })
        .then((tabs) => {
          for (const tab of tabs) this.created(tab);
        })
        .catch(() => {});
    }
    for (const [id, candidate] of this.candidates) {
      if (!this.live(candidate.task)) this.forget(id);
    }
    this.resumeDeferred();
  }

  /** Called on control changes, including a hand-back with no more tab events. */
  resumeDeferred(): void {
    for (const [id, task] of this.assistedTabs) {
      if (this.manager.get(task.sessionId) !== task) this.assistedTabs.delete(id);
      else if (!this.userControlled(task.sessionId)) this.retainUserTab(task, id);
    }
    for (const [id, candidate] of this.candidates) {
      if (candidate.deferred && !this.suspendedByUser(candidate.task.sessionId)) {
        this.schedule(id, candidate, 0);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    const { tabs, windows, webNavigation } = this.api;
    tabs.onCreated.removeListener(this.created);
    tabs.onAttached.removeListener(this.attached);
    tabs.onUpdated.removeListener(this.updated);
    tabs.onRemoved.removeListener(this.forget);
    tabs.onDetached.removeListener(this.forget);
    tabs.onReplaced?.removeListener(this.replaced);
    webNavigation.onCreatedNavigationTarget.removeListener(this.navigationTarget);
    windows.onFocusChanged.removeListener(this.focusChanged);
    windows.onRemoved.removeListener(this.windowRemoved);
    for (const id of this.candidates.keys()) this.forget(id);
    for (const task of this.manager.list()) {
      task.pendingRoutingTabs?.clear();
      task.userAddedTabs?.clear();
    }
    this.tabWindows.clear();
    this.pageSourceWindows.clear();
    this.assistedTabs.clear();
  }

  private live(task: SessionContext): boolean {
    return (
      !this.disposed &&
      this.manager.get(task.sessionId) === task &&
      !this.manager.isWindowCloseExpected(task)
    );
  }

  private claimed(task: SessionContext, id: number): boolean {
    return isAgentControlledTab(task, id) || this.manager.findBorrowingSession(id, null) !== null;
  }

  private suspendedByUser(sessionId: string): boolean {
    return this.userControlled(sessionId) || this.userHeld(sessionId);
  }

  private retainUserTab(task: SessionContext, id: number, assisted = false): void {
    task.pendingRoutingTabs?.delete(id);
    this.clearCandidate(id);
    if (assisted && this.userControlled(task.sessionId)) {
      this.assistedTabs.set(id, task);
    } else {
      this.assistedTabs.delete(id);
      (task.userAddedTabs ??= new Set()).add(id);
    }
  }

  private enqueue(
    task: SessionContext,
    id: number,
    sawNonNewTabUrl: boolean,
    origin?: UserOrigin,
  ): void {
    const candidate: Candidate = { task, attempt: 0, sawNonNewTabUrl, origin };
    this.candidates.set(id, candidate);
    (task.pendingRoutingTabs ??= new Set()).add(id);
    this.schedule(id, candidate, origin ? 0 : SOURCE_SETTLE_MS);
  }

  private created = (tab: TabArrival): void => {
    const { id, windowId } = tab;
    if (this.disposed || id === undefined) return;
    // A navigation-target event can precede onCreated. Correct a provisional
    // source window before classifying a popup that opened in a different one.
    const previous = this.tabWindows.get(id);
    if (previous !== undefined && previous !== windowId) this.forget(id);
    this.tabWindows.set(id, windowId);
    const task = this.manager.findByWindowId(windowId);
    if (!task || !this.live(task) || task.userAddedTabs?.has(id) || this.claimed(task, id)) return;

    const existing = this.candidates.get(id);
    if (existing) {
      if (!existing.sawNonNewTabUrl && isUserNewTab(tab)) {
        if (!hasPendingTabCreation(task)) return this.retainUserTab(task, id);
        existing.origin ??= { tabId: id, assisted: false };
        existing.origin.assisted = false;
      } else if (hasNonBootstrapUrl(tab)) {
        existing.sawNonNewTabUrl = true;
      }
      if (existing.deferred && !this.suspendedByUser(task.sessionId))
        this.schedule(id, existing, 0);
      return;
    }

    if (this.assistedTabs.has(id)) {
      if (!this.userControlled(task.sessionId) || isUserNewTab(tab)) this.retainUserTab(task, id);
      return;
    }
    if (this.pageSourceWindows.get(id) === windowId) return;

    // An exhausted external move must not become a user arrival on a later update.
    const pending = task.pendingRoutingTabs?.has(id) ?? false;
    const userTab = !pending && (isUserNewTab(tab) || this.userHeld(task.sessionId));
    const assisted = !pending && !userTab && this.userControlled(task.sessionId);
    if ((userTab || assisted) && !hasPendingTabCreation(task)) {
      this.retainUserTab(task, id, assisted);
      return;
    }
    if (pending && this.suspendedByUser(task.sessionId)) return;
    this.enqueue(
      task,
      id,
      pending || hasNonBootstrapUrl(tab),
      userTab || assisted ? { tabId: id, assisted } : undefined,
    );
  };

  private attached = (id: number, info: chrome.tabs.TabAttachInfo): void => {
    // Capture the control state synchronously even if an unrelated tab_create
    // is pending. The lookup supplies URL evidence, never the arrival time.
    this.created({ id, windowId: info.newWindowId });
    void this.api.tabs
      .get(id)
      .then((tab) => {
        if (this.tabWindows.get(id) === info.newWindowId && tab.windowId === info.newWindowId)
          this.created(tab);
      })
      .catch(() => {});
  };

  private updated = (
    _id: number,
    _change: chrome.tabs.TabChangeInfo,
    tab: chrome.tabs.Tab,
  ): void => {
    this.created(tab);
  };

  private clearCandidate(id: number): void {
    clearTimeout(this.candidates.get(id)?.timer);
    this.candidates.delete(id);
  }

  /** Reconcile tab IDs across Chrome Memory Saver / prerender replacement. */
  handleTabReplaced(addedTabId: number, removedTabId: number): void {
    if (this.disposed || addedTabId === removedTabId) return;
    const windowId = this.tabWindows.get(removedTabId);
    if (windowId !== undefined) {
      this.tabWindows.delete(removedTabId);
      this.tabWindows.set(addedTabId, windowId);
    }
    const sourceWindowId = this.pageSourceWindows.get(removedTabId);
    if (sourceWindowId !== undefined) {
      this.pageSourceWindows.delete(removedTabId);
      this.pageSourceWindows.set(addedTabId, sourceWindowId);
    }
    const assisted = this.assistedTabs.get(removedTabId);
    if (assisted) {
      this.assistedTabs.delete(removedTabId);
      this.assistedTabs.set(addedTabId, assisted);
    }
    const previous = this.candidates.get(removedTabId);
    const task =
      previous?.task ?? this.manager.findByWindowId(this.tabWindows.get(addedTabId) ?? -1);
    if (!task) return;
    // Chrome can announce the new ID during a hold. Its provisional user
    // classification must not override an external arrival from before the hold.
    if (previous || task.pendingRoutingTabs?.has(removedTabId)) {
      task.userAddedTabs?.delete(addedTabId);
      this.assistedTabs.delete(addedTabId);
    }
    // Our listener can run before or after SessionManager.replaceTab. Transfer
    // both exclusions before retiring the old candidate in either order.
    if (task.userAddedTabs?.delete(removedTabId)) task.userAddedTabs.add(addedTabId);
    if (task.pendingRoutingTabs?.delete(removedTabId)) task.pendingRoutingTabs.add(addedTabId);
    if (previous) {
      this.clearCandidate(removedTabId);
      if (previous.origin?.tabId === removedTabId) previous.origin.tabId = addedTabId;
    }
    if (this.claimed(task, addedTabId) || task.userAddedTabs?.has(addedTabId) || assisted) {
      task.pendingRoutingTabs?.delete(addedTabId);
      this.clearCandidate(addedTabId);
    } else if (previous) {
      // A replacement need not fire onCreated or another update. Discard any
      // speculative classification of the new ID and continue the original job.
      this.clearCandidate(addedTabId);
      this.candidates.set(addedTabId, previous);
      this.schedule(addedTabId, previous, previous.origin ? 0 : SOURCE_SETTLE_MS);
    }
  }

  private replaced = (addedTabId: number, removedTabId: number): void => {
    this.handleTabReplaced(addedTabId, removedTabId);
  };

  private forget = (id: number): void => {
    const task =
      this.candidates.get(id)?.task ?? this.manager.findByWindowId(this.tabWindows.get(id) ?? -1);
    task?.pendingRoutingTabs?.delete(id);
    task?.userAddedTabs?.delete(id);
    this.assistedTabs.delete(id);
    this.clearCandidate(id);
    this.tabWindows.delete(id);
    this.pageSourceWindows.delete(id);
  };

  private navigationTarget = (
    details: chrome.webNavigation.WebNavigationSourceCallbackDetails,
  ): void => {
    // Chrome also gives native links openers. Only this event establishes
    // page provenance, which survives source closure without granting control.
    const { tabId, sourceTabId } = details;
    const windowId = this.tabWindows.get(sourceTabId);
    if (windowId === undefined) return;
    const targetWindow = this.tabWindows.get(tabId);
    if (targetWindow !== undefined && targetWindow !== windowId) return;
    this.pageSourceWindows.set(tabId, windowId);
    const task = this.manager.findByWindowId(windowId);
    if (!task || !this.live(task)) return;
    const source = this.candidates.get(sourceTabId)?.origin;
    if (
      !this.claimed(task, sourceTabId) &&
      !this.claimed(task, tabId) &&
      (task.userAddedTabs?.has(sourceTabId) || this.assistedTabs.has(sourceTabId) || source)
    ) {
      // A child can open before the parent's tool-creation barrier settles.
      // Keep the chain excluded until the root is known to be user- or agent-created.
      this.tabWindows.set(tabId, windowId);
      if (source) {
        this.clearCandidate(tabId);
        this.enqueue(task, tabId, true, source);
      } else {
        this.retainUserTab(task, tabId, this.assistedTabs.has(sourceTabId));
      }
      return;
    }
    task.pendingRoutingTabs?.delete(tabId);
  };

  private focusChanged = (id: number): void => {
    this.focusedWindow = id;
    const revision = ++this.focusRevision;
    if (id < 0 || this.manager.findByWindowId(id)) return;
    void this.api.windows
      .get(id)
      .then((window) => {
        if (
          this.disposed ||
          revision !== this.focusRevision ||
          window.type !== "normal" ||
          this.manager.findByWindowId(id)
        )
          return;
        this.windowRemoved(id);
        this.userWindows.unshift(id);
      })
      .catch(() => {});
  };

  private windowRemoved = (id: number): void => {
    for (
      let index = this.userWindows.indexOf(id);
      index !== -1;
      index = this.userWindows.indexOf(id)
    )
      this.userWindows.splice(index, 1);
  };

  private schedule(id: number, candidate: Candidate, delay: number): void {
    candidate.deferred = false;
    candidate.timer = setTimeout(() => {
      void waitForTabCreation(candidate.task).then(() => {
        // Serialize destination selection and moves, so concurrent external
        // links share a single replacement user window when all others closed.
        this.mutations = this.mutations.then(async () => {
          if (this.candidates.get(id) !== candidate) return;
          if (!this.live(candidate.task)) {
            this.forget(id);
            return;
          }
          try {
            const outcome = await this.route(id, candidate);
            if (this.candidates.get(id) !== candidate) return;
            if (outcome === "deferred") {
              // Keep the job and its exclusion, but do not poll during a hold.
              candidate.deferred = true;
              if (!this.suspendedByUser(candidate.task.sessionId)) this.schedule(id, candidate, 0);
              return;
            }
            this.clearCandidate(id);
            candidate.task.pendingRoutingTabs?.delete(id);
          } catch (error) {
            if (this.candidates.get(id) !== candidate) return;
            if (!this.live(candidate.task)) {
              this.forget(id);
              return;
            }
            const retry = RETRY_DELAYS[candidate.attempt++];
            if (retry !== undefined) this.schedule(id, candidate, retry);
            else {
              // Keep the unresolved tab excluded from default tool targeting
              // until it moves, closes, is claimed, or gets page provenance.
              this.clearCandidate(id);
              console.warn("[bsk] could not return unrelated tab to a user window", id, error);
            }
          }
        });
      });
    }, delay);
  }

  private shouldKeep(id: number, candidate: Candidate, tab: chrome.tabs.Tab): boolean {
    const { task, origin } = candidate;
    if (
      this.candidates.get(id) !== candidate ||
      tab.windowId !== task.agentWindowId ||
      !this.live(task) ||
      this.claimed(task, id)
    )
      return true;
    if (origin && !this.claimed(task, origin.tabId)) {
      this.retainUserTab(task, id, origin.assisted && !isUserNewTab(tab));
      return true;
    }
    if (this.pageSourceWindows.get(id) === task.agentWindowId) return true;
    if (!candidate.sawNonNewTabUrl && isUserNewTab(tab)) {
      this.retainUserTab(task, id);
      return true;
    }
    return false;
  }

  private async route(id: number, candidate: Candidate): Promise<RouteOutcome> {
    const { task } = candidate;
    const tab = await this.api.tabs.get(id).catch(() => undefined);
    if (!tab || this.shouldKeep(id, candidate, tab)) return "done";
    if (this.suspendedByUser(task.sessionId)) return "deferred";

    const windowSnapshotRevision = this.focusRevision;
    const windows = await this.api.windows.getAll({ windowTypes: ["normal"] });
    const available = windows.filter(
      (window) =>
        window.id !== undefined &&
        window.incognito === tab.incognito &&
        !this.manager.findByWindowId(window.id),
    );
    const destination =
      this.userWindows
        .map((windowId) => available.find((window) => window.id === windowId))
        .find((window) => window !== undefined) ??
      available.find((window) => window.focused) ??
      available[0];
    // Recheck after lookups: the user can move the tab or a borrow can begin.
    const current = await this.api.tabs.get(id).catch(() => undefined);
    if (!current || this.shouldKeep(id, candidate, current)) return "done";
    if (this.suspendedByUser(task.sessionId)) return "deferred";

    const focusRevision = this.focusRevision;
    // X11 can report WINDOW_ID_NONE during a transition that leaves the task focused.
    const taskFocused =
      this.focusedWindow === task.agentWindowId ||
      (this.focusedWindow === -1 &&
        focusRevision === windowSnapshotRevision &&
        windows.some((window) => window.id === task.agentWindowId && window.focused));
    const show = current.active && taskFocused;
    let destinationId = destination?.id;
    if (destinationId !== undefined) {
      await this.api.tabs.move(id, { windowId: destinationId, index: -1 });
    } else {
      const created = await this.api.windows.create({
        tabId: id,
        type: "normal",
        focused: false,
        ...(current.incognito ? { incognito: true } : {}),
      });
      destinationId = created?.id;
      if (destinationId !== undefined) this.userWindows.push(destinationId);
    }
    // Moving a background tab must not activate Chrome or switch user tabs.
    // If the user is viewing the external link, follow it unless they have
    // already switched to another window/application during the move.
    if (
      show &&
      destinationId !== undefined &&
      !this.disposed &&
      focusRevision === this.focusRevision
    ) {
      await this.api.tabs.update(id, { active: true });
      if (focusRevision === this.focusRevision)
        await this.api.windows.update(destinationId, { focused: true });
    }
    return "done";
  }
}

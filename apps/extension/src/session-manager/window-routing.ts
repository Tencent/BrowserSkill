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

function isUserNewTab(tab: chrome.tabs.Tab): boolean {
  return isBrowserNewTabUrl(tab.pendingUrl) || isBrowserNewTabUrl(tab.url);
}

function isRealDestinationUrl(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  return trimmed.toLowerCase() !== "about:blank";
}

function hasNonBootstrapUrl(tab: chrome.tabs.Tab): boolean {
  return isRealDestinationUrl(tab.pendingUrl) || isRealDestinationUrl(tab.url);
}

type RoutingApi = Pick<typeof chrome, "tabs" | "windows" | "webNavigation">;
type RouteOutcome = "done" | "deferred";
interface Candidate {
  task: SessionContext;
  attempt: number;
  sawNonNewTabUrl: boolean;
  sawNewTabUrl: boolean;
  arrivedWhileUserHeld: boolean;
  arrivedWhileUserControlled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Keep unrelated external links out of live task windows while retaining user-opened tabs. */
export class AgentWindowRouting {
  private readonly candidates = new Map<number, Candidate>();
  private readonly tabWindows = new Map<number, number>();
  private readonly pageSourceWindows = new Map<number, number>();
  private readonly userRetainedWindows = new Map<number, number>();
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
    this.userRetainedWindows.clear();
  }

  private live(task: SessionContext): boolean {
    return (
      !this.disposed &&
      this.manager.get(task.sessionId) === task &&
      !this.manager.isWindowCloseExpected(task)
    );
  }

  private permanentlyProtected(task: SessionContext, tabId: number): boolean {
    return (
      isAgentControlledTab(task, tabId) ||
      this.pageSourceWindows.get(tabId) === task.agentWindowId ||
      this.userRetainedWindows.get(tabId) === task.agentWindowId ||
      this.manager.findBorrowingSession(tabId, null) !== null
    );
  }

  private suspendedByUser(sessionId: string): boolean {
    return this.userControlled(sessionId) || this.userHeld(sessionId);
  }

  private retainUserTab(
    task: SessionContext,
    tabId: number,
    excludeFromImplicitTarget: boolean,
  ): void {
    this.userRetainedWindows.set(tabId, task.agentWindowId);
    task.pendingRoutingTabs?.delete(tabId);
    this.clearCandidate(tabId);
    if (excludeFromImplicitTarget) {
      (task.userAddedTabs ??= new Set()).add(tabId);
    }
  }

  private clearForeignRetention(tabId: number, actualWindowId: number): void {
    const retainedWindowId = this.userRetainedWindows.get(tabId);
    if (retainedWindowId !== undefined && retainedWindowId !== actualWindowId) {
      this.userRetainedWindows.delete(tabId);
      this.manager.findByWindowId(retainedWindowId)?.userAddedTabs?.delete(tabId);
    }
  }

  private created = (tab: chrome.tabs.Tab): void => {
    if (this.disposed || tab.id === undefined) return;
    // Track location even while human assistance suppresses routing, and
    // independently of whether an agent has permission to control this tab.
    this.tabWindows.set(tab.id, tab.windowId);
    this.clearForeignRetention(tab.id, tab.windowId);
    const task = this.manager.findByWindowId(tab.windowId);
    if (!task || !this.live(task)) return;

    const existing = this.candidates.get(tab.id);
    if (existing) {
      if (!existing.sawNonNewTabUrl && !isAgentControlledTab(task, tab.id) && isUserNewTab(tab)) {
        if (hasPendingTabCreation(task)) {
          existing.sawNewTabUrl = true;
        } else {
          this.retainUserTab(task, tab.id, true);
        }
      } else if (hasNonBootstrapUrl(tab) && !isUserNewTab(tab)) {
        existing.sawNonNewTabUrl = true;
      }
      return;
    }

    if (this.permanentlyProtected(task, tab.id)) {
      if (
        this.userRetainedWindows.get(tab.id) === task.agentWindowId &&
        !isAgentControlledTab(task, tab.id) &&
        isUserNewTab(tab)
      ) {
        (task.userAddedTabs ??= new Set()).add(tab.id);
      }
      return;
    }

    const alreadyPending = task.pendingRoutingTabs?.has(tab.id) ?? false;
    const newTab = !alreadyPending && isUserNewTab(tab);
    const held = !alreadyPending && this.userHeld(task.sessionId);
    const controlled = !alreadyPending && this.userControlled(task.sessionId);
    if (newTab || held || controlled) {
      if (hasPendingTabCreation(task)) {
        // Wait for an in-flight tool.tab_create to claim its own tab before
        // classifying this arrival as user-opened.
        const candidate: Candidate = {
          task,
          attempt: 0,
          sawNonNewTabUrl: !newTab && hasNonBootstrapUrl(tab),
          sawNewTabUrl: newTab,
          arrivedWhileUserHeld: held,
          arrivedWhileUserControlled: controlled,
        };
        this.candidates.set(tab.id, candidate);
        (task.pendingRoutingTabs ??= new Set()).add(tab.id);
        this.schedule(tab.id, candidate, 0);
        return;
      }
      this.retainUserTab(task, tab.id, newTab || held);
      return;
    }

    if (this.suspendedByUser(task.sessionId)) return;

    const candidate: Candidate = {
      task,
      attempt: 0,
      sawNonNewTabUrl: hasNonBootstrapUrl(tab),
      sawNewTabUrl: false,
      arrivedWhileUserHeld: false,
      arrivedWhileUserControlled: false,
    };
    this.candidates.set(tab.id, candidate);
    (task.pendingRoutingTabs ??= new Set()).add(tab.id);
    this.schedule(tab.id, candidate, SOURCE_SETTLE_MS);
  };

  private attached = (id: number, info: chrome.tabs.TabAttachInfo): void => {
    this.tabWindows.set(id, info.newWindowId);
    this.clearForeignRetention(id, info.newWindowId);
    const task = this.manager.findByWindowId(info.newWindowId);
    if (
      task &&
      this.live(task) &&
      !task.pendingRoutingTabs?.has(id) &&
      !isAgentControlledTab(task, id) &&
      this.manager.findBorrowingSession(id, null) === null &&
      !hasPendingTabCreation(task)
    ) {
      if (this.userHeld(task.sessionId)) {
        this.retainUserTab(task, id, true);
      } else if (this.userControlled(task.sessionId)) {
        this.retainUserTab(task, id, false);
      }
    }
    void this.api.tabs
      .get(id)
      .then((tab) => {
        if (this.tabWindows.get(id) === info.newWindowId) this.created(tab);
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
    const retainedWindowId = this.userRetainedWindows.get(removedTabId);
    if (retainedWindowId !== undefined) {
      this.userRetainedWindows.delete(removedTabId);
      this.userRetainedWindows.set(addedTabId, retainedWindowId);
      if (windowId === undefined) {
        this.tabWindows.set(addedTabId, retainedWindowId);
      }
    }
    const removedTask = this.candidates.get(removedTabId)?.task;
    removedTask?.pendingRoutingTabs?.delete(removedTabId);
    this.clearCandidate(removedTabId);
    const addedWindowId = this.tabWindows.get(addedTabId) ?? retainedWindowId;
    const addedTask =
      addedWindowId !== undefined ? this.manager.findByWindowId(addedWindowId) : null;
    if (addedTask?.userAddedTabs?.has(removedTabId)) {
      addedTask.userAddedTabs.add(addedTabId);
      addedTask.userAddedTabs.delete(removedTabId);
    }
    if (addedTask && this.permanentlyProtected(addedTask, addedTabId)) {
      addedTask.pendingRoutingTabs?.delete(addedTabId);
      this.clearCandidate(addedTabId);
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
    const retainedWindowId = this.userRetainedWindows.get(id);
    if (retainedWindowId !== undefined) {
      this.manager.findByWindowId(retainedWindowId)?.userAddedTabs?.delete(id);
    }
    this.clearCandidate(id);
    this.tabWindows.delete(id);
    this.pageSourceWindows.delete(id);
    this.userRetainedWindows.delete(id);
  };

  private navigationTarget = (
    details: chrome.webNavigation.WebNavigationSourceCallbackDetails,
  ): void => {
    // Snapshot provenance when Chrome reports it: the source can close or
    // move before routing runs. Neither a candidate nor control permission is
    // required, so multi-level popups opened during human assistance survive.
    // Chrome assigns openerTabId to native external links too; only this event
    // establishes page provenance, without granting control or cleanup rights.
    const windowId = this.tabWindows.get(details.sourceTabId);
    if (windowId !== undefined) {
      this.pageSourceWindows.set(details.tabId, windowId);
      const task = this.manager.findByWindowId(windowId);
      task?.pendingRoutingTabs?.delete(details.tabId);
      const targetWindowId = this.tabWindows.get(details.tabId);
      if (
        task &&
        !isAgentControlledTab(task, details.sourceTabId) &&
        task.userAddedTabs?.has(details.sourceTabId) &&
        (targetWindowId === undefined || targetWindowId === windowId)
      ) {
        this.userRetainedWindows.set(details.tabId, windowId);
        task.userAddedTabs.add(details.tabId);
        this.clearCandidate(details.tabId);
      }
    }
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
            const outcome = await this.route(id, candidate.task);
            if (this.candidates.get(id) === candidate) {
              this.clearCandidate(id);
              if (outcome !== "deferred") {
                candidate.task.pendingRoutingTabs?.delete(id);
              }
            }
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

  private promoteCandidateIfUserTab(
    task: SessionContext,
    id: number,
    tab: chrome.tabs.Tab,
  ): boolean {
    const candidate = this.candidates.get(id);
    if (!candidate) return false;
    const isNewTab = candidate.sawNewTabUrl || (!candidate.sawNonNewTabUrl && isUserNewTab(tab));
    if (isNewTab || candidate.arrivedWhileUserHeld || candidate.arrivedWhileUserControlled) {
      this.retainUserTab(task, id, isNewTab || candidate.arrivedWhileUserHeld);
      return true;
    }
    return false;
  }

  private async route(id: number, task: SessionContext): Promise<RouteOutcome> {
    const tab = await this.api.tabs.get(id).catch(() => undefined);
    if (
      !tab ||
      tab.windowId !== task.agentWindowId ||
      !this.live(task) ||
      this.permanentlyProtected(task, id)
    )
      return "done";
    if (this.promoteCandidateIfUserTab(task, id, tab)) return "done";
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
    if (
      !current ||
      current.windowId !== task.agentWindowId ||
      !this.live(task) ||
      this.permanentlyProtected(task, id)
    )
      return "done";
    if (this.promoteCandidateIfUserTab(task, id, current)) return "done";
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

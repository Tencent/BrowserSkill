import { type ControllerInfo, controllerColor } from "@/lib/controller-info";
import {
  AGENT_WINDOW_HOME,
  type AgentWindowApi,
  chromeAgentWindowApi,
  INCOGNITO_DISABLED_ERROR,
} from "./agent-window";
import {
  defaultOrphanAgentWindowLedger,
  type OrphanAgentWindowLedger,
  type OrphanWindowReapDeps,
  type OrphanWindowReapReport,
} from "./orphan-window-ledger";
import { RefStore } from "./ref-store";
import { type ReusableAgentWindowEntry, ReusableAgentWindowLedger } from "./reusable-window-ledger";

export interface SessionContext {
  controller?: ControllerInfo;
  /** Incognito sessions cannot borrow user tabs. Absent means a normal window. */
  incognito?: boolean;
  /** Remote connections retain dedicated windows, with explicit page ownership. */
  remote?: boolean;
  sessionId: string;
  agentWindowId: number;
  refStore: RefStore;
  /** Negotiated once per session; omitted clients retain strict observations. */
  controlPolicy?: "strict" | "target";
  borrowedTabs: Map<number, BorrowedTab>;
  /**
   * Tabs explicitly claimed by the agent because it created them. This
   * includes the Agent Window's home tab and tabs created by `tool.tab_create`.
   * Tabs opened through Chrome UI never enter this set.
   */
  agentCreatedTabs: Set<number>;
  /** Observed same-window popups: controllable, but preserved by session stop. */
  observedTabs?: Set<number>;
  /** Unclassified arrivals and failed external moves must not become implicit tool targets. */
  pendingRoutingTabs?: Set<number>;
  /** User-opened tabs retained in this Agent Window; excluded from implicit tool targeting. */
  userAddedTabs?: Set<number>;
  /** Temporary deselection tabs used to preserve Linux window focus during native pointer input. */
  temporaryInputTabs?: Set<number>;
  createdAtMs: number;
}

/** Whether this session has explicitly claimed control of `tabId`. */
export function isAgentControlledTab(ctx: SessionContext, tabId: number): boolean {
  return (
    ctx.agentCreatedTabs.has(tabId) ||
    ctx.borrowedTabs.has(tabId) ||
    (ctx.observedTabs?.has(tabId) ?? false)
  );
}

export interface BorrowedTabGroupMetadata {
  title?: string;
  color?: chrome.tabGroups.ColorEnum;
  collapsed?: boolean;
}

export interface BorrowedTab {
  tabId: number;
  originalWindowId: number;
  originalIndex: number;
  /** Left-hand neighbor tab ID in the original window at borrow time. */
  leftNeighborTabId?: number;
  /** Right-hand neighbor tab ID in the original window at borrow time. */
  rightNeighborTabId?: number;
  /** Ordered left-hand neighbor tab IDs (closest to farthest) in the original window. */
  leftNeighborTabIds?: number[];
  /** Ordered right-hand neighbor tab IDs (closest to farthest) in the original window. */
  rightNeighborTabIds?: number[];
  /** Original Chrome Tab Group ID (>= 0 when grouped). */
  originalGroupId?: number;
  /** Snapshot of the original Tab Group's properties for recreating single-tab groups. */
  originalGroup?: BorrowedTabGroupMetadata;
  /** Whether the tab was pinned in the original window before borrowing. */
  originalPinned?: boolean;
  /** True when borrowed in place from this session's reused Agent Window. */
  inPlace?: boolean;
}

export interface BorrowReservation {
  release(): void;
  commit(entry: BorrowedTab): void;
}

export interface SessionManagerOptions {
  remote?: () => boolean;
  agentWindow?: AgentWindowApi;
  orphanLedger?: OrphanAgentWindowLedger;
  reusableLedger?: ReusableAgentWindowLedger;
  now?: () => number;
}

/** Options for starting a session's Agent Window. */
export interface SessionStartOptions {
  controller?: ControllerInfo;
  /** Use Chrome's shared incognito browsing session. */
  incognito?: boolean;
  /** Optional Agent Window outer size in CSS pixels. */
  size?: { width: number; height: number };
  /** Background by default; true explicitly opens the window in front. */
  focused?: boolean;
  /** Start background Agent Windows minimized when unfocused. */
  minimized?: boolean;
  /** Reuse an idle released Agent Window matching the requested incognito mode. */
  reuseAgentWindow?: boolean;
  /** Cancellation for the transactional Agent Window startup sequence. */
  signal?: AbortSignal;
}

export class SessionStartCleanupError extends Error {
  readonly windowId: number;
  readonly startupError: unknown;
  readonly cleanupError: unknown;

  constructor(windowId: number, startupError: unknown, cleanupError: unknown) {
    const startupMessage =
      startupError instanceof Error ? startupError.message : String(startupError);
    const cleanupMessage =
      cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    super(
      `session_start failed (${startupMessage}) and cleanup of Agent Window ${windowId} failed: ${cleanupMessage}`,
    );
    this.name = "SessionStartCleanupError";
    this.windowId = windowId;
    this.startupError = startupError;
    this.cleanupError = cleanupError;
  }
}

function sessionStartAbortError(): Error {
  const error = new Error("session_start aborted");
  error.name = "AbortError";
  return error;
}

function throwIfSessionStartAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw sessionStartAbortError();
}

/**
 * Owner of all live agent sessions inside the extension.
 *
 * The daemon side has its own `SessionRegistry`; this class is the
 * extension-side mirror that holds the per-session Agent Window id,
 * ref-store, and borrowed-tab table. Tool implementations (M6+) read
 * from here to map a `session_id` back to "which Chrome window /
 * which ref / which borrowed tab".
 *
 * Designed to be unit-testable: chrome.* is injected via `AgentWindowApi`
 * so vitest never touches a real `chrome.windows` object.
 */
function createLedgerBackedTabSet(onMutated: () => void): Set<number> {
  const set = new Set<number>();
  Object.defineProperties(set, {
    add: {
      configurable: true,
      writable: true,
      enumerable: false,
      value(tabId: number) {
        const had = Set.prototype.has.call(set, tabId);
        Set.prototype.add.call(set, tabId);
        if (!had) onMutated();
        return set;
      },
    },
    delete: {
      configurable: true,
      writable: true,
      enumerable: false,
      value(tabId: number) {
        const deleted = Set.prototype.delete.call(set, tabId);
        if (deleted) onMutated();
        return deleted;
      },
    },
    clear: {
      configurable: true,
      writable: true,
      enumerable: false,
      value() {
        if (set.size === 0) return;
        Set.prototype.clear.call(set);
        onMutated();
      },
    },
  });
  return set;
}

function createLedgerBackedBorrowedMap(onMutated: () => void): Map<number, BorrowedTab> {
  const map = new Map<number, BorrowedTab>();
  Object.defineProperties(map, {
    set: {
      configurable: true,
      writable: true,
      enumerable: false,
      value(tabId: number, entry: BorrowedTab) {
        Map.prototype.set.call(map, tabId, entry);
        onMutated();
        return map;
      },
    },
    delete: {
      configurable: true,
      writable: true,
      enumerable: false,
      value(tabId: number) {
        const deleted = Map.prototype.delete.call(map, tabId);
        if (deleted) onMutated();
        return deleted;
      },
    },
    clear: {
      configurable: true,
      writable: true,
      enumerable: false,
      value() {
        if (map.size === 0) return;
        Map.prototype.clear.call(map);
        onMutated();
      },
    },
  });
  return map;
}

export class SessionManager {
  private readonly remote: () => boolean;
  private readonly sessions = new Map<string, SessionContext>();
  private readonly windowIndex = new Map<number, string>();
  private readonly activeAgentWindowIds = new Set<number>();
  private readonly borrowReservations = new Map<number, string>();
  private readonly stagedBorrowedTabs = new Map<string, Map<number, BorrowedTab>>();
  private readonly expectedWindowClosures = new WeakSet<SessionContext>();
  private readonly reusedWindows = new WeakSet<SessionContext>();
  private readonly windowFocusSeq = new Map<number, number>();
  private readonly initializingReusedWindowIds = new Set<number>();
  private readonly detachLedgerWatchers = new WeakMap<SessionContext, () => void>();
  private readonly agentWindow: AgentWindowApi;
  private readonly orphanLedger: OrphanAgentWindowLedger;
  private readonly reusableLedger: ReusableAgentWindowLedger;
  private readonly now: () => number;

  constructor(options: SessionManagerOptions = {}) {
    this.remote = options.remote ?? (() => false);
    this.agentWindow = options.agentWindow ?? chromeAgentWindowApi;
    this.orphanLedger = options.orphanLedger ?? defaultOrphanAgentWindowLedger;
    this.now = options.now ?? Date.now;
    this.reusableLedger =
      options.reusableLedger ?? new ReusableAgentWindowLedger({ now: this.now });
  }

  isTrackedAgentWindow(windowId: number): boolean {
    return this.windowIndex.has(windowId) || this.activeAgentWindowIds.has(windowId);
  }

  /** Drop any idle reusable-window entry when Chrome reports a window was closed. */
  forgetClosedWindow(windowId: number): void {
    this.windowFocusSeq.delete(windowId);
    void this.reusableLedger.removeWindow(windowId);
  }

  /**
   * Evict an idle reusable window once the user focuses it after release.
   * Active/initializing Agent Windows are ignored so foreground starts do not
   * poison later reuse bookkeeping.
   */
  noteWindowFocused(windowId: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return;
    if (this.initializingReusedWindowIds.has(windowId)) {
      this.windowFocusSeq.set(windowId, (this.windowFocusSeq.get(windowId) ?? 0) + 1);
      return;
    }
    if (this.isTrackedAgentWindow(windowId)) return;
    this.windowFocusSeq.set(windowId, (this.windowFocusSeq.get(windowId) ?? 0) + 1);
    void this.reusableLedger.removeWindowIfReleasedBefore(windowId, this.now());
  }

  reapOrphanAgentWindows(
    deps: Omit<OrphanWindowReapDeps, "isActiveAgentWindow"> = {},
  ): Promise<OrphanWindowReapReport> {
    return this.orphanLedger.reapOrphans({
      ...deps,
      isActiveAgentWindow: (windowId) => this.isTrackedAgentWindow(windowId),
      onWindowPreservedReusable: async (windowId) => {
        await deps.onWindowPreservedReusable?.(windowId);
        if (this.isTrackedAgentWindow(windowId)) return;
        if (typeof this.agentWindow.getWindow !== "function") return;
        const focusSeqBefore = this.windowFocusSeq.get(windowId) ?? 0;
        const releasedAtMs = this.now();
        try {
          const win = await this.agentWindow.getWindow(windowId);
          if (
            win.type !== "normal" ||
            win.focused === true ||
            this.isTrackedAgentWindow(windowId) ||
            (this.windowFocusSeq.get(windowId) ?? 0) !== focusSeqBefore
          ) {
            return;
          }
          await this.reusableLedger.rememberWindow(windowId, win.incognito === true, releasedAtMs);
        } catch {
          // Window closed concurrently or windows API unavailable in unit tests.
        }
      },
    });
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  get(sessionId: string): SessionContext | null {
    return this.sessions.get(sessionId) ?? null;
  }

  isWindowCloseExpected(ctx: SessionContext): boolean {
    return this.expectedWindowClosures.has(ctx);
  }

  /** Mark only the committed window/tab removal stage of session.stop. */
  async withExpectedWindowClose<T>(ctx: SessionContext, close: () => Promise<T>): Promise<T> {
    this.expectedWindowClosures.add(ctx);
    try {
      return await close();
    } finally {
      // Failed teardown must not hide a later user-initiated close.
      this.expectedWindowClosures.delete(ctx);
    }
  }

  findByWindowId(windowId: number): SessionContext | null {
    const id = this.windowIndex.get(windowId);
    return id ? (this.sessions.get(id) ?? null) : null;
  }

  list(): SessionContext[] {
    return Array.from(this.sessions.values());
  }

  invalidateTabRefs(tabId: number): void {
    for (const ctx of this.sessions.values()) ctx.refStore.invalidateTab(tabId);
  }

  invalidateTabChildFrames(tabId: number, staleFrameIds: ReadonlySet<string>): void {
    for (const ctx of this.sessions.values()) {
      const ownsTab = isAgentControlledTab(ctx, tabId) || Boolean(ctx.observedTabs?.has(tabId));
      ctx.refStore.invalidateChildFrames(tabId, staleFrameIds, ownsTab);
    }
  }

  /**
   * Forget a tab Chrome has removed, including any uncommitted borrow.
   * Whole-window closures keep committed borrows until the window-removed
   * handler reports which user tabs could not be returned.
   *
   * Returns the owning session ids that tracked `tabId` so callers can emit
   * `session.tab_closed` notifications to the daemon.
   */
  forgetClosedTab(tabId: number, { isWindowClosing = false } = {}): string[] {
    this.borrowReservations.delete(tabId);
    this.invalidateTabRefs(tabId);
    const affected: string[] = [];
    for (const ctx of this.sessions.values()) {
      const removedCreated = ctx.agentCreatedTabs.delete(tabId);
      const removedObserved = ctx.observedTabs?.delete(tabId) ?? false;
      const removedTemp = ctx.temporaryInputTabs?.delete(tabId) ?? false;
      ctx.pendingRoutingTabs?.delete(tabId);
      ctx.userAddedTabs?.delete(tabId);
      const removedBorrowed = !isWindowClosing && ctx.borrowedTabs.delete(tabId);
      if (removedCreated || removedObserved || removedTemp || removedBorrowed) {
        affected.push(ctx.sessionId);
      }
    }
    return affected;
  }

  /**
   * Migrate tab ownership across Chrome Memory Saver / prerender tab replacement
   * (`chrome.tabs.onReplaced`) so replaced Agent tabs remain controlled, stay in
   * the Agent Window, and clean up properly on `tab_return` and `session.stop`.
   */
  replaceTab(addedTabId: number, removedTabId: number): SessionContext[] {
    if (addedTabId === removedTabId) return [];
    // Invalidate any uncommitted borrow reservation for `removedTabId` so its old
    // closure cannot leak a lock on `addedTabId`; the replacement can re-enter approval.
    this.borrowReservations.delete(removedTabId);
    for (const staged of this.stagedBorrowedTabs.values()) {
      staged.delete(removedTabId);
    }
    this.invalidateTabRefs(removedTabId);
    const affected: SessionContext[] = [];
    const replaceNeighbor = (id: number) => (id === removedTabId ? addedTabId : id);
    for (const ctx of this.sessions.values()) {
      let controlled = false;
      if (ctx.agentCreatedTabs.has(removedTabId)) {
        ctx.agentCreatedTabs.add(addedTabId);
        ctx.agentCreatedTabs.delete(removedTabId);
        controlled = true;
      }
      const borrowed = ctx.borrowedTabs.get(removedTabId);
      if (borrowed) {
        ctx.borrowedTabs.set(addedTabId, { ...borrowed, tabId: addedTabId });
        ctx.borrowedTabs.delete(removedTabId);
        controlled = true;
      }
      for (const [id, entry] of ctx.borrowedTabs) {
        const leftChanged = entry.leftNeighborTabId === removedTabId;
        const rightChanged = entry.rightNeighborTabId === removedTabId;
        const leftListChanged = entry.leftNeighborTabIds?.includes(removedTabId) ?? false;
        const rightListChanged = entry.rightNeighborTabIds?.includes(removedTabId) ?? false;
        if (leftChanged || rightChanged || leftListChanged || rightListChanged) {
          ctx.borrowedTabs.set(id, {
            ...entry,
            ...(leftChanged ? { leftNeighborTabId: addedTabId } : {}),
            ...(rightChanged ? { rightNeighborTabId: addedTabId } : {}),
            ...(leftListChanged
              ? { leftNeighborTabIds: entry.leftNeighborTabIds!.map(replaceNeighbor) }
              : {}),
            ...(rightListChanged
              ? { rightNeighborTabIds: entry.rightNeighborTabIds!.map(replaceNeighbor) }
              : {}),
          });
        }
      }
      if (ctx.observedTabs?.has(removedTabId)) {
        ctx.observedTabs.add(addedTabId);
        ctx.observedTabs.delete(removedTabId);
        controlled = true;
      }
      if (ctx.pendingRoutingTabs?.has(removedTabId)) {
        ctx.pendingRoutingTabs.add(addedTabId);
        ctx.pendingRoutingTabs.delete(removedTabId);
      }
      if (ctx.userAddedTabs?.has(removedTabId)) {
        ctx.userAddedTabs.add(addedTabId);
        ctx.userAddedTabs.delete(removedTabId);
      }
      if (ctx.temporaryInputTabs?.has(removedTabId)) {
        ctx.temporaryInputTabs.add(addedTabId);
        ctx.temporaryInputTabs.delete(removedTabId);
      }
      if (controlled) affected.push(ctx);
    }
    return affected;
  }

  /** All kinds of committed control, not just borrowed tabs. */
  findControllingSession(tabId: number): string | null {
    return this.list().find((ctx) => isAgentControlledTab(ctx, tabId))?.sessionId ?? null;
  }

  /** Observation does not follow a page moved out by the browser user. */
  releaseObservedTab(tabId: number): string[] {
    const released: string[] = [];
    for (const ctx of this.sessions.values()) {
      if (ctx.observedTabs?.delete(tabId)) {
        ctx.refStore.invalidateTab(tabId);
        released.push(ctx.sessionId);
      }
    }
    return released;
  }

  /**
   * Look up whether `tabId` is currently borrowed by some *other*
   * session than the one calling. Used by M8 `tab_borrow` to refuse
   * a second borrow on the same Chrome tab, and by `tab_close` to
   * tell apart "user tab" from "another session's borrowed tab"
   * (which we must not allow direct access to).
   *
   * Returns the borrowing session id when applicable, otherwise null.
   */
  findBorrowingSession(tabId: number, currentSessionId: string | null): string | null {
    for (const ctx of this.sessions.values()) {
      if (ctx.sessionId === currentSessionId) continue;
      if (ctx.borrowedTabs.has(tabId)) return ctx.sessionId;
    }
    const reservedBy = this.borrowReservations.get(tabId);
    if (reservedBy && reservedBy !== currentSessionId) return reservedBy;
    return null;
  }

  /**
   * Reserve a tab for `tool.tab_borrow` before the handler performs any
   * awaited Chrome work. This closes the cross-session race between the
   * "is anyone borrowing this tab?" check and the eventual borrowedTabs
   * write after `chrome.tabs.move`.
   */
  tryReserveBorrow(tabId: number, sessionId: string): BorrowReservation | { borrowedBy: string } {
    const borrowedBy =
      this.borrowReservations.get(tabId) ??
      this.findControllingSession(tabId) ??
      this.findBorrowingSession(tabId, sessionId);
    if (borrowedBy) return { borrowedBy };
    this.borrowReservations.set(tabId, sessionId);
    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      if (this.borrowReservations.get(tabId) === sessionId) {
        this.borrowReservations.delete(tabId);
      }
    };
    return {
      release,
      commit: (entry) => {
        if (closed) return;
        const ctx = this.sessions.get(sessionId);
        if (!ctx) {
          release();
          throw new Error(`session ${sessionId} disappeared during tab_borrow`);
        }
        if (this.borrowReservations.get(tabId) !== sessionId) {
          throw new Error(`tab ${tabId} borrow reservation disappeared before commit`);
        }
        this.stagedBorrowedTabs.get(sessionId)?.delete(tabId);
        ctx.userAddedTabs?.delete(tabId);
        ctx.pendingRoutingTabs?.delete(tabId);
        ctx.borrowedTabs.set(tabId, entry);
        release();
      },
    };
  }

  private mergedLedgerBorrowedTabs(ctx: SessionContext): BorrowedTab[] {
    const merged = new Map<number, BorrowedTab>();
    const staged = this.stagedBorrowedTabs.get(ctx.sessionId);
    if (staged) {
      for (const [id, entry] of staged) merged.set(id, entry);
    }
    for (const [id, entry] of ctx.borrowedTabs) merged.set(id, entry);
    return [...merged.values()];
  }

  /**
   * Persist return destination metadata into the orphan Agent Window ledger *before*
   * moving a user tab into the Agent Window so a Service Worker restart mid-borrow
   * cannot strand the tab without return metadata.
   */
  async stageBorrowedTab(sessionId: string, entry: BorrowedTab): Promise<void> {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) throw new Error(`session ${sessionId} disappeared during tab_borrow`);
    let staged = this.stagedBorrowedTabs.get(sessionId);
    if (!staged) {
      staged = new Map();
      this.stagedBorrowedTabs.set(sessionId, staged);
    }
    staged.set(entry.tabId, entry);
    try {
      await this.orphanLedger.upsertWindow(ctx.agentWindowId, ctx.agentCreatedTabs, {
        borrowedTabs: this.mergedLedgerBorrowedTabs(ctx),
        sessionId,
        throwOnError: true,
      });
    } catch (err) {
      staged.delete(entry.tabId);
      if (staged.size === 0) this.stagedBorrowedTabs.delete(sessionId);
      throw err;
    }
  }

  /** Remove a staged (uncommitted) borrow record after a failed move or rollback. */
  async unstageBorrowedTab(sessionId: string, tabId: number): Promise<void> {
    const staged = this.stagedBorrowedTabs.get(sessionId);
    if (!staged?.delete(tabId)) return;
    if (staged.size === 0) this.stagedBorrowedTabs.delete(sessionId);
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return;
    await this.orphanLedger.upsertWindow(ctx.agentWindowId, ctx.agentCreatedTabs, {
      borrowedTabs: this.mergedLedgerBorrowedTabs(ctx),
      sessionId,
    });
  }

  /**
   * Spin up a fresh session: open a new Agent Window with an
   * `about:blank` tab and register the context.
   *
   * Returns the created window id so callers can echo it back to the
   * daemon in the `tool.session_start` reply.
   */
  async start(sessionId: string, opts: SessionStartOptions = {}): Promise<SessionContext> {
    if (this.sessions.has(sessionId)) {
      throw new Error(`[bh] session ${sessionId} already exists`);
    }
    throwIfSessionStartAborted(opts.signal);

    let windowId: number | null = null;
    let createdHomeTabId: number | null = null;
    let reusedWindow = false;
    let reusedIncognito = false;
    let reusedCandidateReleasedAtMs = 0;
    let reusedFocusSeqBeforeStart = 0;
    let preExistingUserTabIds: Set<number> | undefined;
    let ledgerSyncEnabled = false;
    const syncLedger = () => {
      if (!ledgerSyncEnabled || windowId === null) return;
      const merged = new Map<number, BorrowedTab>();
      const staged = this.stagedBorrowedTabs.get(sessionId);
      if (staged) {
        for (const [id, entry] of staged) merged.set(id, entry);
      }
      for (const [id, entry] of borrowedTabs) merged.set(id, entry);
      void this.orphanLedger.upsertWindow(windowId, agentCreatedTabs, {
        borrowedTabs: merged.values(),
        sessionId,
      });
    };
    const agentCreatedTabs = createLedgerBackedTabSet(syncLedger);
    const borrowedTabs = createLedgerBackedBorrowedMap(syncLedger);
    try {
      const { signal: _signal, controller: _controller, reuseAgentWindow, ...createOptions } = opts;
      const wantIncognito = Boolean(opts.incognito);
      let actualIncognito = wantIncognito;

      if (
        reuseAgentWindow === true &&
        typeof this.agentWindow.getWindow === "function" &&
        typeof this.agentWindow.createTab === "function" &&
        typeof this.agentWindow.queryTabs === "function"
      ) {
        if (
          wantIncognito &&
          typeof this.agentWindow.isAllowedIncognitoAccess === "function" &&
          !(await this.agentWindow.isAllowedIncognitoAccess())
        ) {
          throw new Error(INCOGNITO_DISABLED_ERROR);
        }
        const tried = new Set<number>();
        while (true) {
          throwIfSessionStartAborted(opts.signal);
          const candidates = await this.reusableLedger.readAll();
          throwIfSessionStartAborted(opts.signal);
          const candidate = this.pickReusableCandidate(candidates, wantIncognito, tried);
          if (!candidate) break;
          tried.add(candidate.windowId);
          this.activeAgentWindowIds.add(candidate.windowId);

          let win: chrome.windows.Window;
          try {
            win = await this.agentWindow.getWindow(candidate.windowId);
          } catch {
            await this.reusableLedger.removeWindow(candidate.windowId);
            this.activeAgentWindowIds.delete(candidate.windowId);
            continue;
          }
          if (win.type !== "normal" || Boolean(win.incognito) !== wantIncognito) {
            await this.reusableLedger.removeWindow(candidate.windowId);
            this.activeAgentWindowIds.delete(candidate.windowId);
            continue;
          }
          if (win.focused === true || this.isBorrowedOriginalWindow(candidate.windowId)) {
            this.activeAgentWindowIds.delete(candidate.windowId);
            continue;
          }
          if (opts.signal?.aborted) {
            this.activeAgentWindowIds.delete(candidate.windowId);
            throw sessionStartAbortError();
          }

          reusedFocusSeqBeforeStart = this.windowFocusSeq.get(candidate.windowId) ?? 0;
          this.initializingReusedWindowIds.add(candidate.windowId);
          let createdTab: chrome.tabs.Tab;
          try {
            createdTab = await this.agentWindow.createTab({
              windowId: candidate.windowId,
              url: AGENT_WINDOW_HOME,
              active: false,
            });
            if (typeof createdTab?.id !== "number") {
              throw new Error("[bh] chrome.tabs.create returned no tab id");
            }
          } catch {
            this.initializingReusedWindowIds.delete(candidate.windowId);
            if (opts.signal?.aborted) {
              this.activeAgentWindowIds.delete(candidate.windowId);
              throw sessionStartAbortError();
            }
            await this.reusableLedger.removeWindow(candidate.windowId);
            this.activeAgentWindowIds.delete(candidate.windowId);
            continue;
          }

          const homeTabId = createdTab.id;
          windowId = candidate.windowId;
          createdHomeTabId = homeTabId;
          reusedWindow = true;
          reusedIncognito = wantIncognito;
          reusedCandidateReleasedAtMs = candidate.releasedAtMs;
          actualIncognito = Boolean(win.incognito);
          agentCreatedTabs.add(homeTabId);
          ledgerSyncEnabled = true;
          void this.orphanLedger.upsertWindow(windowId, agentCreatedTabs, {
            borrowedTabs: borrowedTabs.values(),
            sessionId,
          });
          throwIfSessionStartAborted(opts.signal);

          const discardReusedCandidate = async (removeFromReusable: boolean) => {
            if (typeof this.agentWindow.removeTab === "function") {
              await this.agentWindow.removeTab(homeTabId).catch(() => {});
            }
            ledgerSyncEnabled = false;
            agentCreatedTabs.delete(homeTabId);
            if (this.orphanLedger.isAvailable()) {
              await this.orphanLedger.removeWindow(candidate.windowId);
            }
            if (removeFromReusable) {
              await this.reusableLedger.removeWindow(candidate.windowId);
            }
            this.initializingReusedWindowIds.delete(candidate.windowId);
            this.activeAgentWindowIds.delete(candidate.windowId);
            windowId = null;
            createdHomeTabId = null;
            reusedWindow = false;
          };

          if (this.isBorrowedOriginalWindow(windowId)) {
            await discardReusedCandidate(false);
            continue;
          }

          let liveTabs: chrome.tabs.Tab[];
          try {
            if (opts.focused === true && typeof this.agentWindow.activateTab === "function") {
              await this.agentWindow.activateTab(homeTabId);
            }
            throwIfSessionStartAborted(opts.signal);

            if (typeof this.agentWindow.updateWindow === "function") {
              if (opts.size) {
                if (win.state === "minimized" || win.state === "maximized") {
                  await this.agentWindow.updateWindow(windowId, { state: "normal" });
                }
                await this.agentWindow.updateWindow(windowId, {
                  width: opts.size.width,
                  height: opts.size.height,
                  ...(opts.focused === true ? { focused: true } : {}),
                });
              } else if (opts.focused === true) {
                await this.agentWindow.updateWindow(windowId, {
                  focused: true,
                  ...(win.state === "minimized" ? { state: "normal" } : {}),
                });
              }
            }
            throwIfSessionStartAborted(opts.signal);

            liveTabs = await this.agentWindow.queryTabs({ windowId });
            throwIfSessionStartAborted(opts.signal);
          } catch (err) {
            if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
              throw sessionStartAbortError();
            }
            await discardReusedCandidate(true);
            continue;
          }

          if (!liveTabs.some((tab) => tab.id === homeTabId)) {
            await discardReusedCandidate(true);
            continue;
          }
          if (this.isBorrowedOriginalWindow(windowId)) {
            await discardReusedCandidate(false);
            continue;
          }

          // Synchronously capture pre-existing tabs before exposing the session
          // to windowIndex so AgentWindowRouting never evicts or targets them.
          const userAddedTabs = new Set<number>();
          for (const tab of liveTabs) {
            if (typeof tab.id === "number" && tab.id !== homeTabId) {
              userAddedTabs.add(tab.id);
            }
          }
          preExistingUserTabIds = userAddedTabs;
          break;
        }
      }

      if (!reusedWindow) {
        const created = await this.agentWindow.create(AGENT_WINDOW_HOME, {
          ...createOptions,
          excludeWindowIds: this.activeAgentWindowIds,
        });
        windowId = created.windowId;
        actualIncognito = created.incognito ?? false;
        this.activeAgentWindowIds.add(windowId);
        for (const tabId of created.initialTabIds) agentCreatedTabs.add(tabId);
        ledgerSyncEnabled = true;
        void this.orphanLedger.upsertWindow(windowId, agentCreatedTabs, {
          borrowedTabs: borrowedTabs.values(),
          sessionId,
        });
        if (opts.incognito && !created.incognito) {
          throw new Error(
            "The browser did not create an incognito Agent Window; session start refused.",
          );
        }
        throwIfSessionStartAborted(opts.signal);
        const homeTabId = await this.agentWindow.ensureActiveTab(
          windowId,
          AGENT_WINDOW_HOME,
          agentCreatedTabs,
        );
        agentCreatedTabs.add(homeTabId);
        throwIfSessionStartAborted(opts.signal);
      }

      const committedWindowId = windowId!;
      const ctx: SessionContext = {
        controller: this.controllerFor(sessionId, opts.controller),
        incognito: actualIncognito,
        ...(this.remote() ? { remote: true } : {}),
        sessionId,
        agentWindowId: committedWindowId,
        refStore: new RefStore(),
        borrowedTabs,
        // Capture ownership at creation, before initialization can fail.
        // Later tabs remain free until `tab_create` or `tab_borrow` identifies
        // them by their concrete Chrome tab id.
        agentCreatedTabs,
        ...(reusedWindow && preExistingUserTabIds ? { userAddedTabs: preExistingUserTabIds } : {}),
        createdAtMs: this.now(),
      };
      if (reusedWindow) this.reusedWindows.add(ctx);
      this.detachLedgerWatchers.set(ctx, () => {
        ledgerSyncEnabled = false;
      });
      this.sessions.set(sessionId, ctx);
      this.windowIndex.set(committedWindowId, sessionId);
      if (reusedWindow) {
        this.initializingReusedWindowIds.delete(committedWindowId);
        await this.reusableLedger.removeWindow(committedWindowId);
      }
      if (this.orphanLedger.isAvailable()) {
        await this.orphanLedger.upsertWindow(committedWindowId, agentCreatedTabs, {
          borrowedTabs: borrowedTabs.values(),
          sessionId,
        });
      }
      return ctx;
    } catch (startupError) {
      if (windowId !== null) {
        if (reusedWindow) {
          let windowStillOpen = true;
          let checkedRemainingTabs = false;
          try {
            if (createdHomeTabId !== null) {
              if (typeof this.agentWindow.removeTab !== "function") {
                throw new Error("removeTab unavailable for reused Agent Window rollback");
              }
              try {
                await this.agentWindow.removeTab(createdHomeTabId);
              } catch (removeErr) {
                if (typeof this.agentWindow.queryTabs === "function") {
                  checkedRemainingTabs = true;
                  let remainingTabs: chrome.tabs.Tab[] | null = null;
                  try {
                    remainingTabs = await this.agentWindow.queryTabs({ windowId });
                  } catch {
                    windowStillOpen = false;
                  }
                  if (remainingTabs) {
                    if (remainingTabs.length === 0) {
                      windowStillOpen = false;
                    } else if (remainingTabs.some((tab) => tab.id === createdHomeTabId)) {
                      preExistingUserTabIds = new Set(
                        remainingTabs
                          .map((tab) => tab.id)
                          .filter(
                            (id): id is number => typeof id === "number" && id !== createdHomeTabId,
                          ),
                      );
                      throw removeErr;
                    }
                  }
                } else {
                  throw removeErr;
                }
              }
              agentCreatedTabs.delete(createdHomeTabId);
              if (!checkedRemainingTabs && typeof this.agentWindow.queryTabs === "function") {
                try {
                  const remainingTabs = await this.agentWindow.queryTabs({ windowId });
                  windowStillOpen = remainingTabs.length > 0;
                } catch {
                  windowStillOpen = false;
                }
              }
            }
            ledgerSyncEnabled = false;
            this.initializingReusedWindowIds.delete(windowId);
            this.activeAgentWindowIds.delete(windowId);
            if (this.orphanLedger.isAvailable()) {
              await this.orphanLedger.removeWindow(windowId);
            }
            const isAbort =
              opts.signal?.aborted === true ||
              (startupError instanceof Error && startupError.name === "AbortError");
            const focusedDuringStart =
              (this.windowFocusSeq.get(windowId) ?? 0) !== reusedFocusSeqBeforeStart;
            let keepReusable = isAbort && windowStillOpen && !focusedDuringStart;
            if (keepReusable && typeof this.agentWindow.getWindow === "function") {
              try {
                const win = await this.agentWindow.getWindow(windowId);
                keepReusable = win.type === "normal" && win.focused !== true;
              } catch {
                keepReusable = false;
              }
            }
            if (keepReusable) {
              await this.reusableLedger.rememberWindow(
                windowId,
                reusedIncognito,
                reusedCandidateReleasedAtMs,
              );
            } else {
              await this.reusableLedger.removeWindow(windowId);
            }
          } catch (cleanupError) {
            const pending: SessionContext = {
              controller: this.controllerFor(sessionId, opts.controller),
              incognito: reusedIncognito,
              ...(this.remote() ? { remote: true } : {}),
              sessionId,
              agentWindowId: windowId,
              refStore: new RefStore(),
              borrowedTabs,
              agentCreatedTabs,
              ...(preExistingUserTabIds ? { userAddedTabs: preExistingUserTabIds } : {}),
              createdAtMs: this.now(),
            };
            this.reusedWindows.add(pending);
            this.detachLedgerWatchers.set(pending, () => {
              ledgerSyncEnabled = false;
            });
            this.sessions.set(sessionId, pending);
            this.windowIndex.set(windowId, sessionId);
            this.initializingReusedWindowIds.delete(windowId);
            await this.reusableLedger.removeWindow(windowId);
            throw new SessionStartCleanupError(windowId, startupError, cleanupError);
          }
        } else {
          try {
            await this.agentWindow.remove(windowId);
            ledgerSyncEnabled = false;
            this.activeAgentWindowIds.delete(windowId);
            if (this.orphanLedger.isAvailable()) {
              await this.orphanLedger.removeWindow(windowId);
            }
          } catch (cleanupError) {
            // The daemon may retry stop after a failed startup rollback. Retain
            // the exact window handle until closure is confirmed.
            const pending: SessionContext = {
              controller: this.controllerFor(sessionId, opts.controller),
              incognito: opts.incognito ?? false,
              ...(this.remote() ? { remote: true } : {}),
              sessionId,
              agentWindowId: windowId,
              refStore: new RefStore(),
              borrowedTabs,
              agentCreatedTabs,
              createdAtMs: this.now(),
            };
            this.detachLedgerWatchers.set(pending, () => {
              ledgerSyncEnabled = false;
            });
            this.sessions.set(sessionId, pending);
            this.windowIndex.set(windowId, sessionId);
            throw new SessionStartCleanupError(windowId, startupError, cleanupError);
          }
        }
      }
      throw startupError;
    }
  }

  /**
   * Reclaim an existing Agent Window and its tabs after a Firefox enhanced-mode
   * restart (R-08 / 7.4). Idempotent if `sessionId` is already registered.
   */
  restoreSession(spec: {
    sessionId: string;
    agentWindowId: number;
    agentCreatedTabIds: number[];
    borrowedTabs?: Array<{ tabId: number; originalWindowId: number; originalIndex?: number }>;
    incognito?: boolean;
  }): SessionContext {
    const existing = this.sessions.get(spec.sessionId);
    if (existing) return existing;

    let ledgerSyncEnabled = false;
    const syncLedger = () => {
      if (!ledgerSyncEnabled) return;
      const merged = new Map<number, BorrowedTab>();
      const staged = this.stagedBorrowedTabs.get(spec.sessionId);
      if (staged) {
        for (const [id, entry] of staged) merged.set(id, entry);
      }
      for (const [id, entry] of borrowedTabs) merged.set(id, entry);
      void this.orphanLedger.upsertWindow(spec.agentWindowId, agentCreatedTabs, {
        borrowedTabs: merged.values(),
        sessionId: spec.sessionId,
      });
    };
    const agentCreatedTabs = createLedgerBackedTabSet(syncLedger);
    const borrowedTabs = createLedgerBackedBorrowedMap(syncLedger);
    for (const tabId of spec.agentCreatedTabIds) agentCreatedTabs.add(tabId);
    for (const entry of spec.borrowedTabs ?? []) {
      borrowedTabs.set(entry.tabId, {
        tabId: entry.tabId,
        originalWindowId: entry.originalWindowId,
        originalIndex: entry.originalIndex ?? 0,
      });
    }
    ledgerSyncEnabled = true;

    const ctx: SessionContext = {
      incognito: spec.incognito ?? false,
      ...(this.remote() ? { remote: true } : {}),
      sessionId: spec.sessionId,
      agentWindowId: spec.agentWindowId,
      refStore: new RefStore(),
      borrowedTabs,
      agentCreatedTabs,
      createdAtMs: this.now(),
    };
    this.detachLedgerWatchers.set(ctx, () => {
      ledgerSyncEnabled = false;
    });
    this.activeAgentWindowIds.add(spec.agentWindowId);
    void this.reusableLedger.removeWindow(spec.agentWindowId);
    this.sessions.set(spec.sessionId, ctx);
    this.windowIndex.set(spec.agentWindowId, spec.sessionId);
    if (this.orphanLedger.isAvailable()) {
      void this.orphanLedger.upsertWindow(spec.agentWindowId, agentCreatedTabs, {
        borrowedTabs: borrowedTabs.values(),
        sessionId: spec.sessionId,
      });
    }
    return ctx;
  }

  private isBorrowedOriginalWindow(windowId: number): boolean {
    for (const ctx of this.sessions.values()) {
      for (const entry of ctx.borrowedTabs.values()) {
        if (entry.originalWindowId === windowId) return true;
      }
    }
    for (const staged of this.stagedBorrowedTabs.values()) {
      for (const entry of staged.values()) {
        if (entry.originalWindowId === windowId) return true;
      }
    }
    return false;
  }

  private pickReusableCandidate(
    candidates: readonly ReusableAgentWindowEntry[],
    incognito: boolean,
    tried: ReadonlySet<number>,
  ): ReusableAgentWindowEntry | null {
    for (const entry of candidates) {
      if (entry.incognito !== incognito) continue;
      if (tried.has(entry.windowId)) continue;
      if (this.windowIndex.has(entry.windowId)) continue;
      if (this.activeAgentWindowIds.has(entry.windowId)) continue;
      if (this.isBorrowedOriginalWindow(entry.windowId)) continue;
      return entry;
    }
    return null;
  }

  /**
   * Roll back a just-started session whose reply failed validation or send.
   * Fresh windows are closed outright; reused windows only close agent-created
   * tabs and return to the reusable pool when still open.
   */
  async rollbackStart(sessionId: string): Promise<SessionContext | null> {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return null;
    if (!this.reusedWindows.has(ctx)) {
      return this.stop(sessionId);
    }
    for (const tabId of Array.from(ctx.agentCreatedTabs)) {
      if (typeof this.agentWindow.removeTab !== "function") {
        throw new Error(
          `removeTab unavailable to roll back reused Agent Window ${ctx.agentWindowId}`,
        );
      }
      try {
        await this.agentWindow.removeTab(tabId);
      } catch (err) {
        const stillPresent =
          typeof this.agentWindow.queryTabs === "function"
            ? await this.agentWindow
                .queryTabs({ windowId: ctx.agentWindowId })
                .then((tabs) => tabs.some((tab) => tab.id === tabId))
                .catch(() => false)
            : true;
        if (stillPresent) throw err;
      }
      ctx.agentCreatedTabs.delete(tabId);
    }
    let stillHasTabs = false;
    if (typeof this.agentWindow.queryTabs === "function") {
      try {
        const tabs = await this.agentWindow.queryTabs({ windowId: ctx.agentWindowId });
        stillHasTabs = tabs.length > 0;
      } catch {
        stillHasTabs = false;
      }
    } else {
      stillHasTabs = Boolean(ctx.userAddedTabs?.size);
    }
    return this.stop(sessionId, { dropOnly: true, reusable: stillHasTabs });
  }

  private controllerFor(
    sessionId: string,
    controller?: ControllerInfo,
  ): ControllerInfo | undefined {
    if (!controller) return undefined;
    return {
      ...controller,
      color: controllerColor(
        sessionId,
        controller,
        Array.from(this.sessions.values(), (ctx) => ctx.controller?.color),
      ),
    };
  }

  /**
   * Tear down a session: close its Agent Window and drop the context.
   *
   * `dropOnly = true` skips closing the window — used when the user
   * already closed it manually (M5.4 path) so we don't accidentally
   * close a window that has been re-purposed.
   */
  async stop(
    sessionId: string,
    options: { dropOnly?: boolean; reusable?: boolean } = {},
  ): Promise<SessionContext | null> {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return null;
    if (!options.dropOnly) {
      await this.agentWindow.remove(ctx.agentWindowId);
    }
    if (this.sessions.get(sessionId) === ctx) {
      this.release(sessionId);
      if (options.dropOnly && options.reusable) {
        const focusSeqAtRelease = this.windowFocusSeq.get(ctx.agentWindowId) ?? 0;
        const releasedAtMs = this.now();
        let canReuse = true;
        if (typeof this.agentWindow.getWindow === "function") {
          try {
            const win = await this.agentWindow.getWindow(ctx.agentWindowId);
            canReuse = win.type === "normal" && win.focused !== true;
          } catch {
            canReuse = false;
          }
        }
        if (
          canReuse &&
          !this.isTrackedAgentWindow(ctx.agentWindowId) &&
          (this.windowFocusSeq.get(ctx.agentWindowId) ?? 0) === focusSeqAtRelease
        ) {
          await this.reusableLedger.rememberWindow(
            ctx.agentWindowId,
            ctx.incognito === true,
            releasedAtMs,
          );
        } else if (this.reusableLedger.needsRemove(ctx.agentWindowId)) {
          await this.reusableLedger.removeWindow(ctx.agentWindowId);
        }
      } else if (this.reusableLedger.needsRemove(ctx.agentWindowId)) {
        await this.reusableLedger.removeWindow(ctx.agentWindowId);
      }
    }
    if (this.orphanLedger.isAvailable()) {
      await this.orphanLedger.removeWindow(ctx.agentWindowId);
    }
    return ctx;
  }

  /** End ownership synchronously, without moving or closing any browser page. */
  release(sessionId: string): SessionContext | null {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return null;
    this.detachLedgerWatchers.get(ctx)?.();
    this.sessions.delete(sessionId);
    this.windowIndex.delete(ctx.agentWindowId);
    this.activeAgentWindowIds.delete(ctx.agentWindowId);
    this.stagedBorrowedTabs.delete(sessionId);
    for (const [tabId, owner] of this.borrowReservations) {
      if (owner === sessionId) this.borrowReservations.delete(tabId);
    }
    void this.orphanLedger.removeWindow(ctx.agentWindowId);
    return ctx;
  }

  /**
   * Best-effort cleanup of every live session (emergency brake / SW
   * shutdown). Returns the set of `session_id`s that were removed.
   */
  async stopAll(options: { dropOnly?: boolean } = {}): Promise<string[]> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.stop(id, options);
    }
    return ids;
  }
}

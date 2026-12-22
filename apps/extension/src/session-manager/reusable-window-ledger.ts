export const REUSABLE_AGENT_WINDOWS_STORAGE_KEY = "bsk.reusable_agent_windows";

const MAX_REUSABLE_AGENT_WINDOWS = 64;

export interface ReusableAgentWindowEntry {
  windowId: number;
  incognito: boolean;
  releasedAtMs: number;
}

export interface SessionStorageAreaLike {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

function defaultSessionStorage(): SessionStorageAreaLike | null {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.storage?.session?.get !== "function" ||
    typeof chrome.storage?.session?.set !== "function"
  ) {
    return null;
  }
  return chrome.storage.session;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function normalizeEntries(raw: unknown): ReusableAgentWindowEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const entries: ReusableAgentWindowEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as Partial<ReusableAgentWindowEntry>;
    if (!isPositiveSafeInt(candidate.windowId)) continue;
    if (seen.has(candidate.windowId)) continue;
    seen.add(candidate.windowId);
    entries.push({
      windowId: candidate.windowId,
      incognito: candidate.incognito === true,
      releasedAtMs:
        typeof candidate.releasedAtMs === "number" && Number.isFinite(candidate.releasedAtMs)
          ? candidate.releasedAtMs
          : 0,
    });
    if (entries.length >= MAX_REUSABLE_AGENT_WINDOWS) break;
  }
  return entries;
}

/**
 * Tracks idle, released Agent Windows that still hold user/observed tabs so a
 * subsequent `session.start` can reuse the MRU mode-matched window instead of
 * opening a new browser window.
 *
 * Persisted in `chrome.storage.session` when available (survives MV3 Service
 * Worker restarts), with an instance-local in-memory fallback for environments
 * without session storage.
 */
export class ReusableAgentWindowLedger {
  readonly #storage: () => SessionStorageAreaLike | null;
  readonly #now: () => number;
  #memoryEntries: ReusableAgentWindowEntry[] = [];
  #queue: Promise<void> = Promise.resolve();

  constructor(
    options: {
      storage?: () => SessionStorageAreaLike | null;
      now?: () => number;
    } = {},
  ) {
    this.#storage = options.storage ?? defaultSessionStorage;
    this.#now = options.now ?? Date.now;
  }

  isAvailable(): boolean {
    return this.#storage() !== null;
  }

  /** Whether removing `windowId` needs an async storage/memory write. */
  needsRemove(windowId: number): boolean {
    return (
      this.#storage() !== null || this.#memoryEntries.some((item) => item.windowId === windowId)
    );
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #readUnlocked(): Promise<ReusableAgentWindowEntry[]> {
    const storage = this.#storage();
    if (!storage) return this.#memoryEntries.map((entry) => ({ ...entry }));
    const stored = await storage.get(REUSABLE_AGENT_WINDOWS_STORAGE_KEY);
    return normalizeEntries(stored[REUSABLE_AGENT_WINDOWS_STORAGE_KEY]);
  }

  async #writeUnlocked(entries: ReusableAgentWindowEntry[]): Promise<void> {
    const trimmed = entries.slice(0, MAX_REUSABLE_AGENT_WINDOWS);
    const storage = this.#storage();
    if (!storage) {
      this.#memoryEntries = trimmed.map((entry) => ({ ...entry }));
      return;
    }
    await storage.set({ [REUSABLE_AGENT_WINDOWS_STORAGE_KEY]: trimmed });
  }

  readAll(): Promise<ReusableAgentWindowEntry[]> {
    return this.#enqueue(() => this.#readUnlocked()).catch((error) => {
      console.debug("[bsk reusable-ledger] readAll failed", error);
      return [];
    });
  }

  rememberWindow(windowId: number, incognito: boolean, releasedAtMs?: number): Promise<void> {
    if (!isPositiveSafeInt(windowId)) return Promise.resolve();
    const entry: ReusableAgentWindowEntry = {
      windowId,
      incognito: incognito === true,
      releasedAtMs:
        typeof releasedAtMs === "number" && Number.isFinite(releasedAtMs)
          ? releasedAtMs
          : this.#now(),
    };
    return this.#enqueue(async () => {
      const current = await this.#readUnlocked();
      const next = [entry, ...current.filter((item) => item.windowId !== windowId)];
      await this.#writeUnlocked(next);
    }).catch((error) => {
      console.debug("[bsk reusable-ledger] rememberWindow failed", error);
    });
  }

  removeWindow(windowId: number): Promise<void> {
    if (!isPositiveSafeInt(windowId)) return Promise.resolve();
    return this.#enqueue(async () => {
      const current = await this.#readUnlocked();
      const next = current.filter((item) => item.windowId !== windowId);
      if (next.length === current.length) return;
      await this.#writeUnlocked(next);
    }).catch((error) => {
      console.debug("[bsk reusable-ledger] removeWindow failed", error);
    });
  }

  removeWindowIfReleasedBefore(windowId: number, focusedAtMs: number): Promise<void> {
    if (!isPositiveSafeInt(windowId) || !Number.isFinite(focusedAtMs)) return Promise.resolve();
    return this.#enqueue(async () => {
      const current = await this.#readUnlocked();
      const next = current.filter(
        (item) => !(item.windowId === windowId && item.releasedAtMs <= focusedAtMs),
      );
      if (next.length === current.length) return;
      await this.#writeUnlocked(next);
    }).catch((error) => {
      console.debug("[bsk reusable-ledger] removeWindowIfReleasedBefore failed", error);
    });
  }
}

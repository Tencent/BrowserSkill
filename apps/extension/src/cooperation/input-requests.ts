import type { CdpRunner } from "@/tools/shared";

/** Requests that start this soon after an action are treated as its result. */
const START_MS = 100;
/** Lets a response render, or start the next request, before the page is read. */
const QUIET_MS = 100;
const MAX_WAIT_MS = 2_000;
/** A slow navigation may commit after MAX_WAIT_MS; its first requests still count. */
const MAX_NAVIGATION_MS = 10_000;
const POLL_MS = 20;
const MAX_SLOW = 64;
/** One slow load is normal; an address that is slow twice in a row, such as long polling, is not. */
const SLOW_LIMIT = 2;
/** Images, beacons, streams and sockets do not decide whether content is ready. */
const CONTENT_TYPES = new Set(["Document", "XHR", "Fetch", "Script"]);
const ACTIONS = new Set([
  "tool.click",
  "tool.press",
  "tool.fill",
  "tool.select",
  "tool.navigate",
  "tool.navigate_back",
  "tool.navigate_forward",
  "tool.reload",
]);

export const startsRequests = (method: string) => ACTIONS.has(method);

interface RequestEvent {
  requestId?: string;
  type?: string;
  request?: { url?: string };
  frame?: { parentId?: string };
}

/**
 * Follows the requests one action starts, so the next sync can read the page after
 * their responses arrive. Actions never wait, and a sync without requests to wait for
 * only sits out the rest of the start window.
 */
export class InputRequests {
  private readonly pending: Map<string, { type: string; url: string }>;
  private readonly subscription: { dispose(): void };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private endedAt: number | undefined;
  private committedAt: number | undefined;
  private activeAt: number | undefined;
  private readonly urls = new Set<string>();
  private disposed = false;

  constructor(
    cdp: Pick<CdpRunner, "onEvent">,
    tabId: number,
    /** How often in a row each address was still busy at the limit. */
    private readonly slow: Map<string, number>,
    /** An earlier action in the same chain; its unfinished requests still count. */
    previous?: InputRequests,
  ) {
    this.pending = new Map(previous?.disposed ? [] : previous?.pending);
    if (this.pending.size) this.activeAt = Date.now();
    previous?.dispose();
    this.subscription = cdp.onEvent(tabId, (source, event, params) =>
      this.observe(source.isRootTarget, event, (params ?? {}) as RequestEvent),
    );
  }

  /** The action has returned; later requests must start within its window. */
  end() {
    this.endedAt = Date.now();
    this.check();
  }

  async settle(limitMs: number, signal: AbortSignal): Promise<void> {
    const limit = Date.now() + limitMs;
    while (!this.disposed && !signal.aborted && Date.now() < Math.min(limit, this.deadline()))
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.subscription.dispose();
  }

  private observe(isRootTarget: boolean, event: string, params: RequestEvent) {
    if (event === "Page.frameNavigated" && isRootTarget && !params.frame?.parentId) {
      this.committedAt = this.activeAt = Date.now();
      // The previous document's requests no longer affect the page.
      for (const [id, { type }] of this.pending) if (type !== "Document") this.pending.delete(id);
      return;
    }
    const id = params.requestId;
    if (!id) return;
    if (event === "Network.requestWillBeSent") {
      const url = (params.request?.url ?? "").split(/[?#]/, 1)[0]!;
      if (!CONTENT_TYPES.has(params.type ?? "") || (this.slow.get(url) ?? 0) >= SLOW_LIMIT) return;
      if (this.activeAt === undefined && Date.now() > this.startsUntil()) return;
      this.pending.set(id, { type: params.type!, url });
      if (params.type !== "Document") this.urls.add(url);
      this.activeAt = Date.now();
    } else if (event === "Network.loadingFinished" || event === "Network.loadingFailed") {
      if (this.pending.delete(id)) this.activeAt = Date.now();
    }
  }

  private startsUntil() {
    if (this.endedAt === undefined) return Number.POSITIVE_INFINITY;
    return this.endedAt + START_MS;
  }

  private idleAt() {
    return this.activeAt === undefined ? this.startsUntil() : this.activeAt + QUIET_MS;
  }

  private deadline() {
    return (this.committedAt ?? this.endedAt ?? Date.now()) + MAX_WAIT_MS;
  }

  /** Releases the tab as soon as it goes quiet, so idle detachment is not held up. */
  private check = () => {
    const now = Date.now();
    const quiet = !this.pending.size && now >= this.idleAt();
    const navigating =
      this.committedAt === undefined &&
      [...this.pending.values()].some(({ type }) => type === "Document");
    if (!quiet && now < (navigating ? this.endedAt! + MAX_NAVIGATION_MS : this.deadline())) {
      this.timer = setTimeout(this.check, POLL_MS);
      return;
    }
    const pending = new Set([...this.pending.values()].map(({ url }) => url));
    for (const url of this.urls) {
      // Rapid polling can fall between two requests here, yet it never went quiet.
      if (quiet || (pending.size && !pending.has(url))) this.slow.delete(url);
      else if (this.slow.has(url) || this.slow.size < MAX_SLOW)
        this.slow.set(url, (this.slow.get(url) ?? 0) + 1);
    }
    this.dispose();
  };
}

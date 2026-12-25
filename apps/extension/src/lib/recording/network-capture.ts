import type { TabEventSource } from "@/browser-driver/chromium-cdp";
import { redactUrl } from "@/debug/redact";
import type { CdpRunner } from "@/tools/shared";
import type { TraceRequest } from "@/transport/types";

const MAX_REQUESTS = 1_000;
// Prefer leaving delayed or ambiguous traffic unassigned.
const ACTION_WINDOW_MS = 500;

export type DraftRequest = Omit<TraceRequest, "step_id"> & { draftId: number | null };

interface RequestOrigin {
  tabId: number;
  frameId?: string;
  startedAt: number;
  documentUrl?: string;
  routeChangedAt?: number;
  navigationStartedAt?: number;
  type?: string;
}

interface RequestCapture extends Omit<DraftRequest, "draftId"> {
  origin: RequestOrigin;
}

interface Action {
  draftId: number;
  capturedAt: number;
  pageUrl?: string;
}

interface FrameNavigation {
  startedAt?: number;
  route?: { url: string; observedAt: number };
}

export class RecordingNetworkCapture {
  readonly #tabs = new Map<number, { dispose(): void }>();
  readonly #navigation = new Map<number, Map<string, FrameNavigation>>();
  readonly #requests: RequestCapture[] = [];
  readonly #pending = new Map<string, RequestCapture>();
  readonly #actions = new Map<number, Map<string, Action[]>>();
  #droppedRequests = 0;
  #disposed = false;

  constructor(
    private readonly cdp: CdpRunner,
    private readonly isTabAllowed: (tabId: number) => boolean,
  ) {}

  get droppedRequests(): number {
    return this.#droppedRequests;
  }

  async armTab(tabId: number): Promise<void> {
    if (this.#disposed || !this.isTabAllowed(tabId)) return;
    if (!this.#tabs.has(tabId)) {
      this.#tabs.set(
        tabId,
        this.cdp.onEvent(tabId, (source, method, params) => this.#onEvent(source, method, params)),
      );
    }
    await this.cdp.ensureNetworkCapture(tabId);
  }

  noteAction(tabId: number, frameId: string, action: Action): void {
    if (!Number.isFinite(action.capturedAt)) return;
    const frames = this.#actions.get(tabId) ?? new Map<string, Action[]>();
    const actions = frames.get(frameId) ?? [];
    actions.push({ ...action, pageUrl: action.pageUrl ? redactUrl(action.pageUrl) : undefined });
    frames.set(frameId, actions);
    this.#actions.set(tabId, frames);
  }

  snapshot(): DraftRequest[] {
    for (const frames of this.#actions.values()) {
      for (const actions of frames.values()) {
        actions.sort((a, b) => a.capturedAt - b.capturedAt || a.draftId - b.draftId);
      }
    }
    return this.#requests.map((request) => ({
      draftId: this.#draftFor(request.origin),
      method: request.method,
      url: request.url,
      status: request.status,
    }));
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const subscription of this.#tabs.values()) subscription.dispose();
    this.#tabs.clear();
    this.#navigation.clear();
    this.#pending.clear();
  }

  #draftFor(request: RequestOrigin): number | null {
    if (!request.frameId) return null;
    const actions = this.#actions.get(request.tabId)?.get(request.frameId);
    if (!actions) return null;
    const index = actions.findLastIndex((action) => action.capturedAt <= request.startedAt);
    const action = actions[index];
    if (!action || request.startedAt - action.capturedAt > ACTION_WINDOW_MS) return null;
    if (request.type !== "Document") {
      if ((request.navigationStartedAt ?? -Infinity) > action.capturedAt) return null;
      if (!action.pageUrl || !request.documentUrl) return null;
      if (
        action.pageUrl !== request.documentUrl &&
        (request.routeChangedAt === undefined || request.routeChangedAt < action.capturedAt)
      )
        return null;
    }
    return action.draftId;
  }

  #onEvent(source: TabEventSource, method: string, params: unknown): void {
    if (!method.startsWith("Network.") && !method.startsWith("Page.")) return;
    const tabId = source.tabId;
    if (!this.#tabs.has(tabId) || !this.isTabAllowed(tabId)) return;
    if (!params || typeof params !== "object") return;
    const event = params as Record<string, unknown>;
    const frameId = typeof event.frameId === "string" ? event.frameId : undefined;
    if (method.startsWith("Page.")) {
      this.#noteNavigation(tabId, frameId, method, event);
      return;
    }
    if (typeof event.requestId !== "string") return;
    const key = JSON.stringify([tabId, source.targetKey, event.requestId]);
    const pending = this.#pending.get(key);
    switch (method) {
      case "Network.requestWillBeSent": {
        const redirect = event.redirectResponse as { status?: number } | undefined;
        const previousHop = redirect ? pending : undefined;
        if (previousHop && Number.isInteger(redirect?.status))
          previousHop.status = redirect?.status ?? null;
        this.#pending.delete(key);
        const request = event.request as { method?: unknown; url?: unknown } | undefined;
        if (
          typeof request?.method !== "string" ||
          typeof request.url !== "string" ||
          !/^https?:\/\//i.test(request.url) ||
          typeof event.wallTime !== "number" ||
          !Number.isFinite(event.wallTime)
        )
          return;
        const startedAt = event.wallTime * 1_000;
        const type = typeof event.type === "string" ? event.type : undefined;
        if (frameId && type === "Document") {
          this.#frameNavigation(tabId).set(frameId, { startedAt });
        }
        if (this.#requests.length >= MAX_REQUESTS) {
          this.#droppedRequests++;
          return;
        }
        const documentUrl =
          typeof event.documentURL === "string" ? redactUrl(event.documentURL) : undefined;
        const navigation = frameId ? this.#navigation.get(tabId)?.get(frameId) : undefined;
        const captured: RequestCapture = {
          origin: previousHop?.origin ?? {
            tabId,
            frameId,
            startedAt,
            documentUrl,
            routeChangedAt:
              navigation?.route?.url === documentUrl ? navigation?.route?.observedAt : undefined,
            navigationStartedAt: navigation?.startedAt,
            type,
          },
          method: request.method.slice(0, 32),
          url: redactUrl(request.url),
          status: null,
        };
        this.#requests.push(captured);
        this.#pending.set(key, captured);
        break;
      }
      case "Network.responseReceived": {
        const response = event.response as { status?: number } | undefined;
        if (pending && Number.isInteger(response?.status))
          pending.status = response?.status ?? null;
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.#pending.delete(key);
        break;
    }
  }
  #frameNavigation(tabId: number): Map<string, FrameNavigation> {
    let frames = this.#navigation.get(tabId);
    if (!frames) {
      frames = new Map();
      this.#navigation.set(tabId, frames);
    }
    return frames;
  }

  #noteNavigation(
    tabId: number,
    frameId: string | undefined,
    method: string,
    event: Record<string, unknown>,
  ): void {
    if (method === "Page.navigatedWithinDocument" && frameId && typeof event.url === "string") {
      const frames = this.#frameNavigation(tabId);
      frames.set(frameId, {
        startedAt: frames.get(frameId)?.startedAt,
        route: { url: redactUrl(event.url), observedAt: Date.now() },
      });
    } else if (method === "Page.frameDetached" && frameId) {
      this.#navigation.get(tabId)?.delete(frameId);
    } else if (method === "Page.frameNavigated" || method === "Page.documentOpened") {
      const frame = event.frame as { id?: unknown } | undefined;
      if (typeof frame?.id !== "string") return;
      const navigation = this.#navigation.get(tabId)?.get(frame.id);
      if (navigation) navigation.route = undefined;
    }
  }
}

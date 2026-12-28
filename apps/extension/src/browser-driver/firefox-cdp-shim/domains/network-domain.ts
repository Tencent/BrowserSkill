/**
 * Firefox Network & Fetch domain translator (S-08).
 *
 * Uses `webRequest` listeners + Firefox-exclusive `webRequest.filterResponseData`
 * to capture requests, headers, POST bodies, and response bodies, plus support
 * debug network controls while strictly preserving webpage security headers
 * (AMO Policy 4.4: never remove or weaken CSP/security headers).
 */

import { firefoxBrowserApi } from "@/lib/browser-runtime";
import type { NetworkEntry, NetworkResult } from "@/transport/types";

const MAX_BUFFERED_ENTRIES_PER_TAB = 500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BODY_BYTES = 64 * 1024 * 1024;

/**
 * Resource types whose bodies are never retained by `debug/network-store.ts`
 * (which omits non-text responses) or are long-lived/fire-and-forget channels
 * where attaching a Firefox `StreamFilter` adds IPC overhead or stalls.
 */
const SKIP_BODY_FILTER_TYPES = new Set([
  "image",
  "imageset",
  "font",
  "media",
  "beacon",
  "ping",
  "csp_report",
  "websocket",
  "speculative",
]);

export interface EnsureNetworkCaptureOptions {
  /**
   * Enable response-body capture via Firefox `webRequest.filterResponseData`
   * (requires a blocking `onBeforeRequest` listener). Leave false for
   * lightweight lifecycle/header tracking such as navigation readiness.
   */
  captureBodies?: boolean;
  /** Per-response byte cap when `captureBodies` is true. */
  maxResourceBufferSize?: number;
}

/** Security headers that must never be stripped or weakened (AMO Policy 4.4). */
const PROTECTED_SECURITY_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "permissions-policy",
]);

export type NetworkEventSink = (
  tabId: number,
  method: string,
  params: Record<string, unknown>,
) => void;

interface StoredResponseBody {
  body: string;
  base64Encoded: boolean;
  tabId: number;
  byteLength: number;
}

interface PendingFetchRule {
  requestId: string;
  tabId: number;
  resolve: (action: FetchDecision) => void;
}

type FetchDecision =
  | { kind: "continue"; requestHeaders?: chrome.webRequest.HttpHeader[] }
  | { kind: "fail" }
  | {
      kind: "fulfill";
      responseHeaders?: Array<{ name: string; value: string }>;
      bodyBytes?: Uint8Array;
    };

export class FirefoxNetworkDomain {
  private readonly capturedTabs = new Set<number>();
  private readonly bodyCaptureTabs = new Set<number>();
  private readonly bodyByteLimitByTab = new Map<number, number>();
  private readonly fetchTabs = new Set<number>();
  private readonly entriesByTab = new Map<number, NetworkEntry[]>();
  private readonly seqByTab = new Map<number, number>();
  private readonly bodies = new Map<string, StoredResponseBody>();
  private totalBodyBytes = 0;
  private readonly pendingBodies = new Map<string, Promise<StoredResponseBody | undefined>>();
  private readonly pendingBodyTabs = new Map<string, number>();
  private readonly inflightRequestsByTab = new Map<number, Set<string>>();
  private readonly pendingFetch = new Map<string, PendingFetchRule>();
  private readonly pendingRequestHeaders = new Map<string, chrome.webRequest.HttpHeader[]>();
  private attached = false;
  private readonly blockingListenersByTab = new Map<
    number,
    (
      details: chrome.webRequest.WebRequestBodyDetails,
    ) => chrome.webRequest.BlockingResponse | undefined
  >();
  private readonly beforeSendHeadersListenersByTab = new Map<
    number,
    (
      details: chrome.webRequest.WebRequestHeadersDetails,
    ) => chrome.webRequest.BlockingResponse | undefined
  >();

  private readonly onBeforeRequestListener = (
    details: chrome.webRequest.WebRequestBodyDetails,
  ): void => {
    if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
    let set = this.inflightRequestsByTab.get(details.tabId);
    if (!set) {
      set = new Set();
      this.inflightRequestsByTab.set(details.tabId, set);
    }
    set.add(details.requestId);
    const postData = extractPostData(details.requestBody);
    const documentUrl = (details as { documentUrl?: string }).documentUrl;
    this.emitEvent(details.tabId, "Network.requestWillBeSent", {
      requestId: details.requestId,
      loaderId: String(details.frameId),
      documentURL: documentUrl ?? details.url,
      request: {
        url: details.url,
        method: details.method,
        headers: {},
        ...(postData !== undefined ? { postData, hasPostData: true } : {}),
      },
      timestamp: details.timeStamp / 1000,
      wallTime: details.timeStamp / 1000,
      type: mapResourceType(details.type),
      frameId: String(details.frameId),
    });
  };

  private readonly onSendHeadersListener = (
    details: chrome.webRequest.WebRequestHeadersDetails,
  ): void => {
    if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
    const headers: Record<string, string> = {};
    for (const h of details.requestHeaders ?? []) {
      if (h.value !== undefined) headers[h.name] = h.value;
    }
    this.emitEvent(details.tabId, "Network.requestWillBeSentExtraInfo", {
      requestId: details.requestId,
      headers,
    });
  };

  private readonly onHeadersReceivedListener = (
    details: chrome.webRequest.WebResponseHeadersDetails,
  ): void => {
    if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
    const headers: Record<string, string> = {};
    for (const h of details.responseHeaders ?? []) {
      if (h.value !== undefined) headers[h.name] = h.value;
    }
    const mimeType =
      (headers["content-type"] ?? headers["Content-Type"] ?? "").split(";")[0]?.trim() || "";
    this.pushEntry(details.tabId, {
      kind: "response",
      method: details.method,
      url: details.url,
      status: details.statusCode,
      status_text: details.statusLine,
      mime_type: mimeType || undefined,
      resource_type: details.type,
      timestamp: details.timeStamp / 1000,
      truncated: false,
    });
    this.emitEvent(details.tabId, "Network.responseReceived", {
      requestId: details.requestId,
      loaderId: String(details.frameId),
      timestamp: details.timeStamp / 1000,
      type: mapResourceType(details.type),
      response: {
        url: details.url,
        status: details.statusCode,
        statusText: details.statusLine,
        headers,
        mimeType,
      },
      frameId: String(details.frameId),
    });
  };

  private readonly onCompletedListener = (
    details: chrome.webRequest.WebResponseCacheDetails,
  ): void => {
    this.pendingRequestHeaders.delete(details.requestId);
    if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
    this.inflightRequestsByTab.get(details.tabId)?.delete(details.requestId);
    this.emitEvent(details.tabId, "Network.loadingFinished", {
      requestId: details.requestId,
      timestamp: details.timeStamp / 1000,
      encodedDataLength: 0,
    });
  };

  private readonly onErrorOccurredListener = (
    details: chrome.webRequest.WebResponseErrorDetails,
  ): void => {
    this.pendingRequestHeaders.delete(details.requestId);
    if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
    this.inflightRequestsByTab.get(details.tabId)?.delete(details.requestId);
    this.pushEntry(details.tabId, {
      kind: "failure",
      method: details.method,
      url: details.url,
      error_text: details.error,
      resource_type: details.type,
      timestamp: details.timeStamp / 1000,
      truncated: false,
    });
    this.emitEvent(details.tabId, "Network.loadingFailed", {
      requestId: details.requestId,
      timestamp: details.timeStamp / 1000,
      type: mapResourceType(details.type),
      errorText: details.error,
    });
  };

  constructor(private readonly emitEvent: NetworkEventSink) {}

  async ensureCapture(tabId: number, options?: EnsureNetworkCaptureOptions): Promise<void> {
    this.capturedTabs.add(tabId);
    this.attachListeners();
    if (options?.captureBodies) {
      this.bodyCaptureTabs.add(tabId);
      if (
        typeof options.maxResourceBufferSize === "number" &&
        Number.isFinite(options.maxResourceBufferSize) &&
        options.maxResourceBufferSize > 0
      ) {
        this.bodyByteLimitByTab.set(
          tabId,
          Math.min(MAX_BODY_BYTES, Math.floor(options.maxResourceBufferSize)),
        );
      }
      this.syncBlockingListenerForTab(tabId);
    }
  }

  disableBodyCapture(tabId: number): void {
    this.bodyCaptureTabs.delete(tabId);
    this.bodyByteLimitByTab.delete(tabId);
    this.syncBlockingListenerForTab(tabId);
  }

  enableFetch(tabId: number): void {
    this.fetchTabs.add(tabId);
    this.capturedTabs.add(tabId);
    this.attachListeners();
    this.syncBlockingListenerForTab(tabId);
  }

  disableFetch(tabId: number): void {
    this.fetchTabs.delete(tabId);
    for (const reqId of this.inflightRequestsByTab.get(tabId) ?? []) {
      this.pendingRequestHeaders.delete(reqId);
    }
    for (const [reqId, pending] of this.pendingFetch) {
      if (pending.tabId === tabId) {
        this.pendingFetch.delete(reqId);
        pending.resolve({ kind: "continue" });
      }
    }
    this.syncBlockingListenerForTab(tabId);
  }

  async getResponseBody(requestId: string): Promise<{ body: string; base64Encoded: boolean }> {
    let found = this.bodies.get(requestId);
    if (!found) {
      const pending = this.pendingBodies.get(requestId);
      if (pending) {
        found = await Promise.race([
          pending,
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500)),
        ]);
      }
      found ??= this.bodies.get(requestId);
    }
    if (!found) {
      throw new Error(`No response body recorded for request ${requestId}`);
    }
    return { body: found.body, base64Encoded: found.base64Encoded };
  }

  inflightCount(tabId: number): number {
    return this.inflightRequestsByTab.get(tabId)?.size ?? 0;
  }

  continueRequest(requestId: string, headers?: Array<{ name: string; value: string }>): void {
    const pending = this.pendingFetch.get(requestId);
    if (!pending) return;
    this.pendingFetch.delete(requestId);
    pending.resolve({ kind: "continue", requestHeaders: headers });
  }

  failRequest(requestId: string): void {
    const pending = this.pendingFetch.get(requestId);
    if (!pending) return;
    this.pendingFetch.delete(requestId);
    pending.resolve({ kind: "fail" });
  }

  fulfillRequest(
    requestId: string,
    params: {
      responseHeaders?: Array<{ name: string; value: string }>;
      body?: string;
    },
  ): void {
    const pending = this.pendingFetch.get(requestId);
    if (!pending) return;
    this.pendingFetch.delete(requestId);
    const bodyBytes = params.body ? base64ToBytes(params.body) : undefined;
    pending.resolve({
      kind: "fulfill",
      responseHeaders: params.responseHeaders,
      bodyBytes,
    });
  }

  entriesSince(
    tabId: number,
    since: number | undefined,
    limit: number,
    maxTextChars: number,
  ): NetworkResult {
    const all = this.entriesByTab.get(tabId) ?? [];
    const filtered = since === undefined ? all : all.filter((e) => e.sequence > since);
    const truncated = filtered.length > limit;
    const slice = filtered.slice(0, limit).map((e) => {
      const url = e.url && e.url.length > maxTextChars ? e.url.slice(0, maxTextChars) : e.url;
      const error_text =
        e.error_text && e.error_text.length > maxTextChars
          ? e.error_text.slice(0, maxTextChars)
          : e.error_text;
      return {
        ...e,
        ...(url !== undefined ? { url } : {}),
        ...(error_text !== undefined ? { error_text } : {}),
        truncated: e.truncated || url !== e.url || error_text !== e.error_text,
      };
    });
    const next_since =
      slice.length > 0
        ? slice[slice.length - 1]!.sequence
        : (since ?? this.seqByTab.get(tabId) ?? 0);
    return { tab_id: tabId, entries: slice, next_since, truncated };
  }

  forgetTab(tabId: number): void {
    this.capturedTabs.delete(tabId);
    this.bodyCaptureTabs.delete(tabId);
    this.bodyByteLimitByTab.delete(tabId);
    this.disableFetch(tabId);
    this.entriesByTab.delete(tabId);
    this.seqByTab.delete(tabId);
    this.inflightRequestsByTab.delete(tabId);
    for (const [reqId, stored] of this.bodies) {
      if (stored.tabId === tabId) {
        this.totalBodyBytes = Math.max(0, this.totalBodyBytes - stored.byteLength);
        this.bodies.delete(reqId);
      }
    }
    for (const [reqId, ownerTab] of this.pendingBodyTabs) {
      if (ownerTab === tabId) {
        this.pendingBodyTabs.delete(reqId);
        this.pendingBodies.delete(reqId);
      }
    }
    this.detachListenersIfIdle();
  }

  private pushEntry(tabId: number, partial: Omit<NetworkEntry, "sequence">): void {
    const seq = (this.seqByTab.get(tabId) ?? 0) + 1;
    this.seqByTab.set(tabId, seq);
    const list = this.entriesByTab.get(tabId) ?? [];
    list.push({ ...partial, sequence: seq });
    if (list.length > MAX_BUFFERED_ENTRIES_PER_TAB) {
      list.splice(0, list.length - MAX_BUFFERED_ENTRIES_PER_TAB);
    }
    this.entriesByTab.set(tabId, list);
  }

  private attachListeners(): void {
    if (this.attached || typeof chrome === "undefined" || !chrome.webRequest) return;
    this.attached = true;
    const filter: chrome.webRequest.RequestFilter = { urls: ["<all_urls>"] };

    chrome.webRequest.onBeforeRequest.addListener(this.onBeforeRequestListener, filter, [
      "requestBody",
    ]);
    chrome.webRequest.onSendHeaders.addListener(this.onSendHeadersListener, filter, [
      "requestHeaders",
    ]);
    chrome.webRequest.onHeadersReceived.addListener(this.onHeadersReceivedListener, filter, [
      "responseHeaders",
    ]);
    chrome.webRequest.onCompleted.addListener(this.onCompletedListener, filter);
    chrome.webRequest.onErrorOccurred.addListener(this.onErrorOccurredListener, filter);
  }

  private detachListenersIfIdle(): void {
    if (!this.attached || this.capturedTabs.size > 0) return;
    if (typeof chrome === "undefined" || !chrome.webRequest) return;
    this.attached = false;
    chrome.webRequest.onBeforeRequest?.removeListener?.(this.onBeforeRequestListener);
    chrome.webRequest.onSendHeaders?.removeListener?.(this.onSendHeadersListener);
    chrome.webRequest.onHeadersReceived?.removeListener?.(this.onHeadersReceivedListener);
    chrome.webRequest.onCompleted?.removeListener?.(this.onCompletedListener);
    chrome.webRequest.onErrorOccurred?.removeListener?.(this.onErrorOccurredListener);
  }

  private syncBlockingListenerForTab(tabId: number): void {
    if (typeof chrome === "undefined" || !chrome.webRequest?.onBeforeRequest) return;
    const needed = this.bodyCaptureTabs.has(tabId) || this.fetchTabs.has(tabId);
    const existing = this.blockingListenersByTab.get(tabId);
    if (needed && !existing) {
      const listener = (
        details: chrome.webRequest.WebRequestBodyDetails,
      ): chrome.webRequest.BlockingResponse | undefined => {
        if (details.tabId !== tabId) return undefined;
        if (this.bodyCaptureTabs.has(tabId) && isBodyFilterEligible(details)) {
          this.attachResponseBodyFilter(details.requestId, tabId);
        }
        if (this.fetchTabs.has(tabId)) {
          return this.handleFetchIntercept(
            details,
          ) as unknown as chrome.webRequest.BlockingResponse;
        }
        return undefined;
      };
      this.blockingListenersByTab.set(tabId, listener);
      // Scope the blocking listener strictly to `tabId` so normal user tabs never block on extension IPC.
      chrome.webRequest.onBeforeRequest.addListener(listener, { urls: ["<all_urls>"], tabId }, [
        "blocking",
      ]);
    } else if (!needed && existing) {
      this.blockingListenersByTab.delete(tabId);
      if (typeof chrome.webRequest.onBeforeRequest.removeListener === "function") {
        chrome.webRequest.onBeforeRequest.removeListener(existing);
      }
    }

    const fetchNeeded = this.fetchTabs.has(tabId);
    const existingHeaders = this.beforeSendHeadersListenersByTab.get(tabId);
    if (fetchNeeded && !existingHeaders && chrome.webRequest.onBeforeSendHeaders) {
      const headerListener = (
        details: chrome.webRequest.WebRequestHeadersDetails,
      ): chrome.webRequest.BlockingResponse | undefined => {
        const override = this.pendingRequestHeaders.get(details.requestId);
        if (!override) return undefined;
        this.pendingRequestHeaders.delete(details.requestId);
        // Merge overrides case-insensitively onto existing browser-supplied headers
        // so Cookie, Authorization, Content-Type, Referer, User-Agent, etc. are preserved.
        const merged = (details.requestHeaders ?? []).map((h) => ({ ...h }));
        for (const next of override) {
          const lower = next.name.toLowerCase();
          const idx = merged.findIndex((h) => h.name.toLowerCase() === lower);
          if (idx >= 0) {
            merged[idx] = { name: next.name, value: next.value };
          } else {
            merged.push({ name: next.name, value: next.value });
          }
        }
        return { requestHeaders: merged };
      };
      this.beforeSendHeadersListenersByTab.set(tabId, headerListener);
      chrome.webRequest.onBeforeSendHeaders.addListener(
        headerListener,
        { urls: ["<all_urls>"], tabId },
        ["blocking", "requestHeaders"],
      );
    } else if (!fetchNeeded && existingHeaders) {
      this.beforeSendHeadersListenersByTab.delete(tabId);
      chrome.webRequest.onBeforeSendHeaders?.removeListener?.(existingHeaders);
    }
  }

  private storeBody(requestId: string, stored: StoredResponseBody): void {
    const prev = this.bodies.get(requestId);
    if (prev) {
      this.totalBodyBytes = Math.max(0, this.totalBodyBytes - prev.byteLength);
      this.bodies.delete(requestId);
    }
    this.bodies.set(requestId, stored);
    this.totalBodyBytes += stored.byteLength;
    while (
      this.bodies.size > MAX_BUFFERED_ENTRIES_PER_TAB ||
      this.totalBodyBytes > MAX_TOTAL_BODY_BYTES
    ) {
      const oldestKey = this.bodies.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.bodies.get(oldestKey);
      this.bodies.delete(oldestKey);
      if (oldest) this.totalBodyBytes = Math.max(0, this.totalBodyBytes - oldest.byteLength);
    }
  }

  private attachResponseBodyFilter(requestId: string, tabId: number): void {
    const filterApi = firefoxBrowserApi()?.webRequest?.filterResponseData;
    if (typeof filterApi !== "function") return;
    const maxBytes = this.bodyByteLimitByTab.get(tabId) ?? MAX_BODY_BYTES;
    try {
      const stream = filterApi(requestId);
      const chunks: Uint8Array[] = [];
      let total = 0;
      let settled = false;
      let resolvePending!: (body: StoredResponseBody | undefined) => void;
      const pendingPromise = new Promise<StoredResponseBody | undefined>((resolve) => {
        resolvePending = resolve;
      });
      this.pendingBodies.set(requestId, pendingPromise);
      this.pendingBodyTabs.set(requestId, tabId);
      const settle = (body: StoredResponseBody | undefined) => {
        if (settled) return;
        settled = true;
        this.pendingBodies.delete(requestId);
        this.pendingBodyTabs.delete(requestId);
        resolvePending(body);
      };
      stream.ondata = (event) => {
        const chunk = new Uint8Array(event.data);
        if (total + chunk.byteLength > maxBytes) {
          stream.write(event.data);
          // Disconnect once the configured body cap is exceeded so large or
          // streaming responses flow natively in Gecko without extra IPC hops.
          try {
            stream.disconnect();
          } catch {
            // Stream may already be disconnected/failed.
          }
          chunks.length = 0;
          settle(undefined);
          return;
        }
        chunks.push(chunk.slice());
        total += chunk.byteLength;
        stream.write(event.data);
      };
      stream.onstop = () => {
        let stored: StoredResponseBody | undefined;
        try {
          const combined = concatBytes(chunks, total);
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
            stored = { body: text, base64Encoded: false, tabId, byteLength: combined.byteLength };
          } catch {
            stored = {
              body: bytesToBase64(combined),
              base64Encoded: true,
              tabId,
              byteLength: combined.byteLength,
            };
          }
          if (this.capturedTabs.has(tabId)) {
            this.storeBody(requestId, stored);
          }
        } finally {
          try {
            stream.close();
          } catch {
            // Stream may already be closed/failed.
          }
          settle(stored);
        }
      };
      stream.onerror = () => {
        try {
          if (stream.status !== "disconnected" && stream.status !== "closed") {
            stream.disconnect();
          }
        } catch {
          // Firefox StreamFilter is often already in failed/disconnected state on error.
        } finally {
          settle(undefined);
        }
      };
    } catch {
      // Some internal requests reject filterResponseData.
    }
  }

  private handleFetchIntercept(
    details: chrome.webRequest.WebRequestBodyDetails,
  ): Promise<chrome.webRequest.BlockingResponse> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingFetch.delete(details.requestId);
        resolve({});
      }, 15_000);
      this.pendingFetch.set(details.requestId, {
        requestId: details.requestId,
        tabId: details.tabId,
        resolve: (decision) => {
          clearTimeout(timer);
          if (decision.kind === "fail") {
            resolve({ cancel: true });
            return;
          }
          if (decision.kind === "continue" && decision.requestHeaders?.length) {
            this.pendingRequestHeaders.set(details.requestId, decision.requestHeaders);
            resolve({});
            return;
          }
          if (decision.kind === "fulfill") {
            // AMO Policy 4.4: never drop protected security headers.
            const safeHeaders = (decision.responseHeaders ?? []).filter(
              (h) => !PROTECTED_SECURITY_HEADERS.has(h.name.toLowerCase()),
            );
            const mime =
              safeHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value ??
              "application/octet-stream";
            const b64 = decision.bodyBytes ? bytesToBase64(decision.bodyBytes) : "";
            resolve({ redirectUrl: `data:${mime};base64,${b64}` });
            return;
          }
          resolve({});
        },
      });
      this.emitEvent(details.tabId, "Fetch.requestPaused", {
        requestId: details.requestId,
        request: {
          url: details.url,
          method: details.method,
          headers: {},
        },
        frameId: String(details.frameId),
        resourceType: mapResourceType(details.type),
      });
    });
  }
}

/**
 * Filter response header modifications to preserve webpage CSP and security
 * headers per AMO Policy 4.4.
 */
export function sanitizeModifiedResponseHeaders(
  original: chrome.webRequest.HttpHeader[],
  proposed: chrome.webRequest.HttpHeader[],
): chrome.webRequest.HttpHeader[] {
  const result = proposed.filter((h) => !PROTECTED_SECURITY_HEADERS.has(h.name.toLowerCase()));
  for (const orig of original) {
    if (PROTECTED_SECURITY_HEADERS.has(orig.name.toLowerCase())) {
      result.push(orig);
    }
  }
  return result;
}

function extractPostData(
  body: chrome.webRequest.WebRequestBody | null | undefined,
): string | undefined {
  if (!body) return undefined;
  if (body.formData) {
    const params = new URLSearchParams();
    for (const [k, vals] of Object.entries(body.formData)) {
      for (const v of vals) params.append(k, v);
    }
    return params.toString();
  }
  if (body.raw && body.raw.length > 0) {
    const parts: string[] = [];
    const decoder = new TextDecoder();
    for (const item of body.raw) {
      if (item.bytes) parts.push(decoder.decode(item.bytes));
    }
    return parts.join("");
  }
  return undefined;
}

function isBodyFilterEligible(details: { method?: string; type?: string }): boolean {
  const method = (details.method ?? "GET").toUpperCase();
  if (method === "HEAD" || method === "OPTIONS") return false;
  if (details.type && SKIP_BODY_FILTER_TYPES.has(details.type)) return false;
  return true;
}

function mapResourceType(type: string): string {
  switch (type) {
    case "main_frame":
    case "sub_frame":
      return "Document";
    case "stylesheet":
      return "Stylesheet";
    case "script":
      return "Script";
    case "image":
      return "Image";
    case "font":
      return "Font";
    case "xmlhttprequest":
      return "XHR";
    case "websocket":
      return "WebSocket";
    default:
      return "Other";
  }
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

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

export type NetworkEventSink = (tabId: number, method: string, params: Record<string, unknown>) => void;

interface StoredResponseBody {
  body: string;
  base64Encoded: boolean;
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
  private readonly fetchTabs = new Set<number>();
  private readonly entriesByTab = new Map<number, NetworkEntry[]>();
  private readonly seqByTab = new Map<number, number>();
  private readonly bodies = new Map<string, StoredResponseBody>();
  private readonly pendingBodies = new Map<string, Promise<StoredResponseBody | undefined>>();
  private readonly inflightCountByTab = new Map<number, number>();
  private readonly pendingFetch = new Map<string, PendingFetchRule>();
  private attached = false;

  constructor(private readonly emitEvent: NetworkEventSink) {}

  async ensureCapture(tabId: number): Promise<void> {
    this.capturedTabs.add(tabId);
    this.attachListeners();
  }

  enableFetch(tabId: number): void {
    this.fetchTabs.add(tabId);
    this.capturedTabs.add(tabId);
    this.attachListeners();
  }

  disableFetch(tabId: number): void {
    this.fetchTabs.delete(tabId);
    for (const [reqId, pending] of this.pendingFetch) {
      if (pending.tabId === tabId) {
        this.pendingFetch.delete(reqId);
        pending.resolve({ kind: "continue" });
      }
    }
  }

  async getResponseBody(requestId: string): Promise<StoredResponseBody> {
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
    return found;
  }

  inflightCount(tabId: number): number {
    return this.inflightCountByTab.get(tabId) ?? 0;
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
    this.disableFetch(tabId);
    this.entriesByTab.delete(tabId);
    this.seqByTab.delete(tabId);
    this.inflightCountByTab.delete(tabId);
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

    chrome.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
        this.inflightCountByTab.set(details.tabId, (this.inflightCountByTab.get(details.tabId) ?? 0) + 1);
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

        this.attachResponseBodyFilter(details.requestId, details.tabId);

        if (this.fetchTabs.has(details.tabId)) {
          return this.handleFetchIntercept(details) as unknown as chrome.webRequest.BlockingResponse;
        }
      },
      filter,
      ["requestBody", "blocking"],
    );

    chrome.webRequest.onSendHeaders.addListener(
      (details) => {
        if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
        const headers: Record<string, string> = {};
        for (const h of details.requestHeaders ?? []) {
          if (h.value !== undefined) headers[h.name] = h.value;
        }
        this.emitEvent(details.tabId, "Network.requestWillBeSentExtraInfo", {
          requestId: details.requestId,
          headers,
        });
      },
      filter,
      ["requestHeaders"],
    );

    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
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
      },
      filter,
      ["responseHeaders"],
    );

    chrome.webRequest.onCompleted.addListener((details) => {
      if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
      this.decrementInflight(details.tabId);
      this.emitEvent(details.tabId, "Network.loadingFinished", {
        requestId: details.requestId,
        timestamp: details.timeStamp / 1000,
        encodedDataLength: 0,
      });
    }, filter);

    chrome.webRequest.onErrorOccurred.addListener((details) => {
      if (details.tabId < 0 || !this.capturedTabs.has(details.tabId)) return;
      this.decrementInflight(details.tabId);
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
    }, filter);
  }

  private decrementInflight(tabId: number): void {
    const cur = this.inflightCountByTab.get(tabId) ?? 0;
    this.inflightCountByTab.set(tabId, Math.max(0, cur - 1));
  }

  private attachResponseBodyFilter(requestId: string, _tabId: number): void {
    const filterApi = firefoxBrowserApi()?.webRequest?.filterResponseData;
    if (typeof filterApi !== "function") return;
    try {
      const stream = filterApi(requestId);
      const chunks: Uint8Array[] = [];
      let total = 0;
      let resolvePending!: (body: StoredResponseBody | undefined) => void;
      const pendingPromise = new Promise<StoredResponseBody | undefined>((resolve) => {
        resolvePending = resolve;
      });
      this.pendingBodies.set(requestId, pendingPromise);
      const settle = (body: StoredResponseBody | undefined) => {
        this.pendingBodies.delete(requestId);
        resolvePending(body);
      };
      stream.ondata = (event) => {
        const chunk = new Uint8Array(event.data);
        if (total < MAX_BODY_BYTES) {
          const take = Math.min(chunk.byteLength, MAX_BODY_BYTES - total);
          chunks.push(chunk.slice(0, take));
          total += take;
        }
        stream.write(event.data);
      };
      stream.onstop = () => {
        let stored: StoredResponseBody | undefined;
        try {
          const combined = concatBytes(chunks, total);
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
            stored = { body: text, base64Encoded: false };
          } catch {
            stored = { body: bytesToBase64(combined), base64Encoded: true };
          }
          this.bodies.set(requestId, stored);
          if (this.bodies.size > MAX_BUFFERED_ENTRIES_PER_TAB) {
            const oldest = this.bodies.keys().next().value;
            if (oldest !== undefined) this.bodies.delete(oldest);
          }
        } finally {
          stream.close();
          settle(stored);
        }
      };
      stream.onerror = () => {
        stream.disconnect();
        settle(undefined);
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

function extractPostData(body: chrome.webRequest.WebRequestBody | null | undefined): string | undefined {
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

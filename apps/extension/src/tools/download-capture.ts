// Order-independent coordinator for one browser download. CDP supplies the
// exact target/frame intent while chrome.downloads supplies the download id
// and filename routing hook; neither event is assumed to arrive first. A click
// that opens a new tab (for example `target="_blank"` to an attachment) emits
// no CDP intent on the clicked target, so a navigation target that the clicked
// tab opens after mouse press supplies the intent URL instead.

import type { FrameDocumentGraph, FrameDocumentHandle } from "@/browser-driver/frame-handles";
import type { ClickResult, RpcError, TransferEffectState } from "@/transport/types";
import { transferError } from "./errors";
import { type CdpRunner, isRpcError } from "./shared";
import { waitBounded } from "./transfer-transaction";

const CORRELATION_GRACE_MS = 750;
const UNIQUE_SETTLE_MS = 50;
const SIZE_POLL_MS = 250;
const CLEANUP_TIMEOUT_MS = 1_000;

type DeterminingFilenameListener = (
  item: chrome.downloads.DownloadItem,
  suggest: (suggestion?: chrome.downloads.DownloadFilenameSuggestion) => void,
) => void | true;

interface ListenerEvent<T> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
}

export interface DownloadsApi {
  onCreated: ListenerEvent<(item: chrome.downloads.DownloadItem) => void>;
  onChanged: ListenerEvent<(delta: chrome.downloads.DownloadDelta) => void>;
  /** Chromium-only filename routing hook; absent in Firefox WebExtensions. */
  onDeterminingFilename?: ListenerEvent<DeterminingFilenameListener>;
  /** Optional download launcher used as Firefox fallback when `onDeterminingFilename` is unavailable. */
  download?: (
    options: chrome.downloads.DownloadOptions & { incognito?: boolean },
  ) => Promise<number>;
  search(query: chrome.downloads.DownloadQuery): Promise<chrome.downloads.DownloadItem[]>;
  cancel(downloadId: number): Promise<void>;
  removeFile(downloadId: number): Promise<void>;
}

export const chromeDownloadsApi: DownloadsApi = {
  get onCreated() {
    return chrome.downloads.onCreated;
  },
  get onChanged() {
    return chrome.downloads.onChanged;
  },
  get onDeterminingFilename() {
    return chrome.downloads?.onDeterminingFilename;
  },
  download: (options) => chrome.downloads.download(options),
  search: (query) => chrome.downloads.search(query),
  cancel: (id) => chrome.downloads.cancel(id),
  removeFile: (id) => chrome.downloads.removeFile(id),
};

export interface NavigationTargetsApi {
  onCreatedNavigationTarget: ListenerEvent<
    (details: chrome.webNavigation.WebNavigationSourceCallbackDetails) => void
  >;
}

export const chromeNavigationTargetsApi: NavigationTargetsApi = {
  get onCreatedNavigationTarget() {
    return chrome.webNavigation.onCreatedNavigationTarget;
  },
};

export interface DownloadCaptureOptions {
  cdp: CdpRunner;
  handle: FrameDocumentHandle;
  expectedFrameId?: string;
  downloads: DownloadsApi;
  navigationTargets?: NavigationTargetsApi;
  browserRelativeDir: string;
  maxByteSize?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Input revocation may keep a download whose id was already attributed. */
  inputSignal?: AbortSignal;
  /** `markDispatched` must be called immediately before the mouse press is sent. */
  trigger(markDispatched: () => void, signal: AbortSignal): Promise<ClickResult | RpcError>;
  /** Retire the trigger and release any held input within this cleanup deadline. */
  cleanupTrigger?(deadline: number): Promise<void>;
}

export interface DownloadCaptureResult {
  click: ClickResult;
  item: chrome.downloads.DownloadItem;
}

interface DownloadIntent {
  url: string;
  suggestedFilename: string;
  frameId?: string;
}

interface DownloadCandidate {
  item: chrome.downloads.DownloadItem;
  suggest: (suggestion?: chrome.downloads.DownloadFilenameSuggestion) => void;
  suggested: boolean;
  afterDispatch: boolean;
  graceExpired?: boolean;
  graceTimer: ReturnType<typeof setTimeout>;
}

function safeBasename(filename: string): string {
  const basename = filename.split(/[\\/]/).pop()?.trim();
  return basename && basename !== "." && basename !== ".." ? basename : "download";
}

function basenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    if (segment) return decodeURIComponent(segment);
  } catch {
    // Ignore malformed URLs.
  }
  return "download";
}

function resolveDownloadBasename(
  item: chrome.downloads.DownloadItem,
  intent: DownloadIntent | undefined,
): string {
  if (intent?.suggestedFilename) return safeBasename(intent.suggestedFilename);
  if (item.filename) return safeBasename(item.filename);
  return safeBasename(basenameFromUrl(item.finalUrl || item.url));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isInBrowserRelativeDir(filename: string, browserRelativeDir: string): boolean {
  const parent = filename.split(/[\\/]/).slice(0, -1);
  const expected = browserRelativeDir.split("/");
  return parent.slice(-expected.length).join("/") === browserRelativeDir;
}

function urlOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : undefined;
  } catch {
    return undefined;
  }
}

function matchesIntent(item: chrome.downloads.DownloadItem, intent: DownloadIntent): boolean {
  const urlMatches = item.url === intent.url || item.finalUrl === intent.url;
  return urlMatches && safeBasename(item.filename) === safeBasename(intent.suggestedFilename);
}

function matchesPopupUrl(item: chrome.downloads.DownloadItem, popupUrls: Set<string>): boolean {
  return popupUrls.has(item.url) || popupUrls.has(item.finalUrl);
}

function knownSize(item: chrome.downloads.DownloadItem): number | undefined {
  if (item.fileSize >= 0) return item.fileSize;
  if (item.totalBytes >= 0) return item.totalBytes;
  return undefined;
}

function captureError(
  message: string,
  effectState: TransferEffectState,
  phase: string,
  cleanupFailed = false,
): RpcError {
  return transferError("cdp_failed", "download_capture_failed", message, {
    effectState,
    phase,
    ...(cleanupFailed ? { cleanupState: "failed" } : {}),
  });
}

async function cleanupClaimedDownload(downloads: DownloadsApi, downloadId: number): Promise<void> {
  const lookup = async () => (await downloads.search({ id: downloadId }))[0];
  const item = await lookup();
  if (!item || item.state === "interrupted") return;
  if (item.state === "complete") {
    await downloads.removeFile(downloadId);
    return;
  }

  try {
    await downloads.cancel(downloadId);
  } catch (cancelError) {
    // Completion can win the race after the lookup but before cancellation.
    // Reconcile against Chrome's authoritative state before declaring cleanup
    // failed so every terminal state has one explicit cleanup path.
    const reconciled = await lookup();
    if (!reconciled || reconciled.state === "interrupted") return;
    if (reconciled.state === "complete") {
      await downloads.removeFile(downloadId);
      return;
    }
    throw cancelError;
  }
}

export async function captureBrowserDownload(
  options: DownloadCaptureOptions,
): Promise<DownloadCaptureResult | RpcError> {
  const deadline = Date.now() + options.timeoutMs;
  const triggerController = new AbortController();
  let click: ClickResult | undefined;
  let intent: DownloadIntent | undefined;
  let dispatched = false;
  const popupUrls = new Set<string>();
  let capturedId: number | undefined;
  let settled = false;
  let succeeded = false;
  let preserveOutsideDownload = false;
  let failureResult: RpcError | undefined;
  let uniquenessTimer: ReturnType<typeof setTimeout> | undefined;
  let operationTimer: ReturnType<typeof setTimeout> | undefined;
  let sizePoll: ReturnType<typeof setInterval> | undefined;
  const candidates = new Map<number, DownloadCandidate>();
  const createdItems = new Map<number, chrome.downloads.DownloadItem>();

  let resolveCompletion!: (item: chrome.downloads.DownloadItem) => void;
  let rejectCompletion!: (error: Error) => void;
  const completion = new Promise<chrome.downloads.DownloadItem>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  // The trigger may still be pending when timeout, abort or attribution fails.
  void completion.catch(() => undefined);
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    triggerController.abort();
    rejectCompletion(error);
  };
  const complete = (item: chrome.downloads.DownloadItem) => {
    if (settled) return;
    const size = knownSize(item);
    if (size !== undefined && options.maxByteSize !== undefined && size > options.maxByteSize) {
      fail(new Error(`download exceeds transfer limit ${options.maxByteSize}`));
      return;
    }
    settled = true;
    resolveCompletion(item);
  };
  const suggestDefault = (candidate: DownloadCandidate) => {
    if (candidate.suggested) return;
    candidate.suggested = true;
    candidate.suggest();
  };
  const matchesCdpIntent = (candidate: DownloadCandidate): boolean =>
    intent !== undefined && matchesIntent(candidate.item, intent);
  // Pre-dispatch candidates cannot come from the click or popup triggered here.
  const attributable = (candidate: DownloadCandidate): boolean =>
    candidate.afterDispatch &&
    (matchesCdpIntent(candidate) || matchesPopupUrl(candidate.item, popupUrls));
  const matchingCandidates = (): DownloadCandidate[] =>
    [...candidates.values()].filter((candidate) => !candidate.suggested && attributable(candidate));

  const claimUnique = () => {
    uniquenessTimer = undefined;
    if (settled || capturedId !== undefined) return;
    const matches = matchingCandidates();
    if (matches.length !== 1) {
      if (matches.length > 1) {
        for (const candidate of matches) suggestDefault(candidate);
        fail(new Error("download attribution is ambiguous"));
      }
      return;
    }
    const candidate = matches[0];
    candidate.suggested = true;
    clearTimeout(candidate.graceTimer);
    capturedId = candidate.item.id;
    // Release any other unrelated concurrent downloads immediately instead of
    // stalling their Chrome filename suggestion until this transfer finishes.
    for (const other of [...candidates.values()]) {
      if (other.item.id === candidate.item.id) continue;
      clearTimeout(other.graceTimer);
      suggestDefault(other);
      candidates.delete(other.item.id);
    }
    const filename =
      intent && matchesCdpIntent(candidate) ? intent.suggestedFilename : candidate.item.filename;
    candidate.suggest({
      filename: `${options.browserRelativeDir}/${safeBasename(filename)}`,
      conflictAction: "overwrite",
    });
    const size = knownSize(candidate.item);
    if (size !== undefined && options.maxByteSize !== undefined && size > options.maxByteSize) {
      fail(new Error(`download exceeds transfer limit ${options.maxByteSize}`));
      return;
    }
    const created = createdItems.get(candidate.item.id);
    if (created?.state === "interrupted") {
      fail(new Error(created.error ?? "download interrupted"));
    } else if (created?.state === "complete") {
      complete(created);
    }
  };
  const reconcile = () => {
    if (settled || capturedId !== undefined) return;
    const matches = matchingCandidates();
    if (matches.length > 1) {
      for (const candidate of matches) suggestDefault(candidate);
      fail(new Error("download attribution is ambiguous"));
      return;
    }
    if (matches.length === 1 && !uniquenessTimer) {
      uniquenessTimer = setTimeout(claimUnique, UNIQUE_SETTLE_MS);
    }
  };

  const determiningApi = options.downloads.onDeterminingFilename;
  const hasDeterminingFilename =
    determiningApi !== undefined && typeof determiningApi.addListener === "function";
  const routedDownloadIds = new Set<number>();
  const reroutedOriginalIds = new Set<number>();
  const tempObjectUrls: string[] = [];
  let reroutingInFlight = false;
  let firefoxTabOrigin: string | undefined;
  let firefoxTabIncognito: boolean | undefined;
  const isRootFrameDownload =
    (!options.handle.frameId || options.handle.frameId === "0") &&
    (!options.expectedFrameId || options.expectedFrameId === "0");

  const matchesFirefoxDownload = (item: chrome.downloads.DownloadItem): boolean => {
    if (!dispatched) return false;
    if (item.byExtensionId) return false;
    if (
      firefoxTabIncognito !== undefined &&
      typeof item.incognito === "boolean" &&
      item.incognito !== firefoxTabIncognito
    ) {
      return false;
    }
    if (matchesPopupUrl(item, popupUrls)) return true;
    if (isRootFrameDownload && firefoxTabOrigin) {
      const refOrigin = urlOrigin(item.referrer);
      if (refOrigin && refOrigin !== firefoxTabOrigin) return false;
    }
    if (intent !== undefined) {
      return matchesIntent(item, intent);
    }
    return true;
  };

  const rerouteFirefoxDownload = async (origItem: chrome.downloads.DownloadItem): Promise<void> => {
    const size = knownSize(origItem);
    if (size !== undefined && options.maxByteSize !== undefined && size > options.maxByteSize) {
      await cleanupClaimedDownload(options.downloads, origItem.id).catch(() => undefined);
      fail(new Error(`download exceeds transfer limit ${options.maxByteSize}`));
      return;
    }
    if (
      origItem.filename &&
      isInBrowserRelativeDir(origItem.filename, options.browserRelativeDir)
    ) {
      capturedId = origItem.id;
      if (origItem.state === "interrupted") {
        fail(new Error(origItem.error ?? "download interrupted"));
      } else if (origItem.state === "complete") {
        complete(origItem);
      }
      return;
    }
    if (typeof options.downloads.download !== "function") {
      fail(
        new Error(
          "browser does not support downloads.onDeterminingFilename or downloads.download routing",
        ),
      );
      return;
    }
    const rawUrl = origItem.finalUrl || origItem.url;
    const base = resolveDownloadBasename(origItem, intent);
    const targetFilename = `${options.browserRelativeDir}/${base}`;
    let downloadUrl = rawUrl;
    let createdBlobUrl: string | undefined;
    const revokeBlobIfCreated = () => {
      if (!createdBlobUrl) return;
      const idx = tempObjectUrls.indexOf(createdBlobUrl);
      if (idx !== -1) tempObjectUrls.splice(idx, 1);
      try {
        URL.revokeObjectURL(createdBlobUrl);
      } catch {
        // Ignore.
      }
      createdBlobUrl = undefined;
    };
    try {
      if (rawUrl.startsWith("blob:")) {
        const blobData = await options.cdp.send<{
          bytesBase64?: string;
          mimeType?: string;
          byteLength?: number;
        }>(options.handle.tabId, "Page.readBlobUrl", {
          url: rawUrl,
          ...(options.handle.frameId ? { frameId: options.handle.frameId } : {}),
          ...(options.maxByteSize !== undefined ? { maxBytes: options.maxByteSize } : {}),
        });
        if (typeof blobData?.bytesBase64 !== "string") {
          throw new Error("failed to read blob download content from page");
        }
        const bytes = base64ToUint8Array(blobData.bytesBase64);
        if (options.maxByteSize !== undefined && bytes.byteLength > options.maxByteSize) {
          throw new Error(`download exceeds transfer limit ${options.maxByteSize}`);
        }
        const blob = new Blob([bytes as BlobPart], {
          type: blobData.mimeType || origItem.mime || "application/octet-stream",
        });
        downloadUrl = URL.createObjectURL(blob);
        createdBlobUrl = downloadUrl;
        tempObjectUrls.push(downloadUrl);
      }
      if (settled) {
        revokeBlobIfCreated();
        void cleanupClaimedDownload(options.downloads, origItem.id).catch(() => undefined);
        return;
      }
      const isIncognito = Boolean(firefoxTabIncognito || origItem.incognito);
      const routedId = await options.downloads.download({
        url: downloadUrl,
        filename: targetFilename,
        conflictAction: "overwrite",
        saveAs: false,
        ...(isIncognito ? { incognito: true } : {}),
      });
      routedDownloadIds.add(routedId);
      // Clean up the original default-directory download so we don't leave duplicates behind.
      void cleanupClaimedDownload(options.downloads, origItem.id).catch(() => undefined);
      if (settled) {
        revokeBlobIfCreated();
        void cleanupClaimedDownload(options.downloads, routedId).catch(() => undefined);
        return;
      }
      capturedId = routedId;
      const existing = createdItems.get(routedId);
      if (existing?.state === "interrupted") {
        fail(new Error(existing.error ?? "download interrupted"));
        return;
      }
      if (existing?.state === "complete") {
        complete(existing);
        return;
      }
      const [queried] = await options.downloads.search({ id: routedId });
      if (settled || !queried) return;
      if (queried.state === "interrupted") {
        fail(new Error(queried.error ?? "download interrupted"));
      } else if (queried.state === "complete") {
        complete(queried);
      }
    } catch (err) {
      void cleanupClaimedDownload(options.downloads, origItem.id).catch(() => undefined);
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  let pendingHierarchyChecks = 0;
  const expireCandidate = (candidate: DownloadCandidate) => {
    if (settled || capturedId !== undefined || !candidates.has(candidate.item.id)) return;
    if (pendingHierarchyChecks > 0) {
      candidate.graceExpired = true;
      return;
    }
    suggestDefault(candidate);
    candidates.delete(candidate.item.id);
    if (attributable(candidate) && capturedId === undefined) {
      fail(new Error("download correlation grace elapsed before unique attribution"));
    }
  };
  const determiningListener: DeterminingFilenameListener = (item, suggest) => {
    if (settled || capturedId !== undefined) {
      suggest();
      return;
    }
    const candidate: DownloadCandidate = {
      item,
      suggest,
      suggested: false,
      afterDispatch: dispatched,
      graceTimer: setTimeout(() => expireCandidate(candidate), CORRELATION_GRACE_MS),
    };
    candidates.set(item.id, candidate);
    reconcile();
    return true;
  };
  const createdListener = (item: chrome.downloads.DownloadItem) => {
    if (settled) return;
    createdItems.set(item.id, item);
    if (!hasDeterminingFilename) {
      if (routedDownloadIds.has(item.id)) {
        if (capturedId === item.id) {
          if (item.state === "interrupted") {
            fail(new Error(item.error ?? "download interrupted"));
          } else if (item.state === "complete") {
            complete(item);
          }
        }
        return;
      }
      if (
        capturedId === undefined &&
        !reroutingInFlight &&
        !reroutedOriginalIds.has(item.id) &&
        matchesFirefoxDownload(item)
      ) {
        reroutingInFlight = true;
        reroutedOriginalIds.add(item.id);
        void rerouteFirefoxDownload(item);
      }
      return;
    }
    if (capturedId !== item.id) return;
    if (item.state === "interrupted") {
      fail(new Error(item.error ?? "download interrupted"));
    } else if (item.state === "complete") {
      complete(item);
    }
  };
  const changedListener = async (delta: chrome.downloads.DownloadDelta) => {
    if (capturedId === undefined || delta.id !== capturedId || settled) return;
    if (delta.state?.current === "interrupted" || delta.error?.current) {
      fail(new Error(delta.error?.current ?? "download interrupted"));
      return;
    }
    if (delta.state?.current === "complete") {
      try {
        const [item] = await options.downloads.search({ id: delta.id });
        if (item) complete(item);
        else fail(new Error("completed download disappeared"));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };
  const onAbort = () => fail(new DOMException("aborted", "AbortError"));
  const onInputAbort = () => {
    triggerController.abort();
    // Before attribution, a later download might belong to the person instead.
    // Never capture or cancel it using the retired click's observation.
    if (capturedId === undefined) onAbort();
  };
  const navigationTargetListener = (
    details: chrome.webNavigation.WebNavigationSourceCallbackDetails,
  ) => {
    if (settled || !dispatched || details.sourceTabId !== options.handle.tabId) return;
    popupUrls.add(details.url);
    reconcile();
  };
  const targetFrameId = options.expectedFrameId || options.handle.frameId || undefined;
  const frameParents = new Map<string, string>();
  let hierarchyGraphPromise: Promise<FrameDocumentGraph | undefined> | undefined;
  const isDescendantOf = (frameId: string, ancestorId: string): boolean => {
    const seen = new Set<string>();
    let current: string | undefined = frameId;
    while (current && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      current = frameParents.get(current);
    }
    return false;
  };
  const recordIntent = (nextIntent: DownloadIntent) => {
    if (settled) return;
    if (capturedId !== undefined && options.inputSignal?.aborted) return;
    if (intent) {
      fail(new Error("download trigger produced more than one browser download intent"));
      return;
    }
    intent = nextIntent;
    reconcile();
  };
  const loadFrameHierarchy = (refresh = false): Promise<FrameDocumentGraph | undefined> => {
    if (refresh || !hierarchyGraphPromise) {
      const remaining = Math.max(1, deadline - Date.now());
      const budget = Math.min(remaining, 1_500);
      hierarchyGraphPromise = waitBounded(
        options.cdp.getFrameDocuments(options.handle.tabId, options.signal, {
          includeOwners: false,
          skipQuietWaitWhenIdle: true,
          childReadTimeoutMs: Math.min(budget, 500),
        }),
        Date.now() + budget,
        options.signal,
        "resolving download frame hierarchy timed out",
      )
        .then((graph) => {
          for (const frame of graph.frames) {
            if (frame.parentFrameId) frameParents.set(frame.frameId, frame.parentFrameId);
          }
          for (const unavailable of graph.unavailableFrames ?? []) {
            if (unavailable.parentFrameId) {
              frameParents.set(unavailable.frameId, unavailable.parentFrameId);
            }
          }
          return graph;
        })
        .catch(() => undefined);
    }
    return hierarchyGraphPromise;
  };
  const cdpSubscription = options.cdp.onEvent(options.handle.tabId, (source, method, raw) => {
    if (settled || source.tabId !== options.handle.tabId) return;
    if (method === "Page.frameAttached") {
      const attached = raw as { frameId?: unknown; parentFrameId?: unknown };
      if (typeof attached.frameId === "string" && typeof attached.parentFrameId === "string") {
        frameParents.set(attached.frameId, attached.parentFrameId);
      }
      return;
    }
    if (method !== "Page.downloadWillBegin") return;
    if (!dispatched) return;
    if (capturedId !== undefined && options.inputSignal?.aborted) return;
    // In Firefox fallback mode, `Page.downloadWillBegin` is synthesized from the same
    // `chrome.downloads.onCreated` stream without independent frame/tab attribution;
    // rely on `matchesFirefoxDownload` in `createdListener` so unrelated downloads cannot
    // poison `intent` or bypass origin/incognito checks.
    if (!hasDeterminingFilename) return;
    const event = raw as { url?: unknown; suggestedFilename?: unknown; frameId?: unknown };
    if (typeof event.url !== "string" || typeof event.suggestedFilename !== "string") return;
    const eventFrameId =
      typeof event.frameId === "string" && event.frameId.length > 0 ? event.frameId : undefined;
    const parsedIntent: DownloadIntent = {
      url: event.url,
      suggestedFilename: event.suggestedFilename,
      ...(eventFrameId ? { frameId: eventFrameId } : {}),
    };
    const exactFrame =
      options.cdp.isEventFromFrame(source, options.handle) &&
      (!targetFrameId || !eventFrameId || eventFrameId === targetFrameId);
    if (
      exactFrame ||
      !targetFrameId ||
      (eventFrameId !== undefined && isDescendantOf(eventFrameId, targetFrameId))
    ) {
      recordIntent(parsedIntent);
      return;
    }
    // Hidden download iframes (<iframe src="/export">, <form target="hidden-iframe">)
    // and cross-origin CDN download iframes may already exist before this click or
    // run in a child OOPIF target. Resolve the tab's frame hierarchy lazily and accept
    // downloads from targetFrameId's subtree (or any frame in the tab when triggered
    // from the root main document), while still ignoring unrelated sibling frames.
    pendingHierarchyChecks++;
    void loadFrameHierarchy()
      .then(async (graph) => {
        if (settled || !graph) return;
        let accepted =
          graph.rootFrameId === targetFrameId ||
          (eventFrameId !== undefined && isDescendantOf(eventFrameId, targetFrameId));
        if (!accepted && eventFrameId !== undefined && !frameParents.has(eventFrameId)) {
          const refreshed = await loadFrameHierarchy(true);
          if (settled || !refreshed) return;
          accepted =
            refreshed.rootFrameId === targetFrameId || isDescendantOf(eventFrameId, targetFrameId);
        }
        if (accepted) recordIntent(parsedIntent);
      })
      .finally(() => {
        pendingHierarchyChecks = Math.max(0, pendingHierarchyChecks - 1);
        if (pendingHierarchyChecks === 0 && !settled && capturedId === undefined) {
          for (const candidate of [...candidates.values()]) {
            if (candidate.graceExpired && !attributable(candidate)) {
              expireCandidate(candidate);
            }
          }
          reconcile();
        }
      });
  });
  let releaseTabAttachment: (() => void) | undefined;

  try {
    releaseTabAttachment = options.cdp.retainTabAttachment(options.handle.tabId);
    determiningApi?.addListener(determiningListener);
    options.downloads.onCreated.addListener(createdListener);
    options.downloads.onChanged.addListener(changedListener);
    options.navigationTargets?.onCreatedNavigationTarget.addListener(navigationTargetListener);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    options.inputSignal?.addEventListener("abort", onInputAbort, { once: true });
    operationTimer = setTimeout(
      () => fail(new Error("download did not complete before timeout")),
      options.timeoutMs,
    );
    sizePoll = setInterval(() => {
      if (capturedId === undefined || settled || options.maxByteSize === undefined) return;
      void options.downloads
        .search({ id: capturedId })
        .then(([item]) => {
          if (!item || settled) return;
          if (item.bytesReceived > (options.maxByteSize as number)) {
            fail(new Error(`download exceeds transfer limit ${options.maxByteSize}`));
          }
        })
        .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
    }, SIZE_POLL_MS);

    if (options.signal?.aborted || options.inputSignal?.aborted)
      throw new DOMException("aborted", "AbortError");
    if (
      !hasDeterminingFilename &&
      typeof chrome !== "undefined" &&
      typeof chrome.tabs?.get === "function"
    ) {
      try {
        const tab = await chrome.tabs.get(options.handle.tabId);
        firefoxTabOrigin = urlOrigin(tab?.url);
        if (typeof tab?.incognito === "boolean") firefoxTabIncognito = tab.incognito;
      } catch {
        // Proceed without tab origin narrowing if tabs.get is unavailable.
      }
    }
    // A failed completion can stop a pending trigger, while successful file
    // completion still needs a click acknowledgement within the same deadline.
    const captureFailure = completion.then(() => new Promise<never>(() => {}));
    const triggered = await waitBounded(
      Promise.race([
        options.trigger(() => {
          if (triggerController.signal.aborted) throw new DOMException("aborted", "AbortError");
          dispatched = true;
        }, triggerController.signal),
        captureFailure,
      ]),
      deadline,
      options.signal,
      "download trigger timed out",
    );
    if (isRpcError(triggered)) {
      void completion.catch(() => undefined);
      // No download event yet does not undo a click already delivered to the page.
      const effect: TransferEffectState =
        capturedId !== undefined
          ? "committed"
          : dispatched || intent || popupUrls.size > 0
            ? "unknown"
            : "none";
      failureResult = {
        ...triggered,
        data: { ...triggered.data, effect_state: effect, phase: "trigger" },
      };
      return failureResult;
    }
    click = triggered;
    const item = await completion;
    // Another extension can override our suggestion, so validate the completed path.
    if (!isInBrowserRelativeDir(item.filename, options.browserRelativeDir)) {
      // The final location may be user-selected, so leave the file in place.
      preserveOutsideDownload = true;
      failureResult = transferError(
        "cdp_failed",
        "download_path_mismatch",
        "the browser did not use the requested download directory",
        { effectState: "committed", phase: "download" },
      );
      return failureResult;
    }
    succeeded = true;
    return { click, item };
  } catch (err) {
    const effect: TransferEffectState =
      capturedId !== undefined
        ? "committed"
        : dispatched || click || intent || popupUrls.size > 0
          ? "unknown"
          : "none";
    failureResult = captureError(
      err instanceof Error ? err.message : String(err),
      effect,
      capturedId !== undefined ? "download" : "attribution",
    );
    return failureResult;
  } finally {
    settled = true;
    triggerController.abort();
    if (operationTimer) clearTimeout(operationTimer);
    if (uniquenessTimer) clearTimeout(uniquenessTimer);
    if (sizePoll) clearInterval(sizePoll);
    options.signal?.removeEventListener("abort", onAbort);
    options.inputSignal?.removeEventListener("abort", onInputAbort);
    determiningApi?.removeListener(determiningListener);
    options.downloads.onCreated.removeListener(createdListener);
    options.downloads.onChanged.removeListener(changedListener);
    options.navigationTargets?.onCreatedNavigationTarget.removeListener(navigationTargetListener);
    cdpSubscription.dispose();
    for (const url of tempObjectUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore cleanup errors for temporary blob URLs.
      }
    }
    for (const candidate of candidates.values()) {
      clearTimeout(candidate.graceTimer);
      if (candidate.item.id !== capturedId) suggestDefault(candidate);
    }
    const cleanupDeadline = Date.now() + CLEANUP_TIMEOUT_MS;
    const cleanups: Promise<void>[] = [];
    if (options.cleanupTrigger) cleanups.push(options.cleanupTrigger(cleanupDeadline));
    if (!succeeded && !preserveOutsideDownload && capturedId !== undefined) {
      cleanups.push(cleanupClaimedDownload(options.downloads, capturedId));
    }
    try {
      // One failed cleanup must not skip or outlive the other. Start both
      // while this capture still owns the gate and share one bounded budget.
      const results = await waitBounded(
        Promise.allSettled(cleanups),
        cleanupDeadline,
        undefined,
        "download cleanup timed out",
      );
      if (results.some((result) => result.status === "rejected") && failureResult?.data) {
        failureResult.data.cleanup_state = "failed";
      }
    } catch {
      if (failureResult?.data) failureResult.data.cleanup_state = "failed";
    } finally {
      releaseTabAttachment?.();
    }
  }
}

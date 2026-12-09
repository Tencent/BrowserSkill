/**
 * Production Firefox CDP Compatibility Driver (S-01, S-03 ~ S-10, R-11).
 *
 * Implements the full `CdpRunner & NetworkCdpRunner & EmulateCdpRunner` surface
 * consumed by `ToolDispatcher`, `DebugManager`, `VideoManager`, and all tools,
 * translating CDP calls to WebExtension APIs + isolated content script (`page-runtime.ts`)
 * + optional WebDriver BiDi backend (`bidi-backend.ts`) when enhanced mode is active.
 */

import type {
  CdpDispatchGuard,
  DeviceMetricsOverride,
  DialogCursor,
  UserAgentOverride,
} from "@/browser-driver/chromium-cdp";
import {
  type FrameDocumentGraph,
  type FrameDocumentGraphOptions,
  type FrameDocumentHandle,
  type FrameDocumentInfo,
  type FrameNodeHandle,
  type TabEventSource,
  toFrameDocumentHandle,
  type UnavailableFrameDocument,
} from "@/browser-driver/frame-handles";
import type { NativeInputTimestamp } from "@/browser-driver/native-input-clock";
import { shareScreencasts } from "@/browser-driver/screencast-coordinator";
import type { EmulateCdpRunner } from "@/tools/emulate";
import type { NetworkCdpRunner } from "@/tools/network";
import type { CdpRunner } from "@/tools/shared";
import type {
  ConsoleEntry,
  ConsoleResult,
  InputFidelity,
  JavaScriptDialogInfo,
  NetworkResult,
  PendingJavaScriptDialog,
} from "@/transport/types";
import type { FirefoxBidiBackend } from "./bidi-backend";
import { FirefoxCaptureDomain } from "./domains/capture-domain";
import { FirefoxNavigationDomain } from "./domains/navigation-domain";
import { FirefoxNetworkDomain } from "./domains/network-domain";
import { createExtensionShimTransport, injectFirefoxAgentScript } from "./extension-transport";
import {
  BSK_HOOK_BRIDGE_MSG,
  type HookBridgePayload,
  injectControlledTabHooks,
  restoreControlledTabHooks,
} from "./page-hooks";
import { createFirefoxCdpShim } from "./shim";

export interface FirefoxRequestContext {
  sessionId?: string;
  trusted?: boolean;
  usedFidelity?: InputFidelity;
}

export interface FirefoxCdpDriverOptions {
  bidi?: FirefoxBidiBackend;
  onDocumentChanged?: (tabId: number) => void;
  onRouteChanged?: (tabId: number, url?: string) => void;
  onChildFramesInvalidated?: (tabId: number, staleFrameIds: ReadonlySet<string>) => void;
  canControlDialog?: (tabId: number) => Promise<boolean>;
}

type EventHandler = (source: TabEventSource, method: string, params: unknown) => void;
type DialogChangedHandler = (
  tabId: number,
  dialog: PendingJavaScriptDialog | null,
  reason?: "decision_timeout",
) => void;

const MAX_CONSOLE_ENTRIES = 500;

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
const FRAME_ROUTED_METHODS = new Set([
  "Accessibility.getFullAXTree",
  "DOM.getDocument",
  "DOM.getNodeForLocation",
  "Page.getLayoutMetrics",
  "Runtime.evaluate",
]);

interface PendingBidiDialogEntry {
  dialog: PendingJavaScriptDialog;
  bidiContext?: string;
  bidiSessionId?: string;
  resolving: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const DIALOG_DECISION_TIMEOUT_MS = 30_000;

export class FirefoxCdpDriver implements CdpRunner, NetworkCdpRunner, EmulateCdpRunner {
  private readonly shims = new Map<number, ReturnType<typeof createFirefoxCdpShim>>();
  private readonly sessionTabs = new Map<string, Set<number>>();
  private readonly tabEventHandlers = new Map<number, Set<EventHandler>>();
  private readonly dialogListeners = new Set<DialogChangedHandler>();
  private readonly dialogsByTab = new Map<number, JavaScriptDialogInfo[]>();
  private readonly dialogSeqByTab = new Map<number, number>();
  private readonly dialogCloseGenByTab = new Map<number, number>();
  private readonly pendingDialogsById = new Map<string, PendingBidiDialogEntry>();
  private readonly consoleByTab = new Map<number, ConsoleEntry[]>();
  private readonly consoleSeqByTab = new Map<number, number>();
  private readonly consoleStartedAtByTab = new Map<number, number>();
  private readonly controlledTabs = new Set<number>();
  private readonly hookedTabs = new Set<number>();
  private readonly localeOverrideTabs = new Set<number>();
  private readonly network: FirefoxNetworkDomain;
  private readonly capture: FirefoxCaptureDomain;
  private readonly navigation: FirefoxNavigationDomain;
  private readonly bidi?: FirefoxBidiBackend;
  private readonly options: FirefoxCdpDriverOptions;

  constructor(options: FirefoxCdpDriverOptions = {}) {
    this.options = options;
    this.bidi = options.bidi;

    const emit = (tabId: number, method: string, params: Record<string, unknown>) => {
      this.emitTabEvent(tabId, method, params);
    };

    this.network = new FirefoxNetworkDomain(emit);
    this.capture = new FirefoxCaptureDomain(emit);
    this.navigation = new FirefoxNavigationDomain(emit, {
      onDocumentCommitted: (tabId, frameId) => {
        if (frameId === 0) {
          this.shims.delete(tabId);
          this.options.onDocumentChanged?.(tabId);
        }
        // D10 (Plan B): Re-inject controlled-tab hooks and agent content script on commit.
        if (this.controlledTabs.has(tabId)) {
          void injectFirefoxAgentScript(tabId, [frameId]).catch(() => {});
          if (!this.bidi?.isEnhanced()) {
            this.hookedTabs.add(tabId);
            void this.injectControlledTabHooksChecked(tabId, [frameId], frameId === 0);
          }
        }
      },
      onRouteChanged: (tabId, url) => {
        this.options.onRouteChanged?.(tabId, url);
      },
      onChildFrameCommitted: (tabId, frameId) => {
        this.options.onChildFramesInvalidated?.(tabId, new Set([String(frameId)]));
      },
    });

    this.capture.attachDownloadObserver(() => {
      // Attribute page-initiated download to the most recently tracked controlled tab.
      let last: number | undefined;
      for (const tabId of this.controlledTabs) last = tabId;
      return last;
    });

    this.attachHookBridgeListener();
    this.attachBidiEventListener();
  }

  /**
   * Run one tool invocation with request-scoped `trusted` / `sessionId` metadata.
   * Returns a concurrency-isolated scoped driver proxy to `fn` so parallel tool
   * calls in different sessions never overwrite each other's context.
   */
  async withRequestContext<T>(
    ctx: FirefoxRequestContext,
    fn: (scopedCdp: FirefoxCdpDriver) => Promise<T>,
  ): Promise<{ result: T; inputFidelity?: InputFidelity }> {
    const scoped = new Proxy(this, {
      get: (target, prop, receiver) => {
        if (prop === "send") {
          return <R = unknown>(
            tabId: number,
            method: string,
            params?: object,
            signal?: AbortSignal,
          ): Promise<R> => target.sendWithContext<R>(ctx, tabId, method, params, signal);
        }
        if (prop === "sendToEventSource") {
          return <R = unknown>(
            source: TabEventSource,
            method: string,
            params?: object,
            signal?: AbortSignal,
          ): Promise<R> => target.sendWithContext<R>(ctx, source.tabId, method, params, signal);
        }
        if (prop === "sendToFrame") {
          return <R = unknown>(
            handle: FrameDocumentHandle | FrameNodeHandle,
            method: string,
            params?: object,
            guard?: CdpDispatchGuard,
          ): Promise<R> => target.sendToFrameWithContext<R>(ctx, handle, method, params, guard);
        }
        if (prop === "setDeviceMetricsOverride") {
          return (tabId: number, metrics: DeviceMetricsOverride) =>
            target.setDeviceMetricsOverrideWithContext(ctx, tabId, metrics);
        }
        if (prop === "clearDeviceMetricsOverride") {
          return (tabId: number) => target.clearDeviceMetricsOverrideWithContext(ctx, tabId);
        }
        if (prop === "setUserAgentOverride") {
          return (tabId: number, override: UserAgentOverride) =>
            target.setUserAgentOverrideWithContext(ctx, tabId, override);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    shareScreencasts(this, scoped);
    const result = await fn(scoped);
    return { result, inputFidelity: ctx.usedFidelity };
  }

  isEnhanced(): boolean {
    return this.bidi?.isEnhanced() ?? false;
  }

  /**
   * Remove Normal-Mode MAIN-world dialog/console hooks whenever Enhanced Mode
   * activates (including tabs tracked during `enhance.recover` before
   * `browser.enhance_progress` flips `isEnhanced()` to true), so BiDi handles
   * native dialogs and console events without hijacking or duplication.
   */
  async onEnhancedModeActivated(): Promise<void> {
    if (this.hookedTabs.size === 0) return;
    const tabs = [...this.hookedTabs];
    this.hookedTabs.clear();
    await Promise.allSettled(tabs.map((tabId) => restoreControlledTabHooks(tabId)));
  }

  /**
   * Inject Normal-Mode MAIN-world hooks and immediately restore them if Enhanced Mode
   * activated or the tab left session scope while the `executeScript` calls were in flight.
   */
  private async injectControlledTabHooksChecked(
    tabId: number,
    frameIds?: number[],
    recordStartedAt = true,
  ): Promise<void> {
    try {
      const startedAt = await injectControlledTabHooks(tabId, frameIds);
      if (this.bidi?.isEnhanced() || !this.hookedTabs.has(tabId)) {
        await restoreControlledTabHooks(tabId).catch(() => {});
        return;
      }
      if (recordStartedAt) {
        this.consoleStartedAtByTab.set(tabId, startedAt);
      }
    } catch {
      // Ignore restricted or closing tabs.
    }
  }

  consoleCaptureStartedAt(tabId: number): number | undefined {
    return this.consoleStartedAtByTab.get(tabId);
  }

  async prepareInputTimestamp(): Promise<NativeInputTimestamp> {
    return {
      timestamp: Date.now(),
      nativeTimestamp: performance.now() / 1000,
      deliveryWindowMs: 2000,
      assertValid: () => {},
    };
  }

  private getShim(tabId: number) {
    let entry = this.shims.get(tabId);
    if (!entry) {
      entry = createFirefoxCdpShim(createExtensionShimTransport(tabId), tabId);
      this.shims.set(tabId, entry);
    }
    return entry;
  }

  async send<T = unknown>(
    tabId: number,
    method: string,
    params?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.sendWithContext<T>(undefined, tabId, method, params, signal);
  }

  private async sendWithContext<T = unknown>(
    ctx: FirefoxRequestContext | undefined,
    tabId: number,
    method: string,
    params?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    return raceAbort(this.dispatchSendWithContext<T>(ctx, tabId, method, params, signal), signal);
  }

  private async dispatchSendWithContext<T = unknown>(
    ctx: FirefoxRequestContext | undefined,
    tabId: number,
    method: string,
    params?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    const p = (params ?? {}) as Record<string, unknown>;
    this.navigation.trackTab(tabId);

    switch (method) {
      // --- Navigation domain ---
      case "Page.navigate":
        return (await this.navigation.navigate(tabId, String(p.url ?? ""))) as T;
      case "Page.reload":
        await this.navigation.reload(tabId, Boolean(p.ignoreCache));
        return {} as T;
      case "Page.getNavigationHistory":
        return (await this.navigation.getNavigationHistory(tabId)) as T;
      case "Page.navigateToHistoryEntry":
        await this.navigation.navigateToHistoryEntry(tabId, Number(p.entryId));
        return {} as T;
      case "Page.setLifecycleEventsEnabled":
        await this.navigation.setLifecycleEventsEnabled(tabId, Boolean(p.enabled));
        return {} as T;
      case "Page.getFrameTree": {
        const tree = await this.getShim(tabId).runner.send<{
          frameTree?: { frame?: { loaderId?: string } };
        }>(tabId, method, p, signal);
        if (tree?.frameTree?.frame) {
          tree.frameTree.frame.loaderId = this.navigation.currentLoaderId(tabId);
        }
        return tree as T;
      }
      case "Target.setAutoAttach":
      case "Log.enable":
      case "Log.disable":
      case "Page.setDownloadBehavior":
      case "Browser.setDownloadBehavior":
        return {} as T;

      // --- Capture & Screencast domain ---
      case "Page.captureScreenshot":
        return (await this.capture.captureScreenshot(tabId, p)) as T;
      case "Page.startScreencast": {
        // Degraded/extension-side screencast path (`tabs.captureTab` polling -> `Page.screencastFrame`).
        // Native Firefox >= 154 enhanced video recording runs directly in the daemon via BiDi
        // `browsingContext.startScreencast` (.webm).
        this.capture.startPollingScreencast(tabId, {
          format: p.format === "png" ? "png" : "jpeg",
          quality: typeof p.quality === "number" ? p.quality : 75,
          intervalMs: 200,
        });
        return {} as T;
      }
      case "Page.stopScreencast": {
        this.capture.stopPollingScreencast(tabId);
        return {} as T;
      }
      case "Page.screencastFrameAck":
        return {} as T;

      // --- Network & Fetch domain ---
      case "Network.enable": {
        const maxResourceBufferSize =
          typeof p.maxResourceBufferSize === "number" && p.maxResourceBufferSize > 0
            ? p.maxResourceBufferSize
            : undefined;
        const maxTotalBufferSize =
          typeof p.maxTotalBufferSize === "number" && p.maxTotalBufferSize > 0
            ? p.maxTotalBufferSize
            : undefined;
        await this.network.ensureCapture(tabId, {
          captureBodies: maxResourceBufferSize !== undefined || maxTotalBufferSize !== undefined,
          ...(maxResourceBufferSize !== undefined ? { maxResourceBufferSize } : {}),
        });
        return {} as T;
      }
      case "Network.disable":
        this.network.disableBodyCapture(tabId);
        return {} as T;
      case "Network.getResponseBody":
        return (await this.network.getResponseBody(String(p.requestId ?? ""))) as T;
      case "Fetch.enable":
        this.network.enableFetch(tabId);
        return {} as T;
      case "Fetch.disable":
        this.network.disableFetch(tabId);
        return {} as T;
      case "Fetch.continueRequest":
        this.network.continueRequest(
          String(p.requestId ?? ""),
          p.headers as Array<{ name: string; value: string }> | undefined,
        );
        return {} as T;
      case "Fetch.failRequest":
        this.network.failRequest(String(p.requestId ?? ""));
        return {} as T;
      case "Fetch.fulfillRequest":
        this.network.fulfillRequest(String(p.requestId ?? ""), {
          responseHeaders: p.responseHeaders as Array<{ name: string; value: string }> | undefined,
          body: typeof p.body === "string" ? p.body : undefined,
        });
        return {} as T;

      // --- Input domain: D7 synthetic by default, BiDi when --trusted ---
      case "Input.dispatchMouseEvent": {
        if (ctx?.trusted) {
          const sessionId = ctx.sessionId ?? this.sessionForTab(tabId);
          if (!this.bidi?.isEnhanced() || !sessionId) {
            throw createEnhancedModeRequiredError("trusted_input");
          }
          await this.bidi.dispatchTrustedMouse(sessionId, tabId, p);
          ctx.usedFidelity = "trusted";
          return {} as T;
        }
        // Synthetic DOM WheelEvent does not perform native Gecko scrolling or hit-test
        // real scroll containers on complex pages (e.g. body-scrollers or sites that
        // ignore/cancel synthetic wheel events). In enhanced mode, prefer native BiDi
        // wheel actions and fall back to the synthetic shim if BiDi is unavailable.
        if (
          p.type === "mouseWheel" &&
          this.bidi?.isEnhanced() &&
          Number(p.x) >= 0 &&
          Number(p.y) >= 0 &&
          !Number(p.modifiers)
        ) {
          const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId);
          if (sessionId) {
            try {
              await this.bidi.dispatchTrustedMouse(sessionId, tabId, p);
              if (ctx) ctx.usedFidelity = "trusted";
              return {} as T;
            } catch (err) {
              if (signal?.aborted) throw err;
            }
          }
        }
        if (ctx) ctx.usedFidelity = "synthetic";
        const result = await this.getShim(tabId).runner.send<T>(tabId, method, p, signal);
        // Synthetic DOM mousemove cannot activate CSS `:hover` pseudo-classes.
        // In enhanced mode, mirror non-negative pointer moves via BiDi so CSS
        // `:hover` menus open naturally before the following action.
        if (
          p.type === "mouseMoved" &&
          this.bidi?.isEnhanced() &&
          Number(p.x) >= 0 &&
          Number(p.y) >= 0
        ) {
          const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId);
          if (sessionId) {
            await this.bidi.dispatchTrustedMouse(sessionId, tabId, p).catch(() => {});
          }
        }
        return result;
      }
      case "Input.dispatchKeyEvent": {
        if (ctx?.trusted) {
          const sessionId = ctx.sessionId ?? this.sessionForTab(tabId);
          if (!this.bidi?.isEnhanced() || !sessionId) {
            throw createEnhancedModeRequiredError("trusted_input");
          }
          await this.bidi.dispatchTrustedKey(sessionId, tabId, p);
          ctx.usedFidelity = "trusted";
          return {} as T;
        }
        if (ctx) ctx.usedFidelity = "synthetic";
        return await this.getShim(tabId).runner.send<T>(tabId, method, p, signal);
      }
      case "Input.insertText": {
        if (ctx?.trusted) {
          const sessionId = ctx.sessionId ?? this.sessionForTab(tabId);
          if (!this.bidi?.isEnhanced() || !sessionId) {
            throw createEnhancedModeRequiredError("trusted_input");
          }
          await this.bidi.dispatchTrustedInsertText(sessionId, tabId, String(p.text ?? ""));
          ctx.usedFidelity = "trusted";
          return {} as T;
        }
        if (ctx) ctx.usedFidelity = "synthetic";
        return await this.getShim(tabId).runner.send<T>(tabId, method, p, signal);
      }
      case "Input.dispatchDragEvent": {
        if (ctx) ctx.usedFidelity = "synthetic";
        return await this.getShim(tabId).runner.send<T>(tabId, method, p, signal);
      }

      // --- Dialog & File Chooser ---
      case "Page.handleJavaScriptDialog": {
        const accept = Boolean(p.accept);
        const promptText = typeof p.promptText === "string" ? p.promptText : undefined;
        const oldest = [...this.pendingDialogsById.entries()].find(
          ([, entry]) => entry.dialog.tab_id === tabId,
        );
        const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId) ?? oldest?.[1].bidiSessionId;
        if (this.bidi?.isEnhanced() && sessionId) {
          const context = oldest?.[1].bidiContext;
          await this.bidi.send(sessionId, tabId, "browsingContext.handleUserPrompt", {
            ...(context ? { context } : {}),
            accept,
            ...(promptText !== undefined ? { userText: promptText } : {}),
          });
          this.bumpDialogCloseGen(tabId);
          if (oldest) {
            clearTimeout(oldest[1].timer);
            this.pendingDialogsById.delete(oldest[0]);
            if (this.pendingDialogs(tabId).length === 0) {
              this.notifyDialogChanged(tabId, null);
            }
          }
        }
        return {} as T;
      }
      case "Page.setInterceptFileChooserDialog": {
        if (Boolean(p.enabled) && !this.bidi?.isEnhanced()) {
          // Pure extension mode assigns `<input type="file">.files` directly without native chooser interception.
          return {} as T;
        }
        return {} as T;
      }

      default:
        return await this.getShim(tabId).runner.send<T>(tabId, method, p, signal);
    }
  }

  async sendToEventSource<T = unknown>(
    source: TabEventSource,
    method: string,
    params?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.send<T>(source.tabId, method, params, signal);
  }

  async sendToFrame<T = unknown>(
    handle: FrameDocumentHandle | FrameNodeHandle,
    method: string,
    params?: object,
    guard?: CdpDispatchGuard,
  ): Promise<T> {
    return this.sendToFrameWithContext<T>(undefined, handle, method, params, guard);
  }

  private async sendToFrameWithContext<T = unknown>(
    ctx: FirefoxRequestContext | undefined,
    handle: FrameDocumentHandle | FrameNodeHandle,
    method: string,
    params?: object,
    guard?: CdpDispatchGuard,
  ): Promise<T> {
    guard?.signal?.throwIfAborted();
    if (guard?.attachmentId !== undefined) {
      const current = this.getAttachmentId(handle.tabId);
      if (current !== guard.attachmentId) {
        throw new Error("Debugger attachment changed before dispatch");
      }
    }
    guard?.onDispatch?.();
    const baseParams = (params ?? {}) as Record<string, unknown>;
    const enrichedParams =
      handle.frameId && FRAME_ROUTED_METHODS.has(method) && !("frameId" in baseParams)
        ? { ...baseParams, frameId: handle.frameId }
        : params;
    return this.sendWithContext<T>(ctx, handle.tabId, method, enrichedParams, guard?.signal);
  }

  async getMainFrameHandle(tabId: number, signal?: AbortSignal): Promise<FrameDocumentHandle> {
    signal?.throwIfAborted();
    return toFrameDocumentHandle(tabId, {
      frameId: "0",
      loaderId: this.navigation.currentLoaderId(tabId),
    });
  }

  async getFrameDocuments(
    tabId: number,
    signal?: AbortSignal,
    _options?: FrameDocumentGraphOptions,
  ): Promise<FrameDocumentGraph> {
    signal?.throwIfAborted();
    const graph = await raceAbort(this.getShim(tabId).runner.getFrameGraph(signal), signal);
    signal?.throwIfAborted();
    const loaderId = this.navigation.currentLoaderId(tabId);
    const unavailableIds = new Set<string>();
    const frames: FrameDocumentInfo[] = [];
    const unavailableFrames: UnavailableFrameDocument[] = [];
    for (const frame of graph.frames) {
      const isRoot = frame.frameId === graph.rootFrameId;
      const parentUnavailable =
        frame.parentFrameId !== undefined && unavailableIds.has(frame.parentFrameId);
      const missingOwner = !isRoot && frame.ownerBackendNodeId === undefined;
      if (parentUnavailable || missingOwner) {
        unavailableIds.add(frame.frameId);
        unavailableFrames.push({
          frameId: frame.frameId,
          ...(frame.parentFrameId ? { parentFrameId: frame.parentFrameId } : {}),
          ...(frame.url ? { url: frame.url } : {}),
          processKey: isRoot ? "root" : `frame-${frame.frameId}`,
          isOutOfProcess: false,
        });
        continue;
      }
      frames.push({
        handle: toFrameDocumentHandle(tabId, { frameId: frame.frameId, loaderId }),
        frameId: frame.frameId,
        loaderId,
        ...(frame.parentFrameId ? { parentFrameId: frame.parentFrameId } : {}),
        ...(frame.ownerBackendNodeId !== undefined
          ? { ownerBackendNodeId: frame.ownerBackendNodeId }
          : {}),
        ...(frame.url ? { url: frame.url } : {}),
        processKey: isRoot ? "root" : `frame-${frame.frameId}`,
        isOutOfProcess: false,
      });
    }
    return {
      attachmentId: this.getAttachmentId(tabId),
      rootFrameId: graph.rootFrameId,
      frames,
      ...(unavailableFrames.length > 0 ? { unavailableFrames } : {}),
    };
  }

  isEventFromFrame(source: TabEventSource, handle: FrameDocumentHandle): boolean {
    return (
      source.tabId === handle.tabId &&
      (!handle.frameId || handle.frameId === "0" ? source.isRootTarget : true)
    );
  }

  hasOwnFrameTarget(): boolean {
    return false;
  }

  recordFrameDocumentElement(): void {
    // Tracked per-frame inside `page-runtime.ts`.
  }

  async detach(tabId: number): Promise<void> {
    this.shims.delete(tabId);
    this.network.disableFetch(tabId);
    this.network.disableBodyCapture(tabId);
    this.capture.stopPollingScreencast(tabId);
  }

  async detachSession(sessionId: string): Promise<void> {
    const tabs = this.sessionTabs.get(sessionId);
    if (!tabs) return;
    this.sessionTabs.delete(sessionId);
    for (const tabId of tabs) {
      await this.releaseSessionTab(sessionId, tabId);
    }
  }

  async syncSessions(liveSessionIds: ReadonlySet<string>): Promise<void> {
    for (const sessionId of [...this.sessionTabs.keys()]) {
      if (!liveSessionIds.has(sessionId)) {
        await this.detachSession(sessionId);
      }
    }
  }

  getAttachmentId(tabId: number): string {
    return `firefox-shim-${tabId}`;
  }

  retainTabAttachment(): () => void {
    return () => {};
  }

  async ensureAttachedToUrl(
    tabId: number,
    _expectedUrl: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    this.navigation.trackTab(tabId);
    try {
      await injectFirefoxAgentScript(tabId, undefined, { signal });
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  async acquireBackgroundExecution(sessionId: string, tabId: number): Promise<void> {
    this.trackSessionTab(sessionId, tabId);
  }

  async releaseBackgroundExecution(): Promise<void> {
    // Firefox has no focus emulation override.
  }

  getSessionClaimId(sessionId: string, tabId: number): object | undefined {
    return this.sessionTabs.get(sessionId)?.has(tabId) ? { sessionId, tabId } : undefined;
  }

  trackSessionTab(sessionId: string, tabId: number): void {
    for (const [otherSessionId, tabs] of this.sessionTabs) {
      if (otherSessionId !== sessionId) tabs.delete(tabId);
    }
    let set = this.sessionTabs.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionTabs.set(sessionId, set);
    }
    set.add(tabId);
    const wasControlled = this.controlledTabs.has(tabId);
    this.controlledTabs.add(tabId);
    this.navigation.trackTab(tabId);
    if (!wasControlled && !this.bidi?.isEnhanced()) {
      // D10 (Plan B): Inject dialog/console hooks immediately when tab enters session scope.
      this.hookedTabs.add(tabId);
      void this.injectControlledTabHooksChecked(tabId);
    }
  }

  async releaseSessionTab(
    sessionId: string,
    tabId: number,
    _options?: { ifClaim?: object },
  ): Promise<void> {
    this.sessionTabs.get(sessionId)?.delete(tabId);
    const stillOwned = [...this.sessionTabs.values()].some((tabs) => tabs.has(tabId));
    if (!stillOwned) {
      this.controlledTabs.delete(tabId);
      // D10: Restore original page functions only when Plan B hooks were actually injected.
      if (this.hookedTabs.delete(tabId)) {
        await restoreControlledTabHooks(tabId).catch(() => {});
      }
      this.shims.delete(tabId);
      this.network.forgetTab(tabId);
      this.navigation.forgetTab(tabId);
      this.capture.stopPollingScreencast(tabId);
      this.dialogsByTab.delete(tabId);
      this.consoleByTab.delete(tabId);
      this.consoleSeqByTab.delete(tabId);
      this.consoleStartedAtByTab.delete(tabId);
      this.localeOverrideTabs.delete(tabId);
      this.bumpDialogCloseGen(tabId);
      let removedPendingDialog = false;
      for (const [id, entry] of this.pendingDialogsById) {
        if (entry.dialog.tab_id === tabId) {
          clearTimeout(entry.timer);
          this.pendingDialogsById.delete(id);
          removedPendingDialog = true;
        }
      }
      if (removedPendingDialog) this.notifyDialogChanged(tabId, null);
    }
  }

  forgetClosedTab(tabId: number): void {
    for (const tabs of this.sessionTabs.values()) {
      tabs.delete(tabId);
    }
    this.shims.delete(tabId);
    this.controlledTabs.delete(tabId);
    this.hookedTabs.delete(tabId);
    this.localeOverrideTabs.delete(tabId);
    this.bumpDialogCloseGen(tabId);
    this.network.forgetTab(tabId);
    this.capture.forgetTab(tabId);
    this.navigation.forgetTab(tabId);
    this.dialogsByTab.delete(tabId);
    this.consoleByTab.delete(tabId);
    this.consoleSeqByTab.delete(tabId);
    this.consoleStartedAtByTab.delete(tabId);
    this.tabEventHandlers.delete(tabId);
    let removedPendingDialog = false;
    for (const [id, entry] of this.pendingDialogsById) {
      if (entry.dialog.tab_id === tabId) {
        clearTimeout(entry.timer);
        this.pendingDialogsById.delete(id);
        removedPendingDialog = true;
      }
    }
    if (removedPendingDialog) this.notifyDialogChanged(tabId, null);
  }

  replaceTab(addedTabId: number, removedTabId: number): void {
    if (addedTabId === removedTabId) return;
    for (const [sessionId, tabs] of this.sessionTabs) {
      if (tabs.delete(removedTabId)) {
        this.trackSessionTab(sessionId, addedTabId);
      }
    }
    this.forgetClosedTab(removedTabId);
  }

  async reconcileOrphanedAttachments(
    _isActiveTab: (tabId: number) => boolean = () => false,
  ): Promise<number[]> {
    // Firefox does not use chrome.debugger attachments; nothing to reconcile.
    return [];
  }

  async closeAgentTab(sessionId: string, tabId: number): Promise<boolean> {
    if (!this.bidi?.isEnhanced()) return false;
    try {
      await this.bidi.send(
        sessionId,
        tabId,
        "browsingContext.close",
        { promptUnload: false },
        5_000,
      );
      this.forgetClosedTab(tabId);
      return true;
    } catch {
      return false;
    }
  }

  onEvent(tabId: number, handler: EventHandler): { dispose(): void } {
    let set = this.tabEventHandlers.get(tabId);
    if (!set) {
      set = new Set();
      this.tabEventHandlers.set(tabId, set);
    }
    set.add(handler);
    return {
      dispose: () => {
        set?.delete(handler);
      },
    };
  }

  // --- Dialogs (S-09 & BiDi) ---
  dialogCursor(tabId: number): DialogCursor {
    return (this.dialogsByTab.get(tabId)?.length ?? 0) as DialogCursor;
  }

  dialogsSince(tabId: number, cursor: DialogCursor): JavaScriptDialogInfo[] {
    const list = this.dialogsByTab.get(tabId) ?? [];
    return list.slice(Number(cursor));
  }

  pendingDialogs(tabId?: number): PendingJavaScriptDialog[] {
    const all = [...this.pendingDialogsById.values()].map((entry) => entry.dialog);
    return tabId === undefined ? all : all.filter((d) => d.tab_id === tabId);
  }

  async resolveDialog(
    id: string,
    accept: boolean,
    text?: string,
    guard?: Pick<CdpDispatchGuard, "signal" | "onDispatch">,
  ): Promise<JavaScriptDialogInfo> {
    guard?.signal?.throwIfAborted();
    const entry = this.pendingDialogsById.get(id);
    if (!entry) {
      throw new Error(`No pending JavaScript dialog with id ${id}`);
    }
    if (entry.resolving) {
      throw new Error("Dialog decision is already in progress");
    }
    const pending = entry.dialog;
    if (this.options.canControlDialog && !(await this.options.canControlDialog(pending.tab_id))) {
      throw new Error("Tab is no longer agent controlled");
    }
    if (this.pendingDialogsById.get(id) !== entry) {
      throw new Error(`Dialog ${id} is no longer pending`);
    }
    if (entry.resolving) {
      throw new Error("Dialog decision is already in progress");
    }
    guard?.signal?.throwIfAborted();
    entry.resolving = true;
    try {
      guard?.onDispatch?.();
      const sessionId = this.sessionForTab(pending.tab_id) ?? entry.bidiSessionId;
      if (this.bidi?.isEnhanced() && sessionId) {
        await this.bidi.send(sessionId, pending.tab_id, "browsingContext.handleUserPrompt", {
          ...(entry.bidiContext ? { context: entry.bidiContext } : {}),
          accept,
          ...(text !== undefined ? { userText: text } : {}),
        });
      }
    } catch (err) {
      if (this.pendingDialogsById.get(id) === entry) {
        entry.resolving = false;
        if (Date.now() >= pending.decision_deadline) {
          this.armDialogDecisionTimer(id, entry, 0);
        }
      }
      throw err;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    this.pendingDialogsById.delete(id);
    const info: JavaScriptDialogInfo = {
      type: pending.type,
      message: pending.message,
      ...(pending.default_prompt !== undefined ? { default_prompt: pending.default_prompt } : {}),
      ...(pending.url !== undefined ? { url: pending.url } : {}),
      tab_id: pending.tab_id,
      sequence: pending.sequence,
      handled: accept ? "accepted" : "dismissed",
    };
    const history = this.dialogsByTab.get(pending.tab_id) ?? [];
    history.push(info);
    this.dialogsByTab.set(pending.tab_id, history);
    // Only clear the tab's pending dialog if a chained second dialog did not already
    // open while awaiting `browsingContext.handleUserPrompt`.
    if (this.pendingDialogs(pending.tab_id).length === 0) {
      this.notifyDialogChanged(pending.tab_id, null);
    }
    return info;
  }

  onDialogChanged(handler: DialogChangedHandler): { dispose(): void } {
    this.dialogListeners.add(handler);
    return {
      dispose: () => {
        this.dialogListeners.delete(handler);
      },
    };
  }

  // --- Console (S-09 & BiDi log.entryAdded) ---
  async ensureConsoleCapture(tabId: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.bidi?.isEnhanced()) {
      // In Enhanced Mode, BiDi `log.entryAdded` captures both page and browser console logs;
      // never inject MAIN-world hooks (which would override alert/confirm/prompt and duplicate logs).
      if (!this.consoleStartedAtByTab.has(tabId)) {
        this.consoleStartedAtByTab.set(tabId, Date.now());
      }
      return;
    }
    if (!this.consoleStartedAtByTab.has(tabId)) {
      this.hookedTabs.add(tabId);
      await this.injectControlledTabHooksChecked(tabId);
    }
  }

  consoleEntriesSince(
    tabId: number,
    since: number | undefined,
    limit: number,
    maxTextChars: number,
    _includeStack: boolean,
  ): ConsoleResult {
    const all = this.consoleByTab.get(tabId) ?? [];
    const filtered = since === undefined ? all : all.filter((e) => e.sequence > since);
    const truncated = filtered.length > limit;
    const entries = filtered.slice(0, limit).map((e) => {
      const clipped = e.text.length > maxTextChars;
      return {
        ...e,
        text: clipped ? e.text.slice(0, maxTextChars) : e.text,
        truncated: e.truncated || clipped,
      };
    });
    const next_since =
      entries.length > 0
        ? entries[entries.length - 1]!.sequence
        : (since ?? this.consoleSeqByTab.get(tabId) ?? 0);
    const startedAt = this.consoleStartedAtByTab.get(tabId);
    return {
      tab_id: tabId,
      entries,
      next_since,
      truncated,
      ...(startedAt !== undefined ? { capture_started_at: startedAt } : {}),
    };
  }

  // --- NetworkCdpRunner (S-08) ---
  async ensureNetworkCapture(tabId: number): Promise<void> {
    await this.network.ensureCapture(tabId);
  }

  networkEntriesSince(
    tabId: number,
    since: number | undefined,
    limit: number,
    maxTextChars: number,
  ): NetworkResult {
    return this.network.entriesSince(tabId, since, limit, maxTextChars);
  }

  // --- EmulateCdpRunner (7.9) ---
  async setDeviceMetricsOverride(tabId: number, metrics: DeviceMetricsOverride): Promise<void> {
    return this.setDeviceMetricsOverrideWithContext(undefined, tabId, metrics);
  }

  private async setDeviceMetricsOverrideWithContext(
    ctx: FirefoxRequestContext | undefined,
    tabId: number,
    metrics: DeviceMetricsOverride,
  ): Promise<void> {
    const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId);
    if (!this.bidi?.isEnhanced() || !sessionId) {
      throw createEnhancedModeRequiredError("emulate");
    }
    await this.bidi.send(sessionId, tabId, "browsingContext.setViewport", {
      viewport: { width: metrics.width, height: metrics.height },
      ...(metrics.deviceScaleFactor > 0 ? { devicePixelRatio: metrics.deviceScaleFactor } : {}),
    });
  }

  async clearDeviceMetricsOverride(tabId: number): Promise<void> {
    return this.clearDeviceMetricsOverrideWithContext(undefined, tabId);
  }

  private async clearDeviceMetricsOverrideWithContext(
    ctx: FirefoxRequestContext | undefined,
    tabId: number,
  ): Promise<void> {
    const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId);
    if (!this.bidi?.isEnhanced() || !sessionId) return;
    await this.bidi.send(sessionId, tabId, "browsingContext.setViewport", {
      viewport: null,
      devicePixelRatio: null,
    });
  }

  async setUserAgentOverride(tabId: number, override: UserAgentOverride): Promise<void> {
    return this.setUserAgentOverrideWithContext(undefined, tabId, override);
  }

  private async setUserAgentOverrideWithContext(
    ctx: FirefoxRequestContext | undefined,
    tabId: number,
    override: UserAgentOverride,
  ): Promise<void> {
    const isClear = !override.userAgent && !override.acceptLanguage;
    const sessionId = ctx?.sessionId ?? this.sessionForTab(tabId);
    if (!this.bidi?.isEnhanced() || !sessionId) {
      if (isClear) return;
      throw createEnhancedModeRequiredError("emulate");
    }
    await this.bidi.send(sessionId, tabId, "emulation.setUserAgentOverride", {
      userAgent: override.userAgent || null,
    });
    if (override.acceptLanguage) {
      this.localeOverrideTabs.add(tabId);
      await this.bidi
        .send(sessionId, tabId, "emulation.setLocaleOverride", {
          locale: override.acceptLanguage.split(",")[0]?.trim() || null,
        })
        .catch(() => {});
    } else if (this.localeOverrideTabs.delete(tabId)) {
      await this.bidi
        .send(sessionId, tabId, "emulation.setLocaleOverride", { locale: null })
        .catch(() => {});
    }
  }

  async setTouchEmulationEnabled(
    _tabId: number,
    enabled: boolean,
    _maxTouchPoints?: number,
  ): Promise<void> {
    // 7.9: Touch emulation is unsupported on Firefox in both standard and enhanced modes.
    if (enabled) {
      const err = new Error("Touch emulation is not supported on Firefox") as Error & {
        code?: string;
        reason?: string;
      };
      err.code = "unsupported";
      err.reason = "touch_unsupported";
      throw err;
    }
  }

  // --- Internal event plumbing ---
  private sessionForTab(tabId: number): string | undefined {
    for (const [sessionId, tabs] of this.sessionTabs) {
      if (tabs.has(tabId)) return sessionId;
    }
    return undefined;
  }

  private emitTabEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    const handlers = this.tabEventHandlers.get(tabId);
    if (!handlers || handlers.size === 0) return;
    const source: TabEventSource = { tabId, targetKey: "root", isRootTarget: true };
    for (const handler of handlers) {
      try {
        handler(source, method, params);
      } catch {
        // Never break event fanout on listener errors.
      }
    }
  }

  private notifyDialogChanged(
    tabId: number,
    dialog: PendingJavaScriptDialog | null,
    reason?: "decision_timeout",
  ): void {
    for (const listener of this.dialogListeners) {
      try {
        listener(tabId, dialog, reason);
      } catch {
        // Ignore.
      }
    }
  }

  private appendConsoleEntry(tabId: number, entry: Omit<ConsoleEntry, "sequence">): void {
    const seq = (this.consoleSeqByTab.get(tabId) ?? 0) + 1;
    this.consoleSeqByTab.set(tabId, seq);
    const list = this.consoleByTab.get(tabId) ?? [];
    list.push({ ...entry, sequence: seq });
    if (list.length > MAX_CONSOLE_ENTRIES) {
      list.splice(0, list.length - MAX_CONSOLE_ENTRIES);
    }
    this.consoleByTab.set(tabId, list);
  }

  private attachHookBridgeListener(): void {
    if (typeof chrome === "undefined" || !chrome.runtime?.onMessage) return;
    chrome.runtime.onMessage.addListener((raw, sender) => {
      const msg = raw as { kind?: string; payload?: HookBridgePayload } | null;
      if (msg?.kind !== BSK_HOOK_BRIDGE_MSG || !msg.payload) return false;
      const tabId = sender.tab?.id;
      if (typeof tabId !== "number" || !this.controlledTabs.has(tabId)) return false;
      const payload = msg.payload;
      if (payload.kind === "console") {
        this.appendConsoleEntry(tabId, {
          kind: payload.entryKind,
          level: payload.level,
          text: payload.text,
          ...(payload.url ? { url: payload.url } : {}),
          ...(payload.line !== undefined ? { line: payload.line } : {}),
          ...(payload.column !== undefined ? { column: payload.column } : {}),
          timestamp: payload.timestamp / 1000,
          stack_trace: [],
          truncated: false,
        });
      } else if (payload.kind === "dialog_opened") {
        const seq = (this.dialogSeqByTab.get(tabId) ?? 0) + 1;
        this.dialogSeqByTab.set(tabId, seq);
        const info: JavaScriptDialogInfo = {
          type: payload.dialogType,
          message: payload.message,
          ...(payload.defaultPrompt ? { default_prompt: payload.defaultPrompt } : {}),
          url: payload.url,
          tab_id: tabId,
          sequence: seq,
          handled: "dismissed",
        };
        const list = this.dialogsByTab.get(tabId) ?? [];
        list.push(info);
        this.dialogsByTab.set(tabId, list);
      }
      return false;
    });
  }

  private bumpDialogCloseGen(tabId: number): void {
    this.dialogCloseGenByTab.set(tabId, (this.dialogCloseGenByTab.get(tabId) ?? 0) + 1);
  }

  private armDialogDecisionTimer(
    dialogId: string,
    entry: PendingBidiDialogEntry,
    delayMs: number,
  ): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.pendingDialogsById.get(dialogId) !== entry || entry.resolving) return;
      entry.resolving = true;
      this.pendingDialogsById.delete(dialogId);
      const tabId = entry.dialog.tab_id;
      const sessionId = this.sessionForTab(tabId) ?? entry.bidiSessionId;
      if (this.bidi?.isEnhanced() && sessionId) {
        void this.bidi
          .send(sessionId, tabId, "browsingContext.handleUserPrompt", {
            ...(entry.bidiContext ? { context: entry.bidiContext } : {}),
            accept: false,
          })
          .catch(() => {});
      }
      this.notifyDialogChanged(tabId, entry.dialog, "decision_timeout");
      if (this.pendingDialogs(tabId).length === 0) {
        this.notifyDialogChanged(tabId, null);
      }
    }, delayMs);
  }

  private recordBidiUserPromptOpened(
    tabId: number,
    params: Record<string, unknown>,
    bidiSessionId?: string,
  ): void {
    const rawType = String(params.type ?? "alert");
    const type =
      rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
        ? rawType
        : "alert";
    const message = String(params.message ?? "");
    const bidiContext =
      typeof params.context === "string" && params.context.length > 0 ? params.context : undefined;
    const alreadyPending = [...this.pendingDialogsById.values()].some(
      (entry) =>
        !entry.resolving &&
        entry.dialog.tab_id === tabId &&
        entry.dialog.type === type &&
        entry.dialog.message === message,
    );
    if (alreadyPending) return;
    const seq = (this.dialogSeqByTab.get(tabId) ?? 0) + 1;
    this.dialogSeqByTab.set(tabId, seq);
    const dialogId = `bidi-dlg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pending: PendingJavaScriptDialog = {
      id: dialogId,
      tab_id: tabId,
      sequence: seq,
      decision_deadline: Date.now() + DIALOG_DECISION_TIMEOUT_MS,
      type,
      message,
      ...(typeof params.defaultValue === "string" ? { default_prompt: params.defaultValue } : {}),
    };
    const entry: PendingBidiDialogEntry = {
      dialog: pending,
      bidiContext,
      bidiSessionId,
      resolving: false,
    };
    this.armDialogDecisionTimer(dialogId, entry, DIALOG_DECISION_TIMEOUT_MS);
    this.pendingDialogsById.set(dialogId, entry);
    this.emitTabEvent(tabId, "Page.javascriptDialogOpening", {
      type,
      message,
      url: pending.url ?? "",
      ...(pending.default_prompt !== undefined ? { defaultPrompt: pending.default_prompt } : {}),
    });
    this.notifyDialogChanged(tabId, pending);
  }

  private attachBidiEventListener(): void {
    this.bidi?.onEvent((event) => {
      const tabId = event.tab_id;
      if (typeof tabId !== "number") return;
      if (event.method === "browsingContext.userPromptOpened") {
        const bidiSessionId =
          typeof event.session_id === "string" && event.session_id.length > 0
            ? event.session_id
            : undefined;
        if (this.options.canControlDialog) {
          const closeGen = this.dialogCloseGenByTab.get(tabId) ?? 0;
          void this.options
            .canControlDialog(tabId)
            .then((allowed) => {
              if (!allowed) return;
              if ((this.dialogCloseGenByTab.get(tabId) ?? 0) !== closeGen) return;
              this.recordBidiUserPromptOpened(tabId, event.params, bidiSessionId);
            })
            .catch(() => {});
        } else {
          this.recordBidiUserPromptOpened(tabId, event.params, bidiSessionId);
        }
      } else if (event.method === "browsingContext.userPromptClosed") {
        this.bumpDialogCloseGen(tabId);
        const closedContext =
          typeof event.params.context === "string" && event.params.context.length > 0
            ? event.params.context
            : undefined;
        this.emitTabEvent(tabId, "Page.javascriptDialogClosed", {
          result: Boolean(event.params.accepted),
          userInput: typeof event.params.userText === "string" ? event.params.userText : "",
        });
        let removedAny = false;
        for (const [id, entry] of this.pendingDialogsById) {
          if (entry.dialog.tab_id !== tabId) continue;
          if (closedContext && entry.bidiContext && entry.bidiContext !== closedContext) continue;
          clearTimeout(entry.timer);
          this.pendingDialogsById.delete(id);
          removedAny = true;
          // Close only the oldest matching dialog on this tab so a synchronously chained
          // dialog stays registered.
          break;
        }
        if (removedAny && this.pendingDialogs(tabId).length === 0) {
          this.notifyDialogChanged(tabId, null);
        }
      } else if (event.method === "log.entryAdded") {
        const level = String(event.params.level ?? "info");
        const text = String(event.params.text ?? "");
        const type = String(event.params.type ?? "console");
        this.appendConsoleEntry(tabId, {
          kind: type === "javascript" ? "exception" : type === "console" ? "console" : "log",
          level,
          text,
          timestamp:
            typeof event.params.timestamp === "number"
              ? event.params.timestamp / 1000
              : Date.now() / 1000,
          stack_trace: [],
          truncated: false,
        });
      }
    });
  }
}

function createEnhancedModeRequiredError(capability: string): Error {
  const err = new Error(
    `Capability '${capability}' requires Firefox enhanced mode (run 'bsk browser enhance --wait')`,
  ) as Error & { code?: string; data?: Record<string, unknown> };
  err.code = "enhanced_mode_required";
  err.data = { capability };
  return err;
}

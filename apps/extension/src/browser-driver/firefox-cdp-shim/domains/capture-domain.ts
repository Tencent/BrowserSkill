/**
 * Firefox Screenshot, Screencast degradation, and Download observation domain (S-10).
 *
 * - `Page.captureScreenshot`: Firefox-exclusive `browser.tabs.captureTab(tabId, { rect, scale })`,
 *   verified in V8 to capture background tabs, minimized windows, and 6000px full-page rects.
 * - `Page.startScreencast`: uses BiDi `browsingContext.startScreencast` on Firefox >= 154 in
 *   enhanced mode, and degrades to `tabs.captureTab` polling (synthesizing `Page.screencastFrame`)
 *   on Firefox 153 or when the user declines enhanced mode (D8).
 * - `Page.downloadWillBegin`: synthesized from `chrome.downloads.onCreated`.
 */

import { firefoxBrowserApi } from "@/lib/browser-runtime";

export type CaptureEventSink = (
  tabId: number,
  method: string,
  params: Record<string, unknown>,
) => void;

export interface ScreenshotParams {
  format?: "png" | "jpeg";
  quality?: number;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  captureBeyondViewport?: boolean;
}

interface ActivePollingScreencast {
  tabId: number;
  timer: ReturnType<typeof setInterval>;
  sessionSeq: number;
  stopped: boolean;
  inFlight: boolean;
  format: "png" | "jpeg";
  quality: number;
}

export class FirefoxCaptureDomain {
  private readonly screencasts = new Map<number, ActivePollingScreencast>();
  private downloadListenerAttached = false;

  constructor(private readonly emitEvent: CaptureEventSink) {}

  async captureScreenshot(tabId: number, params: ScreenshotParams = {}): Promise<{ data: string }> {
    const format = params.format === "jpeg" ? "jpeg" : "png";
    const quality = typeof params.quality === "number" ? params.quality : 90;
    const captureTab = firefoxBrowserApi()?.tabs?.captureTab;

    let dataUrl: string;
    if (typeof captureTab === "function") {
      const options: {
        format: "png" | "jpeg";
        quality?: number;
        rect?: { x: number; y: number; width: number; height: number };
        scale?: number;
      } = {
        format,
        ...(format === "jpeg" ? { quality } : {}),
      };
      if (params.clip) {
        options.rect = {
          x: Math.max(0, params.clip.x),
          y: Math.max(0, params.clip.y),
          width: Math.max(1, params.clip.width),
          height: Math.max(1, params.clip.height),
        };
        if (typeof params.clip.scale === "number" && params.clip.scale > 0) {
          options.scale = params.clip.scale;
        }
      }
      dataUrl = await captureTab(tabId, options);
    } else {
      const tab = await chrome.tabs.get(tabId);
      if (typeof tab.windowId !== "number") {
        throw new Error(`Cannot capture screenshot for tab ${tabId}: missing windowId`);
      }
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format,
        ...(format === "jpeg" ? { quality } : {}),
      });
    }

    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    return { data: base64 };
  }

  /**
   * Degraded screencast polling via `tabs.captureTab` (D8 fallback).
   * Synthesizes standard `Page.screencastFrame` events for `VideoManager`.
   */
  startPollingScreencast(
    tabId: number,
    options: { format?: "png" | "jpeg"; quality?: number; intervalMs?: number } = {},
  ): void {
    this.stopPollingScreencast(tabId);
    const format = options.format === "png" ? "png" : "jpeg";
    const quality = options.quality ?? 75;
    const intervalMs = Math.max(120, options.intervalMs ?? 200);
    const state: ActivePollingScreencast = {
      tabId,
      sessionSeq: 0,
      stopped: false,
      inFlight: false,
      format,
      quality,
      timer: setInterval(() => {
        if (state.stopped || state.inFlight) return;
        state.inFlight = true;
        void this.captureScreenshot(tabId, { format: state.format, quality: state.quality })
          .then(async ({ data }) => {
            if (state.stopped) return;
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            const seq = ++state.sessionSeq;
            this.emitEvent(tabId, "Page.screencastFrame", {
              data,
              sessionId: seq,
              metadata: {
                offsetTop: 0,
                pageScaleFactor: 1,
                deviceWidth: tab?.width ?? 1280,
                deviceHeight: tab?.height ?? 720,
                scrollOffsetX: 0,
                scrollOffsetY: 0,
                timestamp: Date.now() / 1000,
              },
            });
          })
          .catch(() => {})
          .finally(() => {
            state.inFlight = false;
          });
      }, intervalMs),
    };
    this.screencasts.set(tabId, state);
  }

  stopPollingScreencast(tabId: number): void {
    const existing = this.screencasts.get(tabId);
    if (!existing) return;
    existing.stopped = true;
    clearInterval(existing.timer);
    this.screencasts.delete(tabId);
  }

  attachDownloadObserver(
    resolveTabIdForDownload: (item: chrome.downloads.DownloadItem) => number | undefined,
  ): void {
    if (
      this.downloadListenerAttached ||
      typeof chrome === "undefined" ||
      !chrome.downloads?.onCreated
    ) {
      return;
    }
    this.downloadListenerAttached = true;
    chrome.downloads.onCreated.addListener((item) => {
      // Ignore extension-initiated rerouted downloads (Firefox download-capture fallback).
      if (item.byExtensionId && item.byExtensionId === chrome.runtime?.id) return;
      const tabId = resolveTabIdForDownload(item);
      if (tabId === undefined) return;
      this.emitEvent(tabId, "Page.downloadWillBegin", {
        frameId: "0",
        guid: String(item.id),
        url: item.finalUrl || item.url,
        suggestedFilename: item.filename.split(/[\\/]/).pop() ?? "",
      });
    });
  }

  forgetTab(tabId: number): void {
    this.stopPollingScreencast(tabId);
  }
}

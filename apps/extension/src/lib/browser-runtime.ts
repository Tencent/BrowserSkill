/**
 * Browser runtime feature detection for Chromium vs Firefox MV3 builds.
 */

export type BrowserEngineName = "chromium" | "firefox";

export interface FirefoxBrowserInfo {
  name: string;
  vendor?: string;
  version: string;
  buildID?: string;
}

interface FirefoxBrowserGlobal {
  runtime?: {
    getBrowserInfo?: () => Promise<FirefoxBrowserInfo>;
    getFrameId?: (target: Window | Element) => number;
  };
  tabs?: {
    captureTab?: (
      tabId?: number,
      options?: {
        format?: "png" | "jpeg";
        quality?: number;
        rect?: { x: number; y: number; width: number; height: number };
        scale?: number;
      },
    ) => Promise<string>;
  };
  sessions?: {
    setWindowValue?: (windowId: number, key: string, value: unknown) => Promise<void>;
    getWindowValue?: (windowId: number, key: string) => Promise<unknown>;
    removeWindowValue?: (windowId: number, key: string) => Promise<void>;
    setTabValue?: (tabId: number, key: string, value: unknown) => Promise<void>;
    getTabValue?: (tabId: number, key: string) => Promise<unknown>;
    removeTabValue?: (tabId: number, key: string) => Promise<void>;
  };
  webRequest?: {
    filterResponseData?: (requestId: string) => {
      status?: string;
      ondata: ((event: { data: ArrayBuffer }) => void) | null;
      onstop: (() => void) | null;
      onerror: (() => void) | null;
      write(data: ArrayBuffer | Uint8Array): void;
      close(): void;
      disconnect(): void;
    };
  };
}

export function firefoxBrowserApi(): FirefoxBrowserGlobal | undefined {
  const scope = globalThis as unknown as { browser?: FirefoxBrowserGlobal };
  return scope.browser;
}

/** True when running in the Firefox build or under a `moz-extension://` origin. */
export function isFirefoxRuntime(): boolean {
  if (typeof __BSK_TARGET_BROWSER__ === "string" && __BSK_TARGET_BROWSER__ === "firefox") {
    return true;
  }
  try {
    const url = typeof chrome !== "undefined" ? chrome.runtime?.getURL?.("") : undefined;
    if (typeof url === "string" && url.startsWith("moz-extension://")) {
      return true;
    }
  } catch {
    // Ignore outside extension context.
  }
  if (typeof firefoxBrowserApi()?.runtime?.getBrowserInfo === "function") {
    return true;
  }
  return false;
}

export function browserEngine(): BrowserEngineName {
  return isFirefoxRuntime() ? "firefox" : "chromium";
}

/** Firefox marks `notifications.buttons` unsupported in its WebExtension schema. */
export function supportsNotificationButtons(): boolean {
  return !isFirefoxRuntime();
}

/** Chrome MV3 uses offscreen documents; Firefox event pages have a full DOM directly. */
export function supportsOffscreenDocuments(): boolean {
  return (
    !isFirefoxRuntime() &&
    typeof chrome !== "undefined" &&
    typeof chrome.offscreen?.createDocument === "function"
  );
}

/** Parse the major version number of Firefox, or null on non-Firefox runtimes. */
export async function getFirefoxMajorVersion(): Promise<number | null> {
  if (!isFirefoxRuntime()) return null;
  try {
    const info = await firefoxBrowserApi()?.runtime?.getBrowserInfo?.();
    if (info?.version) {
      const major = Number.parseInt(info.version.split(".")[0] ?? "", 10);
      if (Number.isFinite(major)) return major;
    }
  } catch {
    // Fallback to userAgent below.
  }
  if (typeof navigator !== "undefined") {
    const match = /Firefox\/(\d+)/.exec(navigator.userAgent);
    if (match) {
      const major = Number.parseInt(match[1] ?? "", 10);
      if (Number.isFinite(major)) return major;
    }
  }
  return null;
}

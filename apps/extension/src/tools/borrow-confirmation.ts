// ---------------------------------------------------------------------------
// requestBorrowConfirmation — picks the user-visible tab that should host the
// in-page borrow confirmation overlay, asks the user for approval, and also
// surfaces an OS-level Chrome notification so the user can spot the request
// even when the Agent Window has stolen focus.
// ---------------------------------------------------------------------------

import { supportsNotificationButtons } from "@/lib/browser-runtime";
import { ensureOverlayInjected } from "@/lib/runtime-content-scripts";
import type { RpcError } from "@/transport/types";
import { rpcError } from "./errors";

export interface BorrowRequestMessage {
  type: "borrow-request";
  requestId: string;
  tabId: number;
  tabTitle: string;
  isActiveTab: boolean;
  timeoutMs: number;
}

export interface BorrowCancelMessage {
  type: "borrow-cancel";
  requestId: string;
}

export interface BorrowResponseMessage {
  type: "borrow-response";
  allowed: boolean;
  timedOut?: boolean;
}

export const CONFIRMATION_TIMEOUT_MS = 60_000;
const EXIT_ANIMATION_MS = 150;
/** Matches BorrowConfirmationOverlay progress ring/bar transition (duration-1000). */
export const PROGRESS_TRANSITION_MS = 1000;
// Allow the countdown and progress transition to finish, plus delivery slack.
// Keep the legacy exit-fade allowance even though decisions are now sent immediately.
export const BACKGROUND_TIMEOUT_MS =
  CONFIRMATION_TIMEOUT_MS + PROGRESS_TRANSITION_MS + EXIT_ANIMATION_MS + 500;

/** Prefix for chrome.notifications ids the click handler dispatches on. */
export const BORROW_NOTIFICATION_PREFIX = "bh-borrow:";

// ---------------------------------------------------------------------------
// Injection seams (so tests don't need to monkey-patch global chrome.*)
// ---------------------------------------------------------------------------

export interface ChromeTabsForBorrow {
  get(tabId: number): Promise<chrome.tabs.Tab>;
  sendMessage(tabId: number, msg: unknown): Promise<unknown>;
  update?(
    tabId: number,
    updateProperties: chrome.tabs.UpdateProperties,
  ): Promise<chrome.tabs.Tab | undefined>;
}

export interface ChromeWindowsForBorrow {
  getLastFocused(filters: chrome.windows.QueryOptions): Promise<chrome.windows.Window>;
  getAll(filters: chrome.windows.QueryOptions): Promise<chrome.windows.Window[]>;
  update(windowId: number, props: chrome.windows.UpdateInfo): Promise<chrome.windows.Window>;
}

export interface ChromeNotificationsForBorrow {
  create(
    notificationId: string,
    options: chrome.notifications.NotificationOptions<true>,
  ): Promise<string>;
  clear(notificationId: string): Promise<boolean>;
}

export interface BorrowNotificationCopy {
  /** Notification title (e.g. "Agent wants to borrow a tab"). */
  title: string;
  /** Notification body — receives the target tab title. */
  body(tabTitle: string): string;
  /** Icon URL relative to the extension root. */
  iconUrl?: string;
  /**
   * Title for the OS notification's Allow button (button index 0). Clicking
   * it grants the borrow when the in-page overlay never reached the user
   * (e.g. every candidate window's content script was missing/uninjected).
   */
  allowButton: string;
  /**
   * Title for the OS notification's Deny button (button index 1). Clicking
   * it rejects the borrow as a real user-deny — never silently flipped to
   * allow.
   */
  denyButton: string;
}

export interface RequestBorrowConfirmationDeps {
  tabs?: ChromeTabsForBorrow;
  windows?: ChromeWindowsForBorrow;
  /** Pass `null` to opt out of OS-level notifications (tests). */
  notifications?: ChromeNotificationsForBorrow | null;
  /** Returns `true` when `windowId` belongs to *any* live session's Agent Window. */
  isAgentWindowId?: (windowId: number) => boolean;
  notificationCopy?: BorrowNotificationCopy;
}

export interface RequestBorrowConfirmationOptions {
  signal?: AbortSignal;
  deps?: RequestBorrowConfirmationDeps;
  timeoutMs?: number;
  autoAllow?: { get(): boolean; subscribe(listener: () => void): () => void };
}

// ---------------------------------------------------------------------------
// Pending notification registry (used by the on-click handler)
// ---------------------------------------------------------------------------

interface PendingBorrowNotification {
  windowId: number;
  tabId: number;
}

const pendingBorrowNotifications = new Map<string, PendingBorrowNotification>();

/**
 * Registry of pending borrow promises keyed by `notificationId`. The
 * `chrome.notifications.onButtonClicked` listener uses it to resolve the
 * matching `requestBorrowConfirmation` call when the user clicks Allow
 * (index 0) or Deny (index 1) on the OS notification.
 *
 * This is the *fallback* authorization path that fires when no candidate
 * user window could host the in-page overlay (every `chrome.tabs.sendMessage`
 * was rejected because the content script was not present). It preserves an
 * explicit authorization path without weakening the fail-closed timeout.
 */
const pendingBorrowDecisions = new Map<string, (allowed: boolean) => void>();

/** Test helper — clears the in-memory pending notification registry. */
export function __resetPendingBorrowNotificationsForTest(): void {
  pendingBorrowNotifications.clear();
}

/** Test helper — clears the in-memory pending decision registry. */
export function __resetPendingBorrowDecisionsForTest(): void {
  pendingBorrowDecisions.clear();
}

/**
 * Subset of `ChromeNotificationsForBorrow` the click handler actually needs.
 * Keeping the dependency narrow makes it obvious that the listener never
 * creates notifications on its own.
 */
export interface BorrowNotificationCleaner {
  clear(notificationId: string): Promise<boolean>;
}

/**
 * Registers a global `chrome.notifications.onClicked` listener that focuses
 * the user window hosting the pending borrow overlay when the user clicks the
 * notification. Safe to call once at SW startup.
 */
export function attachBorrowNotificationClickHandler(deps: {
  onClicked: chrome.events.Event<(notificationId: string) => void>;
  windows: Pick<ChromeWindowsForBorrow, "update">;
  notifications: BorrowNotificationCleaner;
}): { dispose(): void } {
  const handler = (notificationId: string) => {
    const pending = pendingBorrowNotifications.get(notificationId);
    if (!pending) return;
    void deps.windows.update(pending.windowId, { focused: true }).catch((err) => {
      console.debug("[bsk borrow] focus on notification click failed", err);
    });
    void deps.notifications.clear(notificationId).catch((err) => {
      console.debug("[bsk borrow] clear notification failed", err);
    });
  };
  deps.onClicked.addListener(handler);
  return {
    dispose: () => deps.onClicked.removeListener(handler),
  };
}

/**
 * Registers a global `chrome.notifications.onButtonClicked` listener so the
 * Allow / Deny buttons on the OS notification can resolve the matching
 * pending `requestBorrowConfirmation`. This is the explicit-authorization
 * fallback path used when every candidate user window's content script was
 * missing.
 *
 * Button index convention (matches `BorrowNotificationCopy`):
 *   - 0 → Allow → `resolve(true)`
 *   - 1 → Deny  → `resolve(false)`
 *
 * Safe to call once at SW startup. Repeated invocations attach independent
 * listeners (each `dispose()` removes only its own).
 */
export function attachBorrowNotificationButtonHandler(deps: {
  onButtonClicked: chrome.events.Event<(notificationId: string, buttonIndex: number) => void>;
}): { dispose(): void } {
  const handler = (notificationId: string, buttonIndex: number) => {
    const settle = pendingBorrowDecisions.get(notificationId);
    if (!settle) return;
    const allowed = buttonIndex === 0;
    settle(allowed);
  };
  deps.onButtonClicked.addListener(handler);
  return {
    dispose: () => deps.onButtonClicked.removeListener(handler),
  };
}

// ---------------------------------------------------------------------------
// Default chrome.* bindings (exported so background.ts can reuse them)
// ---------------------------------------------------------------------------

export const defaultBorrowChromeTabs: ChromeTabsForBorrow = {
  get: (id) => chrome.tabs.get(id),
  sendMessage: (id, msg) => chrome.tabs.sendMessage(id, msg, { frameId: 0 }),
  update: (id, props) => chrome.tabs.update(id, props),
};

export const defaultBorrowChromeWindows: ChromeWindowsForBorrow = {
  getLastFocused: (f) => chrome.windows.getLastFocused(f),
  getAll: (f) => chrome.windows.getAll(f),
  update: (id, p) => chrome.windows.update(id, p),
};

function resolveNotificationIconUrl(iconUrl?: string): string {
  const path = iconUrl ?? "icon/logo.png";
  if (/^(?:chrome-extension|moz-extension|https?|data|blob):/i.test(path)) return path;
  if (typeof chrome !== "undefined" && typeof chrome.runtime?.getURL === "function") {
    return chrome.runtime.getURL(path);
  }
  return path;
}

export const defaultBorrowChromeNotifications: ChromeNotificationsForBorrow = {
  create: async (id, opts) => {
    if (typeof chrome.notifications?.getPermissionLevel === "function") {
      const level = await new Promise<string>((resolve) => {
        try {
          chrome.notifications.getPermissionLevel((result) => {
            resolve(result ?? "granted");
          });
        } catch {
          resolve("granted");
        }
      });
      if (level === "denied") {
        throw new Error("Notifications permission denied");
      }
    }
    return new Promise<string>((resolve, reject) => {
      try {
        chrome.notifications.create(
          id,
          { ...opts, iconUrl: resolveNotificationIconUrl(opts.iconUrl) },
          (resultId) => {
            const err = chrome.runtime?.lastError;
            if (err) {
              reject(new Error(err.message ?? String(err)));
              return;
            }
            resolve(resultId ?? id);
          },
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  },
  clear: (id) =>
    new Promise<boolean>((resolve) => {
      try {
        chrome.notifications.clear(id, (cleared) => {
          resolve(cleared ?? false);
        });
      } catch (err) {
        console.debug("[bsk borrow] notifications.clear threw", err);
        resolve(false);
      }
    }),
};

const DEFAULT_NOTIFICATION_COPY: BorrowNotificationCopy = {
  title: "BrowserSkill: Agent wants to borrow a tab",
  body: (tabTitle) => `Approve or deny the borrow of "${tabTitle}".`,
  iconUrl: "icon/logo.png",
  allowButton: "Allow",
  denyButton: "Deny",
};

// ---------------------------------------------------------------------------
// URL injection-eligibility test
// ---------------------------------------------------------------------------

const EXTENSION_STORE_RES = [
  /^https:\/\/chrome\.google\.com\/webstore/i,
  /^https:\/\/chromewebstore\.google\.com/i,
  /^https:\/\/microsoftedge\.microsoft\.com\/addons/i,
];

/**
 * Returns true when the URL is one Chrome will reliably inject `<all_urls>`
 * content scripts into. Conservatively we accept *only* `http(s)://`:
 *
 *   - `file://` requires the per-extension "Allow access to file URLs"
 *     toggle the user almost never has on, and querying that toggle is async.
 *   - `ftp://` no longer hosts content scripts reliably in modern Chrome.
 *   - `about:` / `chrome:` / `chrome-extension:` / `edge:` / `devtools:` /
 *     `view-source:` / `data:` / `blob:` are blocked by the platform.
 *   - Extension storefronts are blocked by their own browser: the Chrome Web
 *     Store (legacy and new domains) under Chrome, and Edge Add-ons under Edge.
 *
 * Mirrors the implicit scheme list documented in
 * https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns.
 */
export function isInjectableContentScriptUrl(url: string | undefined): boolean {
  if (!url) return false;
  for (const re of EXTENSION_STORE_RES) {
    if (re.test(url)) return false;
  }
  return /^https?:\/\//i.test(url);
}

// ---------------------------------------------------------------------------
// Pick the user-visible tab(s) that may host the confirmation overlay
// ---------------------------------------------------------------------------

interface ConfirmationCandidate {
  tabId: number;
  windowId: number;
  tabUrl?: string;
  activateTab?: boolean;
  unminimizeWindow?: boolean;
}

async function listConfirmationCandidates(
  windows: ChromeWindowsForBorrow,
  isAgentWindowId: (windowId: number) => boolean,
  targetTab?: chrome.tabs.Tab,
): Promise<ConfirmationCandidate[]> {
  let lastFocusedWindow: chrome.windows.Window | null = null;
  const rawWindows = new Map<number, chrome.windows.Window>();

  try {
    const last = await windows.getLastFocused({
      populate: true,
      windowTypes: ["normal"],
    });
    if (typeof last?.id === "number") {
      lastFocusedWindow = last;
      rawWindows.set(last.id, last);
    }
  } catch (err) {
    console.debug("[bsk borrow] windows.getLastFocused failed", err);
  }

  try {
    const all = await windows.getAll({
      populate: true,
      windowTypes: ["normal"],
    });
    for (const w of all) {
      if (typeof w.id !== "number" || rawWindows.has(w.id)) continue;
      rawWindows.set(w.id, w);
    }
  } catch (err) {
    console.debug("[bsk borrow] windows.getAll failed", err);
  }

  const userWindows: chrome.windows.Window[] = [];
  for (const w of rawWindows.values()) {
    if (typeof w.id !== "number") continue;
    if (w.incognito) continue;
    // Never bounce the overlay back into a session's Agent Window — those
    // pages can't host a content script when they're on the about:blank
    // bootstrap URL, so they cannot surface an authorization decision.
    if (isAgentWindowId(w.id)) continue;
    userWindows.push(w);
  }

  const orderBucket = (bucket: chrome.windows.Window[]): chrome.windows.Window[] => {
    const out: chrome.windows.Window[] = [];
    const seen = new Set<number>();
    const push = (w: chrome.windows.Window | undefined | null) => {
      if (!w || typeof w.id !== "number" || seen.has(w.id) || !bucket.includes(w)) return;
      seen.add(w.id);
      out.push(w);
    };
    push(lastFocusedWindow);
    if (typeof targetTab?.windowId === "number") {
      push(bucket.find((w) => w.id === targetTab.windowId));
    }
    for (const w of bucket) push(w);
    return out;
  };

  const ordered = [
    ...orderBucket(userWindows.filter((w) => w.state !== "minimized")),
    ...orderBucket(userWindows.filter((w) => w.state === "minimized")),
  ];

  const candidates: ConfirmationCandidate[] = [];
  for (const w of ordered) {
    if (typeof w.id !== "number") continue;
    const activeTab = w.tabs?.find((t) => t.active === true) ?? null;
    if (!activeTab || typeof activeTab.id !== "number") continue;
    const tabUrl = activeTab.url ?? activeTab.pendingUrl ?? undefined;
    if (!isInjectableContentScriptUrl(tabUrl)) continue;
    candidates.push({
      tabId: activeTab.id,
      windowId: w.id,
      tabUrl,
      unminimizeWindow: w.state === "minimized",
    });
  }

  // When the user window's active tab is non-injectable (e.g. chrome://newtab/,
  // chrome://extensions/, Web Store) or later fails injection, fall back to the
  // target tab itself if it is an injectable non-incognito user tab.
  const targetUrl = targetTab?.url ?? targetTab?.pendingUrl ?? undefined;
  if (
    targetTab &&
    typeof targetTab.id === "number" &&
    typeof targetTab.windowId === "number" &&
    !targetTab.incognito &&
    !isAgentWindowId(targetTab.windowId) &&
    isInjectableContentScriptUrl(targetUrl) &&
    !candidates.some((c) => c.tabId === targetTab.id)
  ) {
    const ownerWindow = userWindows.find((w) => w.id === targetTab.windowId);
    if (ownerWindow || userWindows.length === 0) {
      candidates.push({
        tabId: targetTab.id,
        windowId: targetTab.windowId,
        tabUrl: targetUrl,
        activateTab: targetTab.active !== true,
        unminimizeWindow: ownerWindow?.state === "minimized",
      });
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Asks the user to confirm a tab borrow via an injected in-page UI plus an
 * OS-level Chrome notification.
 *
 * Selection of the overlay target tab:
 *   1. lastFocusedWindow (preferring the user's most recent normal window);
 *   2. any other normal window;
 * skipping any window that belongs to a session's Agent Window or whose
 * active tab cannot host a content script (chrome://, the Web Store, etc.).
 * Each candidate is tried in order — if `sendMessage` rejects (page raced
 * to a restricted URL between the query and the message; content script
 * still booting; extension just reloaded so the existing tab has no
 * listener; etc.) we move on to the next candidate.
 *
 * The OS notification carries Allow / Deny buttons that act as the
 * *explicit-authorization fallback* when every candidate fails sendMessage:
 * we no longer silently allow the borrow in that case, the promise stays
 * pending until the user clicks a notification button (resolves true/false)
 * or `BACKGROUND_TIMEOUT_MS` fires and safely denies the request.
 *
 * Clicking the notification body (vs. its buttons) focuses the chosen user
 * window so the overlay becomes visible — the previous behaviour.
 *
 * Returns `true` on user approval or when the effective preference permits
 * automatic borrowing. Other outcomes return a structured error, distinguishing
 * rejection, unavailable UI, timeout, and cancellation.
 */
export async function requestBorrowConfirmation(
  tabId: number,
  options: RequestBorrowConfirmationOptions = {},
): Promise<true | RpcError> {
  const { signal, deps = {} } = options;
  if (signal?.aborted) return { code: "cancelled", message: "tab_borrow aborted" };
  if (options.autoAllow?.get()) return true;
  const timeoutMs = options.timeoutMs ?? CONFIRMATION_TIMEOUT_MS;
  const tabsApi = deps.tabs ?? defaultBorrowChromeTabs;
  const windowsApi = deps.windows ?? defaultBorrowChromeWindows;
  const notificationsApi =
    deps.notifications === undefined ? defaultBorrowChromeNotifications : deps.notifications;
  const isAgentWindowId = deps.isAgentWindowId ?? (() => false);
  const copy = deps.notificationCopy ?? DEFAULT_NOTIFICATION_COPY;

  // The borrow pipeline already fetched this tab moments earlier
  // (validateBorrowTarget in tabs.ts), so a failure here is a transient
  // SW/page hiccup, not a missing tab. Fall back to a generic title and still
  // surface the overlay + notification so the user gets a real chance to
  // approve or deny.
  let targetTab: chrome.tabs.Tab | undefined;
  let tabTitle: string;
  try {
    targetTab = await tabsApi.get(tabId);
    tabTitle = targetTab.title ?? targetTab.url ?? String(tabId);
  } catch (err) {
    console.warn("[bsk borrow] could not get tab info — using fallback title", {
      tabId,
      error: err instanceof Error ? err.message : String(err),
    });
    tabTitle = String(tabId);
  }

  const candidates = await listConfirmationCandidates(windowsApi, isAgentWindowId, targetTab);
  if (signal?.aborted) return { code: "cancelled", message: "tab_borrow aborted" };
  if (options.autoAllow?.get()) return true;
  const canUsePopupFallback =
    !supportsNotificationButtons() &&
    typeof chrome !== "undefined" &&
    typeof chrome.windows?.create === "function" &&
    typeof chrome.runtime?.getURL === "function";
  if (candidates.length === 0 && !canUsePopupFallback) {
    console.warn("[bsk borrow] no injectable user window available — denying borrow", {
      tabId,
    });
    return rpcError(
      "unsupported",
      "confirmation_ui_unavailable",
      "No user tab can display the borrow confirmation",
    );
  }

  const requestId = createBorrowRequestId(tabId);
  const notificationId = `${BORROW_NOTIFICATION_PREFIX}${requestId}`;
  // Prefer the first candidate as the notification anchor: it is the window
  // the user is most likely already looking at (lastFocusedWindow), so the
  // notification's "click → focus that window" affordance lands them on the
  // overlay immediately.
  const notificationAnchor = candidates[0];
  if (!notificationAnchor && !canUsePopupFallback) {
    return rpcError(
      "unsupported",
      "confirmation_ui_unavailable",
      "No user tab can display the borrow confirmation",
    );
  }

  return new Promise<true | RpcError>((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let activeMessageTabId: number | null = null;
    let unsubscribe: (() => void) | undefined;
    let overlaysUnavailable = false;
    let notificationUnavailable = !notificationsApi;

    const checkUiUnavailable = () => {
      if (overlaysUnavailable && notificationUnavailable) {
        settle(
          rpcError(
            "unsupported",
            "confirmation_ui_unavailable",
            "No confirmation UI could be displayed",
          ),
        );
      }
    };

    const cleanupNotification = () => {
      if (!notificationsApi) return;
      pendingBorrowNotifications.delete(notificationId);
      pendingBorrowDecisions.delete(notificationId);
      void notificationsApi.clear(notificationId).catch((err) => {
        console.debug("[bsk borrow] notification clear failed", {
          notificationId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    let cleanupFallbackWindow: (() => void) | undefined;

    const settle = (allowed: boolean | RpcError) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe?.();
      cleanupFallbackWindow?.();
      cleanupFallbackWindow = undefined;
      dismissPendingOverlay();
      cleanupNotification();
      resolve(
        allowed === true
          ? true
          : allowed === false
            ? rpcError("cancelled", "user_denied", "User denied the tab borrow")
            : allowed,
      );
    };

    const dismissPendingOverlay = () => {
      if (activeMessageTabId === null) return;
      const cancelMessage: BorrowCancelMessage = {
        type: "borrow-cancel",
        requestId,
      };
      void Promise.resolve(tabsApi.sendMessage(activeMessageTabId, cancelMessage)).catch((err) => {
        console.debug("[bsk borrow] cancel message failed", {
          tabId,
          messageTabId: activeMessageTabId,
          requestId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    const onAbort = () => {
      settle({ code: "cancelled", message: "tab_borrow aborted" });
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const checkPolicy = () => {
      if (options.autoAllow?.get()) settle(true);
    };
    unsubscribe = options.autoAllow?.subscribe(checkPolicy);
    checkPolicy();
    if (settled) return;

    timeout = setTimeout(
      () => {
        console.info("[bsk borrow] confirmation timed out — denying borrow", {
          tabId,
          messageTabId: activeMessageTabId,
        });
        settle(
          rpcError(
            "timeout",
            "confirmation_timeout",
            "Timed out waiting for tab borrow confirmation",
          ),
        );
      },
      timeoutMs + PROGRESS_TRANSITION_MS + EXIT_ANIMATION_MS + 500,
    );

    // Bring the user window to the front so the overlay is visible even
    // when the Agent Window has stolen focus. This is fire-and-forget: if
    // it fails the overlay / OS notification still give the user a path.
    const focusCandidateWindow = (candidate: ConfirmationCandidate) =>
      windowsApi
        .update(
          candidate.windowId,
          candidate.unminimizeWindow ? { state: "normal", focused: true } : { focused: true },
        )
        .catch((err) => {
          console.debug("[bsk borrow] proactive focus of user window failed", err);
        });
    if (notificationAnchor) {
      void focusCandidateWindow(notificationAnchor);
    }

    // Surface the OS notification *before* messaging any candidate so the
    // user has a parallel signal even if every content script is missing.
    // The Allow / Deny buttons let the user authorize explicitly when the
    // in-page overlay never reached them.
    if (notificationsApi && notificationAnchor) {
      pendingBorrowNotifications.set(notificationId, {
        windowId: notificationAnchor.windowId,
        tabId: notificationAnchor.tabId,
      });
      const hasButtons = supportsNotificationButtons();
      if (hasButtons) {
        pendingBorrowDecisions.set(notificationId, settle);
      }
      notificationsApi
        .create(notificationId, {
          type: "basic",
          iconUrl: resolveNotificationIconUrl(copy.iconUrl),
          title: copy.title,
          message: copy.body(tabTitle),
          priority: 2,
          ...(hasButtons
            ? {
                requireInteraction: true,
                silent: false,
                buttons: [{ title: copy.allowButton }, { title: copy.denyButton }],
              }
            : {}),
        })
        .then(() => {
          if (settled) cleanupNotification();
        })
        .catch((err) => {
          console.debug("[bsk borrow] notifications.create failed — continuing overlay-only", {
            tabId,
            error: err instanceof Error ? err.message : String(err),
          });
          // Drop the registry entries on create failure: the click /
          // button handlers must not target a notification that never
          // appeared (Chrome would route a stale id to nowhere, but the
          // map would leak).
          pendingBorrowNotifications.delete(notificationId);
          pendingBorrowDecisions.delete(notificationId);
          notificationUnavailable = true;
          checkUiUnavailable();
        });
    }

    const openBorrowConfirmWindowFallback = (): boolean => {
      if (
        supportsNotificationButtons() ||
        typeof chrome === "undefined" ||
        typeof chrome.windows?.create !== "function" ||
        typeof chrome.runtime?.getURL !== "function"
      ) {
        return false;
      }
      const query = new URLSearchParams({
        requestId,
        title: tabTitle,
        heading: copy.title,
        body: copy.body(tabTitle),
        allow: copy.allowButton,
        deny: copy.denyButton,
      });
      const url = chrome.runtime.getURL(`borrow-confirm.html?${query.toString()}`);
      let popupWindowId: number | undefined;
      const closedBeforeCreate = new Set<number>();
      const detachListeners = () => {
        chrome.runtime.onMessage.removeListener(onDecision);
        chrome.windows.onRemoved.removeListener(onWindowRemoved);
      };
      const onDecision = (raw: unknown) => {
        const msg = raw as { kind?: string; requestId?: string; allowed?: boolean } | null;
        if (msg?.kind !== "bsk-borrow-window-decision" || msg.requestId !== requestId) return;
        detachListeners();
        settle(msg.allowed === true);
      };
      const onWindowRemoved = (closedId: number) => {
        if (popupWindowId === undefined) {
          closedBeforeCreate.add(closedId);
          return;
        }
        if (closedId === popupWindowId) {
          detachListeners();
          if (!settled) settle(false);
        }
      };
      cleanupFallbackWindow = () => {
        detachListeners();
        if (popupWindowId !== undefined) {
          const idToClose = popupWindowId;
          popupWindowId = undefined;
          void chrome.windows.remove(idToClose).catch(() => {});
        }
      };
      chrome.runtime.onMessage.addListener(onDecision);
      chrome.windows.onRemoved.addListener(onWindowRemoved);
      void chrome.windows
        .create({ url, type: "popup", width: 460, height: 240, focused: true })
        .then((win) => {
          popupWindowId = win?.id;
          if (settled && popupWindowId !== undefined) {
            const idToClose = popupWindowId;
            popupWindowId = undefined;
            void chrome.windows.remove(idToClose).catch(() => {});
          } else if (popupWindowId !== undefined && closedBeforeCreate.has(popupWindowId)) {
            detachListeners();
            settle(false);
          }
        })
        .catch(() => {
          detachListeners();
          cleanupFallbackWindow = undefined;
          notificationUnavailable = true;
          overlaysUnavailable = true;
          checkUiUnavailable();
        });
      return true;
    };

    const tryCandidate = (
      index: number,
      errorTrail: Array<{ candidate: ConfirmationCandidate; error: string }>,
    ): void => {
      if (settled) return;
      if (index >= candidates.length) {
        if (openBorrowConfirmWindowFallback()) {
          return;
        }
        // A notification can still provide approval when no page has a listener.
        console.warn(
          "[bsk borrow] every candidate user window failed sendMessage — awaiting notification button or timeout",
          {
            tabId,
            attempts: errorTrail,
          },
        );
        overlaysUnavailable = true;
        if (!supportsNotificationButtons()) notificationUnavailable = true;
        checkUiUnavailable();
        return;
      }
      const candidate = candidates[index];
      if (!candidate) {
        return;
      }
      if (index > 0 && pendingBorrowNotifications.has(notificationId)) {
        pendingBorrowNotifications.set(notificationId, {
          windowId: candidate.windowId,
          tabId: candidate.tabId,
        });
      }
      if (index > 0) {
        void focusCandidateWindow(candidate);
      }
      const isActiveTab = candidate.tabId === tabId;
      const message: BorrowRequestMessage = {
        type: "borrow-request",
        requestId,
        tabId,
        tabTitle,
        isActiveTab,
        timeoutMs,
      };
      activeMessageTabId = candidate.tabId;
      void (async () => {
        if (candidate.activateTab && typeof tabsApi.update === "function") {
          await tabsApi.update(candidate.tabId, { active: true }).catch((err) => {
            console.debug("[bsk borrow] activating fallback target tab failed", err);
          });
        }
        if (settled) return undefined;
        const injected = await ensureOverlayInjected(candidate.tabId, { force: true });
        if (!injected) {
          throw new Error("Overlay content script injection failed");
        }
        if (settled) return undefined;
        return tabsApi.sendMessage(candidate.tabId, message);
      })()
        .then((response) => {
          if (settled) return;
          const candidateResponse = response as BorrowResponseMessage | undefined;
          const isValidResponse =
            candidateResponse?.type === "borrow-response" &&
            typeof candidateResponse.allowed === "boolean";
          if (!isValidResponse && index + 1 < candidates.length) {
            const reason =
              response === undefined
                ? "Overlay receiver did not respond"
                : "Malformed borrow confirmation response";
            console.warn("[bsk borrow] invalid response from candidate — trying next", {
              tabId,
              messageTabId: candidate.tabId,
              messageWindowId: candidate.windowId,
              messageTabUrl: candidate.tabUrl,
              error: reason,
            });
            errorTrail.push({ candidate, error: reason });
            activeMessageTabId = null;
            tryCandidate(index + 1, errorTrail);
            return;
          }
          const allowed = isValidResponse && candidateResponse.allowed === true;
          console.info("[bsk borrow] confirmation response", { tabId, allowed });
          settle(
            candidateResponse?.timedOut
              ? rpcError(
                  "timeout",
                  "confirmation_timeout",
                  "Timed out waiting for tab borrow confirmation",
                )
              : isValidResponse
                ? allowed
                : rpcError(
                    "unsupported",
                    "confirmation_ui_unavailable",
                    "Invalid borrow confirmation response",
                  ),
          );
        })
        .catch((err) => {
          if (settled) return;
          const reason = err instanceof Error ? err.message : String(err);
          console.warn("[bsk borrow] sendMessage to candidate user window failed — trying next", {
            tabId,
            messageTabId: candidate.tabId,
            messageWindowId: candidate.windowId,
            messageTabUrl: candidate.tabUrl,
            error: reason,
          });
          errorTrail.push({ candidate, error: reason });
          activeMessageTabId = null;
          tryCandidate(index + 1, errorTrail);
        });
    };

    tryCandidate(0, []);
  });
}

function createBorrowRequestId(tabId: number): string {
  const now = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${tabId}-${now}-${random}`;
}

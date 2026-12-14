/**
 * Firefox enhanced-mode restart bridge (R-08, R-10, R-12).
 *
 * Handles daemon -> extension control-plane RPCs:
 *   - `enhance.consent`: opens `enhance-consent.html` popup window and returns user decision
 *   - `enhance.prepare`: tags windows/tabs via `browser.sessions.setWindowValue` /
 *     `setTabValue` (verified in V5) and returns an `EnhanceTabManifest`
 *   - `enhance.recover`: claims restored Agent Windows/tabs via `getWindowValue` /
 *     `getTabValue`, reopens any missing tabs from manifest, and reports `old -> new` tab IDs
 */

import { firefoxBrowserApi } from "@/lib/browser-runtime";
import { isAgentControlledTab, type SessionManager } from "@/session-manager/manager";
import { beginTabCreation } from "@/session-manager/tab-creation";
import type { Transport } from "@/transport/transport";
import type {
  EnhanceConsentRequestParams,
  EnhanceConsentResult,
  EnhancePrepareParams,
  EnhancePrepareResult,
  EnhanceProbeWindowParams,
  EnhanceProbeWindowResult,
  EnhanceRecoveredSession,
  EnhanceRecoverParams,
  EnhanceRecoverResult,
  EnhanceTabIdMapping,
  EnhanceTabManifest,
  EnhanceTabRecord,
  EnhanceWindowRecord,
  ProtocolFrame,
  RequestFrame,
} from "@/transport/types";
import { isRequestFrame } from "@/transport/types";

const CONSENT_STORAGE_PREFIX = "bsk_enhance_consent:";
const MANIFEST_STORAGE_KEY = "bsk_firefox_enhance_manifest";
const SESSION_WINDOW_KEY = "bsk_session_id";
const SESSION_OLD_WINDOW_KEY = "bsk_old_window_id";
const SESSION_TAB_KEY = "bsk_tab_meta";
const WINDOW_PROBE_URL_PREFIX = "about:blank#bsk-probe-";
const WINDOW_PROBE_TTL_MS = 3_000;

interface ActiveProbeTab {
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

const activeProbeTabs = new Map<number, ActiveProbeTab>();

interface SavedTabMeta {
  oldTabId: number;
  sessionId?: string;
  controlled: boolean;
  borrowed: boolean;
  originWindowId?: number;
}

export interface FirefoxEnhanceBridgeOptions {
  onConsentDecision?: (params: EnhanceConsentRequestParams, result: EnhanceConsentResult) => void;
  onSessionTabRestored?: (sessionId: string, tabId: number) => void;
  onSessionsChanged?: () => void | Promise<void>;
}

export const FIREFOX_ENHANCE_BRIDGE_METHODS: ReadonlySet<string> = new Set([
  "enhance.consent",
  "enhance.prepare",
  "enhance.recover",
  "enhance.probe_window",
]);

export function attachFirefoxEnhanceBridge(
  transport: Transport,
  sessions: SessionManager,
  options?: FirefoxEnhanceBridgeOptions,
): { dispose(): void } {
  const sub = transport.onMessage((frame: ProtocolFrame) => {
    if (!isRequestFrame(frame)) return;
    if (!FIREFOX_ENHANCE_BRIDGE_METHODS.has(frame.method)) {
      return;
    }
    void handleEnhanceRpc(frame, transport, sessions, options);
  });
  return {
    dispose: () => {
      sub.dispose();
      for (const tabId of [...activeProbeTabs.keys()]) {
        void closeProbeTab(tabId, sessions);
      }
    },
  };
}

async function handleEnhanceRpc(
  req: RequestFrame,
  transport: Transport,
  sessions: SessionManager,
  options?: FirefoxEnhanceBridgeOptions,
): Promise<void> {
  try {
    let result: unknown;
    if (req.method === "enhance.consent") {
      const consentParams = req.params as unknown as EnhanceConsentRequestParams;
      const consentResult = await handleConsent(consentParams);
      options?.onConsentDecision?.(consentParams, consentResult);
      result = consentResult;
    } else if (req.method === "enhance.prepare") {
      result = await handlePrepare(req.params as unknown as EnhancePrepareParams, sessions);
    } else if (req.method === "enhance.recover") {
      result = await handleRecover(
        req.params as unknown as EnhanceRecoverParams,
        sessions,
        options,
      );
    } else if (req.method === "enhance.probe_window") {
      result = await handleProbeWindow(req.params as unknown as EnhanceProbeWindowParams, sessions);
    }
    transport.send({ id: req.id, result });
  } catch (err) {
    transport.send({
      id: req.id,
      error: {
        code: "protocol_error",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

async function enrichConsentPrivacyWarnings(
  params: EnhanceConsentRequestParams,
): Promise<EnhanceConsentRequestParams> {
  if (params.action !== "enhance") {
    return params;
  }
  const existing = params.privacy_warnings ?? [];
  if (existing.some((w) => w.code === "private_windows_open")) {
    return params;
  }
  try {
    const allWindows = await chrome.windows.getAll();
    const privateWindowCount = allWindows.filter((w) => Boolean(w.incognito)).length;
    if (privateWindowCount > 0) {
      return {
        ...params,
        privacy_warnings: [
          ...existing,
          {
            code: "private_windows_open",
            message: `${privateWindowCount} Private Browsing window(s) are currently open and will NOT be restored after restart.`,
            severity: "high",
          },
        ],
      };
    }
  } catch {
    // Ignore if windows API is unavailable in test environments.
  }
  return params;
}

const activeConsentRequests = new Map<string, Promise<EnhanceConsentResult>>();
const consentActionChains = new Map<string, Promise<void>>();

async function handleConsent(params: EnhanceConsentRequestParams): Promise<EnhanceConsentResult> {
  const action = params.action || "enhance";
  const isRecovery = action === "degraded_recovery" || action === "unexpected_enhanced";
  // Recovery prompts represent one shared browser recovery state and are deduplicated
  // per action. Explicit `enhance` / `restore_normal` prompts deduplicate only identical
  // `enhance_id`s and serialize distinct `enhance_id`s so one request's decision is never
  // reused for a different workflow.
  const dedupKey = isRecovery
    ? action
    : params.enhance_id
      ? `${action}:${params.enhance_id}`
      : `${action}:${crypto.randomUUID()}`;
  const existing = activeConsentRequests.get(dedupKey);
  if (existing) {
    return existing;
  }

  const run = async (): Promise<EnhanceConsentResult> => {
    if (!isRecovery) {
      const prior = consentActionChains.get(action);
      if (prior) {
        await prior.catch(() => {});
      }
    }
    return runConsentDialog(params);
  };

  const promise = run().finally(() => {
    if (activeConsentRequests.get(dedupKey) === promise) {
      activeConsentRequests.delete(dedupKey);
    }
  });
  activeConsentRequests.set(dedupKey, promise);
  if (!isRecovery) {
    const chainTail = promise.then(
      () => undefined,
      () => undefined,
    );
    consentActionChains.set(action, chainTail);
    void chainTail.finally(() => {
      if (consentActionChains.get(action) === chainTail) {
        consentActionChains.delete(action);
      }
    });
  }
  return promise;
}

async function runConsentDialog(
  params: EnhanceConsentRequestParams,
): Promise<EnhanceConsentResult> {
  const enrichedParams = await enrichConsentPrivacyWarnings(params);
  const requestId = enrichedParams.enhance_id || crypto.randomUUID();
  const storageKey = `${CONSENT_STORAGE_PREFIX}${requestId}`;
  const timeoutMs = Math.max(5_000, Math.min(180_000, enrichedParams.timeout_ms ?? 120_000));
  const defaultApproveOnTimeout = enrichedParams.action === "degraded_recovery";

  await chrome.storage.session?.set?.({ [storageKey]: enrichedParams }).catch(() => {});

  return new Promise<EnhanceConsentResult>((resolve) => {
    let settled = false;
    let popupWindowId: number | undefined;
    const closedBeforeCreate = new Set<number>();

    const cleanup = () => {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.windows.onRemoved.removeListener(onWindowRemoved);
      void chrome.storage.session?.remove?.(storageKey).catch(() => {});
    };

    const finish = (res: EnhanceConsentResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const timer = setTimeout(() => {
      if (popupWindowId !== undefined) {
        void chrome.windows.remove(popupWindowId).catch(() => {});
      }
      finish({
        approved: defaultApproveOnTimeout,
        reason: defaultApproveOnTimeout ? "degraded_default_timeout" : "confirmation_timeout",
      });
    }, timeoutMs);

    const onMessage = (raw: unknown) => {
      const msg = raw as {
        kind?: string;
        requestId?: string;
        approved?: boolean;
        reason?: string;
      } | null;
      if (msg?.kind !== "bsk-enhance-consent-decision" || msg.requestId !== requestId) return;
      finish({
        approved: msg.approved === true,
        ...(msg.reason ? { reason: msg.reason } : {}),
      });
    };

    const onWindowRemoved = (closedId: number) => {
      if (popupWindowId === undefined) {
        closedBeforeCreate.add(closedId);
        return;
      }
      if (closedId === popupWindowId) {
        finish({ approved: false, reason: "enhance_declined" });
      }
    };

    chrome.runtime.onMessage.addListener(onMessage);
    chrome.windows.onRemoved.addListener(onWindowRemoved);

    const url = chrome.runtime.getURL(
      `enhance-consent.html?requestId=${encodeURIComponent(requestId)}`,
    );
    void chrome.windows
      .create({ url, type: "popup", width: 560, height: 480, focused: true })
      .then((win) => {
        popupWindowId = win?.id;
        if (settled && popupWindowId !== undefined) {
          void chrome.windows.remove(popupWindowId).catch(() => {});
        } else if (popupWindowId !== undefined && closedBeforeCreate.has(popupWindowId)) {
          finish({ approved: false, reason: "enhance_declined" });
        }
      })
      .catch((err) => {
        finish({
          approved: false,
          reason: err instanceof Error ? err.message : "confirmation_ui_unavailable",
        });
      });
  });
}

async function handlePrepare(
  _params: EnhancePrepareParams,
  sessions: SessionManager,
): Promise<EnhancePrepareResult> {
  const allWindows = await chrome.windows.getAll({ populate: true });
  const ffSessions = firefoxBrowserApi()?.sessions;
  const windows: EnhanceWindowRecord[] = [];
  const tabs: EnhanceTabRecord[] = [];
  let privateWindowCount = 0;

  for (const win of allWindows) {
    if (typeof win.id !== "number") continue;
    if (win.incognito) {
      privateWindowCount += 1;
      // Never persist Private Browsing tab URLs to storage.local or tag them for
      // recovery: Firefox intentionally drops private windows on restart, and
      // reopening them in a normal window would violate privacy guarantees.
      windows.push({
        window_id: win.id,
        incognito: true,
        focused: Boolean(win.focused),
        ...(typeof win.width === "number" ? { width: win.width } : {}),
        ...(typeof win.height === "number" ? { height: win.height } : {}),
      });
      continue;
    }
    const session = sessions.findByWindowId(win.id);
    if (ffSessions?.setWindowValue) {
      await ffSessions.setWindowValue(win.id, SESSION_OLD_WINDOW_KEY, win.id).catch(() => {});
      if (session) {
        await ffSessions
          .setWindowValue(win.id, SESSION_WINDOW_KEY, session.sessionId)
          .catch(() => {});
      }
    }
    windows.push({
      window_id: win.id,
      incognito: false,
      ...(session ? { session_id: session.sessionId } : {}),
      focused: Boolean(win.focused),
      ...(typeof win.width === "number" ? { width: win.width } : {}),
      ...(typeof win.height === "number" ? { height: win.height } : {}),
    });

    for (const tab of win.tabs ?? []) {
      if (typeof tab.id !== "number") continue;
      const controlled = session ? isAgentControlledTab(session, tab.id) : false;
      const borrowed = session ? session.borrowedTabs.has(tab.id) : false;
      const originWindowId = session
        ? session.borrowedTabs.get(tab.id)?.originalWindowId
        : undefined;
      if (ffSessions?.setTabValue) {
        const meta: SavedTabMeta = {
          oldTabId: tab.id,
          ...(session ? { sessionId: session.sessionId } : {}),
          controlled,
          borrowed,
          ...(originWindowId !== undefined ? { originWindowId } : {}),
        };
        await ffSessions.setTabValue(tab.id, SESSION_TAB_KEY, meta).catch(() => {});
      }
      tabs.push({
        tab_id: tab.id,
        window_id: win.id,
        url: tab.url ?? "about:blank",
        pinned: Boolean(tab.pinned),
        active: Boolean(tab.active),
        ...(typeof tab.groupId === "number" && tab.groupId >= 0 ? { group_id: tab.groupId } : {}),
        ...(session ? { session_id: session.sessionId } : {}),
        controlled,
        borrowed,
        ...(originWindowId !== undefined ? { origin_window_id: originWindowId } : {}),
      });
    }
  }

  const manifest: EnhanceTabManifest = {
    windows,
    tabs,
    private_window_count: privateWindowCount,
  };
  await chrome.storage.local.set({ [MANIFEST_STORAGE_KEY]: manifest }).catch(() => {});
  return { manifest };
}

async function handleRecover(
  params: EnhanceRecoverParams,
  sessions: SessionManager,
  options?: FirefoxEnhanceBridgeOptions,
): Promise<EnhanceRecoverResult> {
  const ffSessions = firefoxBrowserApi()?.sessions;
  const allWindows = await chrome.windows.getAll({ populate: true });
  const tabMappings: EnhanceTabIdMapping[] = [];
  const sessionWindowMap = new Map<string, { windowId: number; incognito: boolean }>();
  const oldToNewWindowId = new Map<number, number>();
  const windowSessionIds = new Map<number, string>();
  let fallbackUserWindowId: number | undefined;
  const sessionTabMappings = new Map<string, EnhanceTabIdMapping[]>();
  const sessionCreatedTabs = new Map<string, number[]>();
  const sessionBorrowedTabs = new Map<
    string,
    Array<{ tabId: number; originalWindowId: number; originalIndex?: number }>
  >();
  const restoredOldTabIds = new Set<number>();

  // First pass: map restored window IDs (both Agent Windows and user origin windows)
  // and clear ephemeral session tags so they do not linger across later normal restarts.
  for (const win of allWindows) {
    if (typeof win.id !== "number") continue;
    const savedOldWindowId = ffSessions?.getWindowValue
      ? await ffSessions.getWindowValue(win.id, SESSION_OLD_WINDOW_KEY).catch(() => undefined)
      : undefined;
    if (typeof savedOldWindowId === "number") {
      oldToNewWindowId.set(savedOldWindowId, win.id);
      await ffSessions?.removeWindowValue?.(win.id, SESSION_OLD_WINDOW_KEY).catch(() => {});
    }
    const savedSessionId = ffSessions?.getWindowValue
      ? await ffSessions.getWindowValue(win.id, SESSION_WINDOW_KEY).catch(() => undefined)
      : undefined;
    if (typeof savedSessionId === "string" && savedSessionId.length > 0) {
      sessionWindowMap.set(savedSessionId, {
        windowId: win.id,
        incognito: Boolean(win.incognito),
      });
      windowSessionIds.set(win.id, savedSessionId);
      await ffSessions?.removeWindowValue?.(win.id, SESSION_WINDOW_KEY).catch(() => {});
    } else if (!win.incognito && fallbackUserWindowId === undefined) {
      fallbackUserWindowId = win.id;
    }
  }

  const remapOriginWindowId = (sessionId: string, oldOriginWindowId: number): number => {
    const agentWinId = sessionWindowMap.get(sessionId)?.windowId;
    const mapped = oldToNewWindowId.get(oldOriginWindowId);
    if (mapped !== undefined && mapped !== agentWinId) return mapped;
    if (fallbackUserWindowId !== undefined && fallbackUserWindowId !== agentWinId) {
      return fallbackUserWindowId;
    }
    return oldOriginWindowId;
  };

  const recordSessionTab = (
    sessionId: string,
    newTabId: number,
    borrowed: boolean,
    originWindowId?: number,
  ) => {
    if (borrowed && typeof originWindowId === "number") {
      const list = sessionBorrowedTabs.get(sessionId) ?? [];
      list.push({
        tabId: newTabId,
        originalWindowId: remapOriginWindowId(sessionId, originWindowId),
      });
      sessionBorrowedTabs.set(sessionId, list);
    } else {
      const list = sessionCreatedTabs.get(sessionId) ?? [];
      list.push(newTabId);
      sessionCreatedTabs.set(sessionId, list);
    }
  };

  // Second pass: reclaim tagged tabs and clean up ephemeral tab values.
  for (const win of allWindows) {
    if (typeof win.id !== "number") continue;
    const savedSessionId = windowSessionIds.get(win.id);
    for (const tab of win.tabs ?? []) {
      if (typeof tab.id !== "number") continue;
      const savedMeta = ffSessions?.getTabValue
        ? ((await ffSessions.getTabValue(tab.id, SESSION_TAB_KEY).catch(() => undefined)) as
            | SavedTabMeta
            | undefined)
        : undefined;
      if (savedMeta !== undefined) {
        await ffSessions?.removeTabValue?.(tab.id, SESSION_TAB_KEY).catch(() => {});
      }
      if (savedMeta && typeof savedMeta.oldTabId === "number") {
        restoredOldTabIds.add(savedMeta.oldTabId);
        if (savedMeta.sessionId) {
          const mapping: EnhanceTabIdMapping = {
            old_tab_id: savedMeta.oldTabId,
            new_tab_id: tab.id,
          };
          tabMappings.push(mapping);
          const list = sessionTabMappings.get(savedMeta.sessionId) ?? [];
          list.push(mapping);
          sessionTabMappings.set(savedMeta.sessionId, list);
          if (savedMeta.controlled) {
            recordSessionTab(
              savedMeta.sessionId,
              tab.id,
              savedMeta.borrowed,
              savedMeta.originWindowId,
            );
          }
        }
      } else if (savedSessionId) {
        recordSessionTab(savedSessionId, tab.id, false);
      }
    }
  }

  // Fallback (7.3): Reopen any non-private tabs from manifest missing after session restore.
  let reopenedTabCount = 0;
  const reopenedBySession = new Map<string, string[]>();
  const manifest = params.manifest;
  const privateWindowIds = new Set(
    (manifest.windows ?? []).filter((w) => w.incognito).map((w) => w.window_id),
  );
  for (const expected of manifest.tabs ?? []) {
    if (restoredOldTabIds.has(expected.tab_id)) continue;
    if (privateWindowIds.has(expected.window_id)) continue;
    if (!expected.url || expected.url.startsWith("about:")) continue;
    let targetWindow = expected.session_id ? sessionWindowMap.get(expected.session_id) : undefined;
    try {
      let createdTabId: number | undefined;
      if (expected.session_id && targetWindow === undefined) {
        // Recreate a dedicated Agent Window rather than dropping Agent tabs into a user window.
        const createdWin = await chrome.windows.create({
          url: expected.url,
          focused: false,
        });
        if (typeof createdWin?.id === "number") {
          targetWindow = { windowId: createdWin.id, incognito: false };
          sessionWindowMap.set(expected.session_id, targetWindow);
          createdTabId = createdWin.tabs?.[0]?.id;
          if (createdTabId !== undefined && expected.pinned) {
            await chrome.tabs.update(createdTabId, { pinned: true }).catch(() => {});
          }
          reopenedTabCount += 1;
        }
      } else {
        const created = await chrome.tabs.create({
          url: expected.url,
          pinned: expected.pinned,
          active: expected.active,
          ...(targetWindow !== undefined ? { windowId: targetWindow.windowId } : {}),
        });
        createdTabId = created.id;
        reopenedTabCount += 1;
      }
      if (typeof createdTabId === "number" && expected.session_id) {
        const mapping: EnhanceTabIdMapping = {
          old_tab_id: expected.tab_id,
          new_tab_id: createdTabId,
        };
        tabMappings.push(mapping);
        const list = sessionTabMappings.get(expected.session_id) ?? [];
        list.push(mapping);
        sessionTabMappings.set(expected.session_id, list);
        if (expected.controlled) {
          recordSessionTab(
            expected.session_id,
            createdTabId,
            Boolean(expected.borrowed),
            expected.origin_window_id,
          );
        }
        const urls = reopenedBySession.get(expected.session_id) ?? [];
        urls.push(expected.url);
        reopenedBySession.set(expected.session_id, urls);
      }
    } catch {
      // Best-effort reopen.
    }
  }

  // R-08: Re-register every reclaimed Agent Window and its tabs into SessionManager
  // so subsequent tool RPCs can immediately act on the restored session without re-starting.
  const recoveredSessions: EnhanceRecoveredSession[] = [];
  for (const [sessionId, { windowId, incognito }] of sessionWindowMap) {
    const createdTabs = sessionCreatedTabs.get(sessionId) ?? [];
    const borrowedTabs = sessionBorrowedTabs.get(sessionId) ?? [];
    sessions.restoreSession({
      sessionId,
      agentWindowId: windowId,
      agentCreatedTabIds: createdTabs,
      borrowedTabs,
      incognito,
    });
    for (const tabId of createdTabs) {
      options?.onSessionTabRestored?.(sessionId, tabId);
    }
    for (const borrowed of borrowedTabs) {
      options?.onSessionTabRestored?.(sessionId, borrowed.tabId);
    }
    recoveredSessions.push({
      session_id: sessionId,
      agent_window_id: windowId,
      tab_mappings: sessionTabMappings.get(sessionId) ?? [],
      reopened_urls: reopenedBySession.get(sessionId) ?? [],
    });
  }

  if (recoveredSessions.length > 0) {
    await options?.onSessionsChanged?.();
  }

  await chrome.storage.local.remove(MANIFEST_STORAGE_KEY).catch(() => {});
  return {
    recovered_sessions: recoveredSessions,
    tab_mappings: tabMappings,
    reopened_tab_count: reopenedTabCount,
  };
}

async function closeProbeTab(tabId: number, sessions: SessionManager): Promise<void> {
  const entry = activeProbeTabs.get(tabId);
  if (!entry) return;
  activeProbeTabs.delete(tabId);
  clearTimeout(entry.timer);
  const ctx = sessions.get(entry.sessionId);
  ctx?.agentCreatedTabs.delete(tabId);
  await chrome.tabs?.remove?.(tabId).catch(() => {});
}

async function handleProbeWindow(
  params: EnhanceProbeWindowParams,
  sessions: SessionManager,
): Promise<EnhanceProbeWindowResult> {
  if (params.action === "open") {
    const ctx = sessions.get(params.session_id);
    if (!ctx) {
      throw new Error(`enhance.probe_window: unknown session '${params.session_id}'`);
    }
    const url = params.url ?? "";
    if (!url.startsWith(WINDOW_PROBE_URL_PREFIX)) {
      throw new Error(
        "enhance.probe_window: probe url must use the internal about:blank probe prefix",
      );
    }
    const finishCreation = beginTabCreation(ctx);
    let tabId: number;
    try {
      const created = await chrome.tabs.create({
        windowId: ctx.agentWindowId,
        url,
        active: false,
      });
      if (typeof created?.id !== "number") {
        throw new Error("enhance.probe_window: chrome.tabs.create returned no tab id");
      }
      tabId = created.id;
      ctx.agentCreatedTabs.add(tabId);
    } finally {
      finishCreation();
    }
    const timer = setTimeout(() => {
      void closeProbeTab(tabId, sessions);
    }, WINDOW_PROBE_TTL_MS);
    activeProbeTabs.set(tabId, { sessionId: params.session_id, timer });
    return { tab_id: tabId };
  }

  if (params.action === "close") {
    const tabId = params.tab_id;
    if (typeof tabId !== "number" || !Number.isSafeInteger(tabId) || tabId <= 0) {
      return {};
    }
    const entry = activeProbeTabs.get(tabId);
    if (!entry || entry.sessionId !== params.session_id) {
      return {};
    }
    await closeProbeTab(tabId, sessions);
    return { tab_id: tabId };
  }

  throw new Error(`enhance.probe_window: unsupported action '${String(params.action)}'`);
}

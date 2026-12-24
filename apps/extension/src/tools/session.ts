import { isControllerInfo } from "@/lib/controller-info";
import {
  DEFAULT_INTERACTION_PREFERENCES,
  type InteractionPreferenceStore,
  interactionPolicy,
} from "@/lib/interaction-preferences";
import { withTaskPreviewStop } from "@/lib/task-preview";
import { type SessionManager, SessionStartCleanupError } from "@/session-manager/manager";
import type {
  SessionStartParams as ProtocolSessionStartParams,
  RpcError,
  SessionStartResult,
  SessionStopParams,
  SessionStopResult,
} from "@/transport/types";
import type { DialogCleanupCdp } from "./dialogs";
import { rpcError } from "./errors";
import { clearHelpForSession } from "./human-loop";
import { clearObserveIdentityStreaksForSession } from "./observation";
import { clearRecordingForSession, type RecordDeps } from "./record";
import type { CdpRunner, ChromeTabsApi } from "./shared";
import { evictSessionCdpRunner, isRpcError } from "./shared";
import { chromeAgentOverlayResetApi, returnBorrowedTab, type TabManagementDeps } from "./tabs";

export type { SessionStartResult, SessionStopParams, SessionStopResult } from "@/transport/types";

/** Valid range for Agent Window dimensions in CSS pixels. */
export const WINDOW_SIZE_MIN = 100;
export const WINDOW_SIZE_MAX = 7680;

/**
 * Validate an optional width/height pair. Both must be given (or
 * neither), be integers, and fall within 100..=7680. Returns the size
 * to pass down, or an `invalid_params` RpcError.
 */
export function validateWindowSize(
  width: unknown,
  height: unknown,
): { width: number; height: number } | undefined | RpcError {
  if (width === undefined && height === undefined) return undefined;
  if (width === undefined || height === undefined) {
    return {
      code: "invalid_params",
      message: "width and height must be given together",
    };
  }
  for (const [name, value] of [
    ["width", width],
    ["height", height],
  ] as const) {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < WINDOW_SIZE_MIN ||
      value > WINDOW_SIZE_MAX
    ) {
      return {
        code: "invalid_params",
        message: `${name} must be an integer in 100..=7680`,
      };
    }
  }
  return { width: width as number, height: height as number };
}
/** Legacy input remains accepted at the handler boundary. */
export interface SessionStartParams extends Omit<ProtocolSessionStartParams, "controller"> {
  controller?: { name: string; project?: string | null; color?: string | null } | null;
  unattended?: boolean;
}

export interface SessionStartDeps {
  preferences?: InteractionPreferenceStore;
  signal?: AbortSignal;
}

export interface SessionStopDeps {
  signal?: AbortSignal;
  cdp?: Partial<Pick<CdpRunner, "releaseSessionTab" | "closeAgentTab">> &
    DialogCleanupCdp & {
      detachSession(sessionId: string): Promise<void>;
    };
  /**
   * Tab management deps forwarded to `returnBorrowedTab`. Defaults to
   * the production `chrome.tabs` / `chrome.windows` wrappers, but
   * tests can inject fakes so the auto-return path is unit-tested
   * without a real browser.
   */
  tabManagement?: TabManagementDeps;
  /**
   * Read-only Chrome tabs API used to *query* remaining tabs before deciding
   * whether to release the window. Kept separate from `tabManagement.tabs`
   * (a `TabMutationApi` that has no `query`) so the mutation interface stays
   * pure. Tests can inject a fake `ChromeTabsApi` too.
   */
  tabsQuery?: ChromeTabsApi;
  /** Optional recording runtime deps forwarded to `clearRecordingForSession`. */
  recording?: Partial<RecordDeps>;
}

/**
 * Handler for `tool.session_start` (called by the daemon over WS).
 *
 * Creates the Agent Window and registers a fresh SessionContext.
 */
export async function handleSessionStart(
  manager: SessionManager,
  params: SessionStartParams,
  deps: SessionStartDeps = {},
): Promise<SessionStartResult | RpcError> {
  if (!params?.session_id) {
    return {
      code: "invalid_params",
      message: "session.start requires session_id",
    };
  }
  if (params.unattended !== undefined && typeof params.unattended !== "boolean") {
    return { code: "invalid_params", message: "unattended must be a boolean" };
  }
  if (params.incognito !== undefined && typeof params.incognito !== "boolean") {
    return { code: "invalid_params", message: "incognito must be a boolean" };
  }
  const sizeOrErr = validateWindowSize(params.width, params.height);
  if (isRpcError(sizeOrErr)) return sizeOrErr;
  if (params.controller != null && !isControllerInfo(params.controller)) {
    return {
      code: "invalid_params",
      message:
        "controller requires a name (1..=80 characters), optional project (1..=120), no control characters, and optional #RRGGBB color",
    };
  }
  try {
    await deps.preferences?.readyOrFallback();
    const prefs = deps.preferences?.get() ?? DEFAULT_INTERACTION_PREFERENCES;
    const minimized = !params.focused && prefs.openAgentWindowMinimized;
    const ctx = await manager.start(params.session_id, {
      controller: params.controller ?? undefined,
      incognito: params.incognito,
      size: sizeOrErr,
      focused: params.focused,
      ...(minimized ? { minimized: true } : {}),
      reuseAgentWindow: prefs.reuseAgentWindow,
      signal: deps.signal,
    });
    return {
      agent_window_id: ctx.agentWindowId,
      interaction: interactionPolicy(prefs),
    };
  } catch (err) {
    if (err instanceof SessionStartCleanupError) {
      return rpcError("protocol_error", "cleanup_failed", err.message, {
        resource_type: "agent_window",
        resource_id: err.windowId,
      });
    }
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { name?: string }).name === "AbortError"
    ) {
      return { code: "cancelled", message: "session_start aborted" };
    }
    // chrome.windows.create / SessionManager failures are not CDP
    // failures (§4.5 reserves cdp_failed for raw CDP errors). Surface
    // them as protocol_error so the CLI maps to the right exit code
    // (review M4/M5 I5).
    return {
      code: "protocol_error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Handler for `tool.session_stop` (called by the daemon over WS).
 *
 * Teardown order is intentional and must not be reordered without
 * thinking through the consequences (review M8.4):
 *
 *   1. Return every borrowed tab to its original (or fallback)
 *      window. We MUST do this before closing the Agent Window —
 *      otherwise the borrowed tab gets removed along with the window.
 *   2. Clear the RefStore so any pending `@e1` resolver bails out
 *      cleanly (review parity with M6).
 *   3. Detach CDP sessions the extension still holds for this
 *      session (no-op if M6/M7 didn't attach to any tab).
 *   4. Close the agent-created tabs and the home tab (design §3.2),
 *      retaining the final tab in the window for Step 5 window cleanup.
 *   5. Release the window to the user (dropOnly) if user-created tabs
 *      remain. Otherwise close the window and any remaining agent tabs.
 *
 * Failures in step 1 keep the Agent Window open: a failed borrowed tab
 * may still be there, so closing the window would risk losing user
 * state. The daemon/CLI surface the failure and keep the session
 * retryable.
 */
export async function handleSessionStop(
  manager: SessionManager,
  params: SessionStopParams,
  deps: SessionStopDeps = {},
): Promise<SessionStopResult | RpcError> {
  return withTaskPreviewStop(manager, params?.session_id, () => stopSession(manager, params, deps));
}

async function stopSession(
  manager: SessionManager,
  params: SessionStopParams,
  deps: SessionStopDeps,
): Promise<SessionStopResult | RpcError> {
  if (!params?.session_id) {
    return {
      code: "invalid_params",
      message: "session.stop requires session_id",
    };
  }
  const ctx = manager.get(params.session_id);
  if (!ctx) {
    return {
      code: "not_found",
      message: `session ${params.session_id} unknown`,
    };
  }
  if (deps.signal?.aborted) {
    return { code: "cancelled", message: "session_stop aborted before teardown" };
  }

  // Remote access must end before returning a tab. Preserve the local recording
  // and help request when a failed return keeps its session alive for a retry.
  if (ctx.remote) {
    if (deps.recording) clearRecordingForSession(params.session_id, deps.recording);
    else clearRecordingForSession(params.session_id);
    clearHelpForSession(params.session_id);
    clearObserveIdentityStreaksForSession(params.session_id);
  }

  // Step 1: auto-return borrowed tabs. Dynamically pull unattempted keys so tabs
  // replaced mid-stop via `chrome.tabs.onReplaced` are still returned instead of stranded.
  const returnedTabIds: number[] = [];
  const returnFailures: SessionStopResult["return_failures"] = [];
  const attempted = new Set<number>();
  while (true) {
    if (manager.get(ctx.sessionId) !== ctx) return {};
    let tabId: number | undefined;
    for (const candidate of ctx.borrowedTabs.keys()) {
      if (!attempted.has(candidate)) {
        tabId = candidate;
        break;
      }
    }
    if (tabId === undefined) break;
    attempted.add(tabId);
    // A close event may have removed this borrow while another tab returned.
    if (!ctx.borrowedTabs.has(tabId)) continue;
    try {
      const tabManagement = {
        ...(deps.tabManagement ?? {}),
        tabsQuery: deps.tabsQuery ?? deps.tabManagement?.tabsQuery,
        cdp: deps.cdp ?? deps.tabManagement?.cdp,
        signal: deps.signal,
        isSessionLive: () => manager.get(ctx.sessionId) === ctx,
        isAgentWindowId:
          deps.tabManagement?.isAgentWindowId ??
          ((windowId: number) => manager.findByWindowId(windowId) !== null),
      };
      const outcome = await returnBorrowedTab(ctx, tabId, tabManagement);
      if (!ctx.borrowedTabs.has(tabId)) continue;
      if (typeof outcome === "object" && "code" in outcome) {
        console.warn(`[bsk session_stop] auto-return failed for tab ${tabId}`, outcome);
        returnFailures?.push({
          tab_id: tabId,
          code: outcome.code,
          message: outcome.message,
        });
      } else {
        returnedTabIds.push(outcome.tabId);
        ctx.borrowedTabs.delete(tabId);
      }
    } catch (err) {
      if (!ctx.borrowedTabs.has(tabId)) continue;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[bsk session_stop] auto-return threw for tab ${tabId}: ${message}`);
      returnFailures?.push({
        tab_id: tabId,
        code: "protocol_error",
        message,
      });
    }
  }

  // A previously failed tab may have closed during a later return. Only
  // confirmed close events remove borrows; ordinary move failures stay retryable.
  const pendingReturnFailures = returnFailures.filter((failure) =>
    ctx.borrowedTabs.has(failure.tab_id),
  );
  if (deps.signal?.aborted) {
    const nonCancelFailures = pendingReturnFailures.filter(
      (failure) => failure.code !== "cancelled",
    );
    if (nonCancelFailures && nonCancelFailures.length > 0) {
      return {
        ...(returnedTabIds.length > 0 ? { returned_tab_ids: returnedTabIds } : {}),
        return_failures: nonCancelFailures,
      };
    }
    return { code: "cancelled", message: "session_stop aborted during tab return" };
  }

  const result: SessionStopResult = {};
  if (returnedTabIds.length > 0) result.returned_tab_ids = returnedTabIds;
  if (pendingReturnFailures.length > 0) {
    result.return_failures = pendingReturnFailures;
    // A failed return means at least one borrowed user tab may still be
    // inside the Agent Window. Keep the session/window alive so the user
    // can retry `bsk session stop` or explicitly `bsk tab return` after the
    // underlying Chrome issue is resolved.
    return result;
  }

  // Step 2: clear the per-session RefStore (review M6/M7 parity).
  ctx.refStore.clear();

  if (!ctx.remote) {
    if (deps.recording) clearRecordingForSession(params.session_id, deps.recording);
    else clearRecordingForSession(params.session_id);
    clearHelpForSession(params.session_id);
    clearObserveIdentityStreaksForSession(params.session_id);
  }

  // Step 3: detach CDP sessions this session opened (no-op if none).
  try {
    await deps.cdp?.detachSession(params.session_id);
  } catch (error) {
    console.warn("[bsk] session stop detachSession failed", error);
  }

  if (deps.signal?.aborted) {
    return { code: "cancelled", message: "session_stop aborted before window close" };
  }

  return manager.withExpectedWindowClose(ctx, async () => {
    const interrupted = (): SessionStopResult | RpcError | undefined => {
      if (deps.signal?.aborted) return { code: "cancelled", message: "session_stop aborted" };
      // Another lifecycle event may have already released every page. A normal
      // last-tab close also removes the session; both paths need no more work.
      if (manager.get(ctx.sessionId) !== ctx) return result;
    };
    // Step 4: close every tab explicitly created by the agent, including the
    // home tab. `tabsApi` is a
    // TabMutationApi (remove only); `queryApi` is a separate read-only
    // ChromeTabsApi. If neither is injected, we conservatively fall back to
    // closing the window (see Step 5).
    const tabsApi = deps.tabManagement?.tabs;
    const queryApi = deps.tabsQuery;
    // Never remove the final remaining tab of an Agent Window via tabs.remove:
    // browsers configured to keep windows open on last-tab close (e.g. 360
    // Extreme Browser X, issue #826) immediately spawn a replacement New Tab
    // that Step 5 would mistake for a user tab, and Yandex 26.8 cancels future
    // debugger attachments when tabs.remove closes a window's last tab (issue
    // #272). Defer the final owned tab to Step 5 so windows.remove closes the
    // Agent Window directly once Step 5 confirms no user tabs remain.
    const deferredAgentTabs = new Set<number>();

    if (tabsApi) {
      // Close each agent-created tab that still exists.
      const agentCreatedTabIds = Array.from(ctx.agentCreatedTabs);
      for (const tabId of agentCreatedTabIds) {
        const ended = interrupted();
        if (ended) return ended;
        try {
          const closedViaDriver = await deps.cdp?.closeAgentTab?.(params.session_id, tabId);
          if (!closedViaDriver) {
            if (queryApi) {
              const liveTabs = await queryApi.query({ windowId: ctx.agentWindowId });
              const ended = interrupted();
              if (ended) return ended;
              if (liveTabs.length === 1 && liveTabs[0]?.id === tabId) {
                deferredAgentTabs.add(tabId);
                continue;
              }
            }
            await tabsApi.remove(tabId);
          }
          ctx.agentCreatedTabs.delete(tabId);
        } catch (err) {
          // Tab may already be gone (closed by the user). Non-fatal.
          console.warn(`[bsk session_stop] failed to close agent tab ${tabId}`, err);
        }
      }
    }

    const ended = interrupted();
    if (ended) return ended;

    // Step 5: decide whether to release (keep) the window or close it.
    // If Chrome cannot enumerate the window, never close known user pages.
    let shouldRelease = Boolean(ctx.observedTabs?.size || ctx.userAddedTabs?.size);
    if (queryApi) {
      try {
        const liveWindowTabs = await queryApi.query({ windowId: ctx.agentWindowId });
        const ended = interrupted();
        if (ended) return ended;
        // Only genuine *user* tabs count toward keeping the window open.
        // An agent tab that failed to close in Step 4 may still be present
        // here; if we counted it as a reason to release (dropOnly), the
        // window would be kept and that agent tab would leak (issue #57
        // regression). Exclude any id still tracked in agentCreatedTabs.
        const userTabs = liveWindowTabs.filter((t) => {
          if (t.id === undefined) return false;
          return !ctx.agentCreatedTabs.has(t.id);
        });
        let leakedAgentTabs = liveWindowTabs.filter(
          (t): t is chrome.tabs.Tab & { id: number } =>
            t.id !== undefined && ctx.agentCreatedTabs.has(t.id),
        );
        if (
          userTabs.length > 0 &&
          leakedAgentTabs.length > 0 &&
          tabsApi &&
          leakedAgentTabs.every((tab) => deferredAgentTabs.has(tab.id))
        ) {
          // A user opened a tab after Step 4 deferred the final agent tab.
          // It is now safe to remove that tab without closing the window.
          for (const tab of leakedAgentTabs) {
            const ended = interrupted();
            if (ended) return ended;
            try {
              const closedViaDriver = await deps.cdp?.closeAgentTab?.(params.session_id, tab.id);
              if (!closedViaDriver) {
                await tabsApi.remove(tab.id);
              }
              ctx.agentCreatedTabs.delete(tab.id);
            } catch (err) {
              console.warn(`[bsk session_stop] failed to close deferred agent tab ${tab.id}`, err);
            }
          }
          leakedAgentTabs = leakedAgentTabs.filter((tab) => ctx.agentCreatedTabs.has(tab.id));
        }
        if (leakedAgentTabs.length > 0 && userTabs.length > 0) {
          // Neither releasing ownership nor closing this mixed window is safe.
          // Keep the binding so a later stop can retry only the agent tabs.
          return rpcError(
            "protocol_error",
            "cleanup_failed",
            "Agent tabs could not be closed; user tabs were preserved and cleanup can be retried",
            {
              resource_type: "agent_window",
              resource_id: ctx.agentWindowId,
            },
          );
        }
        const failedAgentTabs = leakedAgentTabs.filter((tab) => !deferredAgentTabs.has(tab.id));
        if (failedAgentTabs.length > 0) {
          console.warn(
            `[bsk session_stop] ${failedAgentTabs.length} agent tab(s) failed to close; forcing window close instead of release`,
            failedAgentTabs.map((t) => t.id),
          );
        }
        shouldRelease = userTabs.length > 0;
      } catch {
        // A failed query does not prove the window is gone. Preserve the
        // release decision for observed popups and user-added tabs.
      }
    }

    const finished = interrupted();
    if (finished) return finished;

    if (shouldRelease) {
      // Keep the window + its user tabs; only drop the session binding and mark
      // the window eligible for reuse by a later mode-matched session.
      const observedTabIds = Array.from(ctx.observedTabs ?? []);
      await manager.stop(params.session_id, { dropOnly: true, reusable: true });
      evictSessionCdpRunner(deps.cdp, params.session_id);
      // Closing an agent tab may have reactivated an observed tab. Reset only
      // after dropping the session so subsequent overlay refreshes stay hidden.
      const overlayReset = deps.tabManagement?.agentOverlayReset ?? chromeAgentOverlayResetApi;
      for (const tabId of observedTabIds) {
        // Match tab_return: content-script replies must not delay session cleanup.
        void overlayReset.resetAgentOverlays(tabId, ctx.sessionId).catch(() => {
          // Restricted pages and unloaded content scripts cannot receive messages.
        });
      }
      result.window_released = true;
    } else {
      // Close the window and any remaining agent-owned tabs.
      await manager.stop(params.session_id);
      evictSessionCdpRunner(deps.cdp, params.session_id);
    }

    return result;
  });
}

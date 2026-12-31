import { isMissingNode } from "./errors";
// `tool.wait_for_navigation` — subscribe to CDP `Page.lifecycleEvent`
// on the target tab and wait until the requested phase fires. Design
// §4 / §7, plan M9.2.
//
// Sandbox follows the same rules as the navigate / interaction tools:
// `resolveTargetTab` + `enforceAgentWindow`. Borrowed tabs already
// inside the Agent Window are allowed; user-window tabs are refused
// with `permission_denied`.
//
// Implementation: reuses the M7 helper `ensureCdpReady` and
// `waitForLifecyclePassive` from navigation.ts. Reads the main frame via
// `Page.getFrameTree` so subframe lifecycle events cannot satisfy a
// page-level wait. A settled document only satisfies the wait after a short
// grace period without a navigation start; once a navigation starts or is
// already pending, only the successor document counts.
//
// `tool.wait_for_element` — wait until one element reaches a requested
// state (`visible` / `hidden` / `attached` / `detached`). It is the
// element-level counterpart of the lifecycle wait. One caller RPC replaces
// a hand-written `evaluate` + `wait-ms` loop with shared state semantics.
// This reduces caller round trips; it does not guarantee lower latency or
// prevent the browser from throttling the page's own work.
//
// `wait_for_element` probes deliberately go through the shared
// `resolveBackendNode` instead of a page-side promise. That keeps ref /
// selector / frame handling identical to every other tool.

import type { CdpDispatchGuard } from "@/browser-driver/chromium-cdp";
import {
  type FrameDocumentHandle,
  type FrameNodeHandle,
  isStaleFrameHandleError,
  toRootFrameHandle,
} from "@/browser-driver/frame-handles";
import type { SessionContext, SessionManager } from "@/session-manager/manager";
import { normaliseRef } from "@/session-manager/ref-store";
import type {
  ElementState,
  RpcError,
  WaitForElementParams,
  WaitForElementResult,
  WaitForNavigationParams,
  WaitForNavigationResult,
  WaitUntil,
} from "@/transport/types";
import { attachDialogs, markDialogCursor } from "./dialogs";
import { cdpError } from "./errors";
import { resolveBackendNode } from "./interaction";
import { cdpLifecycleName, ensureCdpReady, waitForLifecyclePassive } from "./navigation";
import {
  type CdpRunner,
  type ChromeTabsApi,
  delegateCdpRunner,
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  resolveTargetTab,
  sendToFrameHandle,
} from "./shared";

export interface WaitForNavigationDeps {
  cdp: CdpRunner;
  tabsApi: ChromeTabsApi;
  /** Abort hook (full chain wired in M10.2). */
  signal?: AbortSignal;
  defaultTimeoutMs?: number;
  /** Override how long a settled page is watched for a navigation to start. */
  navigationStartGraceMs?: number;
}

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

export async function handleWaitForNavigation(
  manager: SessionManager,
  params: WaitForNavigationParams,
  deps: WaitForNavigationDeps,
): Promise<WaitForNavigationResult | RpcError> {
  const ctxOrErr = lookupSession(manager, params, "wait_for_navigation");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  if (deps.signal?.aborted) {
    return { code: "cancelled", message: "wait_for_navigation aborted" };
  }
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "wait_for_navigation");
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const waitUntil: WaitUntil = params.wait_until ?? "load";
  const timeoutMs = params.timeout_ms ?? deps.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const expected = cdpLifecycleName(waitUntil);
  const deadline = performance.now() + timeoutMs;

  try {
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    await beforeDeadline(() => ensureCdpReady(deps.cdp, target.tabId), deadline, deps.signal);
    if (deps.signal?.aborted) {
      return { code: "cancelled", message: "wait_for_navigation aborted" };
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        reached: "timeout",
        error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms`,
      });
    }
    const outcome = await waitForLifecyclePassive(
      deps.cdp,
      target.tabId,
      expected,
      remainingMs,
      deps.signal,
      {
        // Chrome exposes a started but uncommitted navigation as `pendingUrl`.
        readNavigationPending: async () => {
          const live = await deps.tabsApi.get(target.tabId);
          return typeof live.pendingUrl === "string" && live.pendingUrl.length > 0;
        },
        startGraceMs: deps.navigationStartGraceMs,
      },
    );
    if (outcome.reached === "no_main_frame") {
      return { code: "cdp_failed", message: outcome.message };
    }
    if (outcome.reached === "cancelled") {
      return { code: "cancelled", message: "wait_for_navigation aborted" };
    }
    if (outcome.reached === "match") {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        reached: waitUntil,
      });
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      tab_id: target.tabId,
      reached: "timeout",
      error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms${
        outcome.lastLifecycle ? `; last observed "${outcome.lastLifecycle}"` : ""
      }`,
    });
  } catch (err) {
    if (deps.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { code: "cancelled", message: "wait_for_navigation aborted" };
    }
    if (err instanceof ElementWaitTimeout) {
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
        tab_id: target.tabId,
        reached: "timeout",
        error_text: `timed out waiting for lifecycle "${expected}" after ${timeoutMs}ms`,
      });
    }
    return cdpError(err);
  }
}

// ---------------------------------------------------------------------------
// tool.wait_for_element
// ---------------------------------------------------------------------------

export interface WaitForElementDeps {
  cdp: CdpRunner;
  tabsApi: ChromeTabsApi;
  signal?: AbortSignal;
  defaultTimeoutMs?: number;
}

/** Defaults mirror `bsk-protocol`'s documented ones. */
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 100;
/** A probe is several CDP calls; anything faster just burns the renderer. */
const MIN_POLL_MS = 16;
const MAX_POLL_MS = 2_000;
/** Same ceiling as `wait_ms` — a single RPC should not park a tab for longer. */
const MAX_TIMEOUT_MS = 300_000;

const WAIT_FOR_STATES: readonly ElementState[] = [
  "visible",
  "hidden",
  "attached",
  "detached",
] as const;

/**
 * Visibility predicate, kept in step with `scroll-visibility.ts`:
 * `checkVisibility` covers `display` / `visibility` / `opacity` /
 * `content-visibility`, and the rect check rejects the zero-box node that
 * still reports visible. `isConnected` is what separates "detached" from
 * "attached but hidden" — a detached node is not visible either, so the
 * order of these checks is what keeps the two states distinguishable.
 */
const STATE_PROBE = `function() {
  const element = this;
  if (!element || !element.isConnected) return { attached: false, visible: false };
  const visible = typeof element.checkVisibility === 'function'
    ? element.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
        contentVisibilityAuto: true,
      })
    : true;
  if (!visible) return { attached: true, visible: false };
  const rect = element.getBoundingClientRect();
  return { attached: true, visible: rect.width > 0 && rect.height > 0 };
}`;

interface Probe {
  attached: boolean;
  visible: boolean;
}

class ElementWaitTimeout extends Error {}

function checkBudget(deadline: number, signal?: AbortSignal): void {
  abortError(signal);
  if (performance.now() >= deadline) throw new ElementWaitTimeout();
}

/** Chrome cannot cancel an already dispatched read. Stop awaiting it, and
 * check the same budget at every subsequent dispatch so late replies cannot
 * continue the probe. The post-await check also covers a delayed timer callback. */
async function beforeDeadline<T>(
  run: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  checkBudget(deadline, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ElementWaitTimeout()), deadline - performance.now());
      onAbort = () => reject(new DOMException("wait-for-element aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const pending = run();
    // Consume late rejections on whichever racer loses so timeout/abort never
    // leaves an unhandled rejection when the in-flight CDP call later settles.
    void pending.catch(() => {});
    void interrupted.catch(() => {});
    const result = await Promise.race([pending, interrupted]);
    checkBudget(deadline, signal);
    return result;
  } catch (error) {
    checkBudget(deadline, signal);
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Does an observation of `(attached, visible)` satisfy `state`? */
export function satisfiesState(state: ElementState, attached: boolean, visible: boolean): boolean {
  switch (state) {
    case "visible":
      return visible;
    case "hidden":
      return !visible;
    case "attached":
      return attached;
    case "detached":
      return !attached;
  }
}

function abortError(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("wait-for-element aborted", "AbortError");
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("wait-for-element aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function handleWaitForElement(
  manager: SessionManager,
  params: WaitForElementParams,
  deps: WaitForElementDeps,
): Promise<WaitForElementResult | RpcError> {
  const ctxOrErr = lookupSession(manager, params, "wait-for-element");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;

  const hasRef = typeof params.ref === "string" && params.ref.trim().length > 0;
  const hasSelector = typeof params.selector === "string" && params.selector.trim().length > 0;
  // Exactly one, not "at least one": a caller that passes both has a bug
  // upstream, and silently preferring one of them would hide it.
  if (hasRef === hasSelector) {
    return {
      code: "invalid_params",
      message: "wait-for-element requires exactly one nonempty ref or selector",
    };
  }
  if (!WAIT_FOR_STATES.includes(params.state)) {
    return { code: "invalid_params", message: `wait-for-element: unknown state "${params.state}"` };
  }
  const timeoutMs = params.timeout_ms ?? deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return {
      code: "invalid_params",
      message: `wait-for-element: timeout_ms must be an integer in 1..${MAX_TIMEOUT_MS}`,
    };
  }
  const pollMs = params.poll_ms ?? DEFAULT_POLL_MS;
  if (!Number.isInteger(pollMs) || pollMs < MIN_POLL_MS || pollMs > MAX_POLL_MS) {
    return {
      code: "invalid_params",
      message: `wait-for-element: poll_ms must be an integer in ${MIN_POLL_MS}..${MAX_POLL_MS}`,
    };
  }
  if (deps.signal?.aborted) return { code: "cancelled", message: "wait-for-element aborted" };

  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "wait-for-element");
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const started = performance.now();
  const deadline = started + timeoutMs;
  // One object group for the whole wait, released in `finally`: probes
  // allocate a node handle each time, and a 10s wait at 100ms is ~100 of
  // them (same pattern as `wheel.ts`).
  const objectGroup = `bsk-wait-for-element-${crypto.randomUUID()}`;
  const objectHandles = new Map<string, FrameDocumentHandle>();
  let finished = false;
  const releaseHandle = (handle: FrameDocumentHandle) => {
    // Cleanup must not extend the wait's deadline, delay cancellation, or resurrect detached tabs.
    void (deps.cdp.resourceCleanup ?? deps.cdp)
      .sendToFrame(handle, "Runtime.releaseObjectGroup", { objectGroup }, { allowReattach: false })
      .catch(() => {});
  };
  const sendFrame = async <T>(
    handle: FrameDocumentHandle | FrameNodeHandle,
    method: string,
    args?: object,
    guard?: CdpDispatchGuard,
  ): Promise<T> => {
    checkBudget(deadline, deps.signal);
    const docHandle: FrameDocumentHandle = {
      tabId: handle.tabId,
      frameId: handle.frameId,
      loaderId: handle.loaderId,
      ...(handle.documentElementBackendNodeId !== undefined
        ? { documentElementBackendNodeId: handle.documentElementBackendNodeId }
        : {}),
    };
    const combinedSignal =
      guard?.signal && deps.signal
        ? AbortSignal.any([guard.signal, deps.signal])
        : (guard?.signal ?? deps.signal);
    let dispatchedResolve = false;
    try {
      return await sendToFrameHandle<T>(deps.cdp, handle, method, args, {
        ...guard,
        signal: combinedSignal,
        onDispatch: () => {
          checkBudget(deadline, deps.signal);
          if (method === "DOM.resolveNode") {
            dispatchedResolve = true;
            objectHandles.set(
              `${docHandle.tabId}:${docHandle.frameId}:${docHandle.loaderId}`,
              docHandle,
            );
          }
          guard?.onDispatch?.();
        },
      });
    } finally {
      // A resolveNode reply may allocate a handle after timeout/cancellation.
      if (finished && dispatchedResolve) releaseHandle(docHandle);
    }
  };
  const probeCdp: CdpRunner = delegateCdpRunner(deps.cdp, {
    send: <T>(tabId: number, method: string, args?: object, sig?: AbortSignal) =>
      sendFrame<T>(toRootFrameHandle(tabId), method, args, sig ? { signal: sig } : undefined),
    sendToFrame: sendFrame,
    ensureAttachedToUrl: async (tabId, expectedUrl, sig) => {
      checkBudget(deadline, deps.signal);
      const combined =
        sig && deps.signal ? AbortSignal.any([sig, deps.signal]) : (sig ?? deps.signal);
      await deps.cdp.ensureAttachedToUrl(tabId, expectedUrl, combined);
      checkBudget(deadline, deps.signal);
    },
    getMainFrameHandle: async (tabId, sig) => {
      checkBudget(deadline, deps.signal);
      const combined =
        sig && deps.signal ? AbortSignal.any([sig, deps.signal]) : (sig ?? deps.signal);
      const result = await deps.cdp.getMainFrameHandle(tabId, combined);
      checkBudget(deadline, deps.signal);
      return result;
    },
    getFrameDocuments: async (tabId, sig, options) => {
      checkBudget(deadline, deps.signal);
      const combined =
        sig && deps.signal ? AbortSignal.any([sig, deps.signal]) : (sig ?? deps.signal);
      const result =
        options !== undefined
          ? await deps.cdp.getFrameDocuments(tabId, combined, options)
          : await deps.cdp.getFrameDocuments(tabId, combined);
      checkBudget(deadline, deps.signal);
      return result;
    },
  });
  let probe: Probe | undefined;

  const finish = (satisfied: boolean) =>
    attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      tab_id: target.tabId,
      ...(params.ref ? { used_ref: normaliseRef(params.ref) } : {}),
      ...(params.selector ? { used_selector: params.selector } : {}),
      satisfied,
      attached: probe?.attached ?? null,
      visible: probe?.visible ?? null,
      elapsed_ms: Math.round(performance.now() - started),
    });

  const waitCleanup = new AbortController();
  const rootFrameCache: { id?: string } = {};
  try {
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    for (;;) {
      const next = await beforeDeadline(
        () =>
          probeState(
            probeCdp,
            ctx,
            target,
            params,
            objectGroup,
            objectHandles,
            deadline,
            waitCleanup.signal,
            rootFrameCache,
          ),
        deadline,
        deps.signal,
      );
      if (isRpcError(next)) return next;
      if (next) {
        probe = next;
        if (satisfiesState(params.state, next.attached, next.visible)) {
          return finish(true);
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return finish(false);
      // Shorten the final intervals to leave time for another bounded probe,
      // even when poll_ms >= timeout_ms. Keep a 16ms floor to avoid a busy loop.
      await sleep(Math.min(pollMs, Math.max(MIN_POLL_MS, remaining / 2), remaining), deps.signal);
    }
  } catch (error) {
    if (deps.signal?.aborted) return { code: "cancelled", message: "wait-for-element aborted" };
    if (error instanceof ElementWaitTimeout) return finish(false);
    return cdpError(error);
  } finally {
    finished = true;
    waitCleanup.abort();
    for (const handle of objectHandles.values()) releaseHandle(handle);
  }
}

function isTransientNavigationError(error: unknown, isChildFrame: boolean): boolean {
  if (isStaleFrameHandleError(error)) return true;
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.includes("Cannot find context with specified id") ||
    msg.includes("Execution context was destroyed") ||
    msg.includes("Inspected target navigated or closed") ||
    msg.includes("Could not find object with given id") ||
    msg.includes("changed or is no longer available")
  ) {
    return true;
  }
  if (!isChildFrame) return false;
  return msg.includes("Target closed") || msg.includes("Session with given id not found");
}

/**
 * One state observation.
 *
 * Resolution goes through the shared `resolveBackendNode`, so a selector
 * is re-queried on every probe (that is how "wait until it appears"
 * works) and a ref keeps the same staleness rules as every other tool.
 *
 * An unmatched selector is reported as a state. A missing frontend node id
 * during lookup returns null so the next poll re-queries the selector without
 * replacing the last completed observation. Other failures propagate:
 * folding a real CDP fault into `attached: false`
 * would let a broken probe masquerade as "the element really is gone",
 * and the caller uses exactly this distinction to decide whether the
 * case fails or is retried.
 */
async function probeState(
  cdp: CdpRunner,
  ctx: SessionContext,
  target: { tabId: number },
  params: WaitForElementParams,
  objectGroup: string,
  objectHandles: Map<string, FrameDocumentHandle>,
  deadline: number,
  stopSignal: AbortSignal,
  rootFrameCache: { id?: string },
): Promise<Probe | RpcError | null> {
  const node = await resolveBackendNode(cdp, ctx, target, params, "wait-for-element", false, {
    childTimeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
    stopSignal,
  });
  if (isRpcError(node)) {
    if (node.code === "not_found" && node.data?.reason === "selector_not_found") {
      return { attached: false, visible: false };
    }
    // A selector's frontend node id or execution context can expire across
    // DOM churn or main/child-frame navigation. Re-query on the next poll:
    // a replacement may already match, so this failed lookup is not an
    // observation of absence.
    if (
      params.selector &&
      node.code === "cdp_failed" &&
      (isMissingNode(node.message) || isTransientNavigationError(node.message, false))
    ) {
      return null;
    }
    return node;
  }

  let objectId: string | undefined;
  const isChildFrame = Boolean(node.handle.frameId);
  const docHandle: FrameDocumentHandle = {
    tabId: node.handle.tabId,
    frameId: node.handle.frameId,
    loaderId: node.handle.loaderId,
    ...(node.handle.documentElementBackendNodeId !== undefined
      ? { documentElementBackendNodeId: node.handle.documentElementBackendNodeId }
      : {}),
  };
  try {
    const resolved = await sendToFrameHandle<{ object?: { objectId?: string } }>(
      cdp,
      node.handle,
      "DOM.resolveNode",
      { backendNodeId: node.backendNodeId, objectGroup },
    );
    objectId = resolved.object?.objectId;
    if (objectId) {
      objectHandles.set(`${docHandle.tabId}:${docHandle.frameId}:${docHandle.loaderId}`, docHandle);
    }
  } catch (error) {
    if (params.selector && isTransientNavigationError(error, isChildFrame)) return null;
    // A missing ref identifies a removed node. A selector may already match
    // its replacement, so only a fresh lookup can establish its absence.
    if (!isMissingNode(error)) throw error;
    return params.selector ? null : { attached: false, visible: false };
  }
  if (!objectId) return { code: "cdp_failed", message: "DOM.resolveNode returned no objectId" };

  let reply: {
    result?: { value?: { attached?: boolean; visible?: boolean } };
    exceptionDetails?: { text?: string };
  };
  try {
    reply = await sendToFrameHandle(cdp, node.handle, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: STATE_PROBE,
      returnByValue: true,
    });
  } catch (error) {
    if (params.selector && isTransientNavigationError(error, isChildFrame)) return null;
    throw error;
  }
  const value = reply.result?.value;
  if (
    reply.exceptionDetails ||
    !value ||
    typeof value.attached !== "boolean" ||
    typeof value.visible !== "boolean" ||
    (!value.attached && value.visible)
  ) {
    // No usable shape: report a fault instead of inventing a state.
    return {
      code: "cdp_failed",
      message: reply.exceptionDetails?.text ?? "wait-for-element state probe returned nothing",
    };
  }
  // The selected node can also detach after its remote object was resolved.
  if (params.selector && !value.attached) return null;
  let visible = value.visible === true;
  if (
    (params.state === "visible" || params.state === "hidden") &&
    value.attached &&
    visible &&
    isChildFrame &&
    node.handle.frameId !== rootFrameCache.id
  ) {
    try {
      // Resolve the main frame ID cheaply (root target only) before querying the
      // full frame graph so an unrelated slow iframe never stalls a main-doc ref.
      if (!rootFrameCache.id) {
        const main = await cdp.getMainFrameHandle(target.tabId, stopSignal);
        if (main.frameId) rootFrameCache.id = main.frameId;
      }
      if (node.handle.frameId !== rootFrameCache.id) {
        const ancestorsVisible = await areAncestorFramesVisible(
          cdp,
          target.tabId,
          node.handle.frameId,
          objectGroup,
          objectHandles,
          deadline,
          stopSignal,
          rootFrameCache,
        );
        // Incomplete/vanishing frame ancestry is inconclusive — retry on the next
        // poll instead of claiming visible: true on an unverified chain.
        if (ancestorsVisible === null) return null;
        visible = ancestorsVisible;
      }
    } catch (error) {
      if (params.selector && isTransientNavigationError(error, true)) return null;
      throw error;
    }
  }
  return {
    attached: value.attached,
    visible,
  };
}

/** An element inside a hidden/zero-size iframe still reports visible in its own
 * document; verify every enclosing `<iframe>` owner up to the root document. */
async function areAncestorFramesVisible(
  cdp: CdpRunner,
  tabId: number,
  frameId: string,
  objectGroup: string,
  objectHandles: Map<string, FrameDocumentHandle>,
  deadline: number,
  stopSignal: AbortSignal,
  rootFrameCache: { id?: string },
): Promise<boolean | null> {
  const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
  const graph = await cdp.getFrameDocuments(tabId, stopSignal, {
    includeOwners: true,
    skipQuietWaitWhenIdle: true,
    childReadTimeoutMs: Math.min(remainingMs, 1_500),
  });
  if (graph.rootFrameId) rootFrameCache.id = graph.rootFrameId;
  if (graph.rootFrameId && frameId === graph.rootFrameId) return true;
  const frames = new Map(graph.frames.map((frame) => [frame.frameId, frame]));
  let current = frames.get(frameId);
  if (!current) return null;
  if (!current.parentFrameId) {
    return !graph.rootFrameId || current.frameId === graph.rootFrameId ? true : null;
  }
  const seen = new Set<string>();
  while (current.parentFrameId) {
    if (seen.has(current.frameId)) return null;
    seen.add(current.frameId);
    const parent = frames.get(current.parentFrameId);
    if (!parent || current.ownerBackendNodeId === undefined) return null;
    const ownerHandle: FrameNodeHandle = {
      ...parent.handle,
      backendNodeId: current.ownerBackendNodeId,
    };
    const ownerDocHandle: FrameDocumentHandle = {
      tabId: parent.handle.tabId,
      frameId: parent.handle.frameId,
      loaderId: parent.handle.loaderId,
      ...(parent.handle.documentElementBackendNodeId !== undefined
        ? { documentElementBackendNodeId: parent.handle.documentElementBackendNodeId }
        : {}),
    };
    let ownerObjectId: string | undefined;
    try {
      const resolved = await sendToFrameHandle<{ object?: { objectId?: string } }>(
        cdp,
        ownerHandle,
        "DOM.resolveNode",
        { backendNodeId: ownerHandle.backendNodeId, objectGroup },
        { signal: stopSignal },
      );
      ownerObjectId = resolved.object?.objectId;
      if (ownerObjectId) {
        objectHandles.set(
          `${ownerDocHandle.tabId}:${ownerDocHandle.frameId}:${ownerDocHandle.loaderId}`,
          ownerDocHandle,
        );
      }
    } catch (error) {
      if (isMissingNode(error)) return false;
      throw error;
    }
    if (!ownerObjectId) return false;
    const reply = await sendToFrameHandle<{
      result?: { value?: { attached?: boolean; visible?: boolean } };
      exceptionDetails?: { text?: string };
    }>(
      cdp,
      ownerHandle,
      "Runtime.callFunctionOn",
      {
        objectId: ownerObjectId,
        functionDeclaration: STATE_PROBE,
        returnByValue: true,
      },
      { signal: stopSignal },
    );
    const ownerState = reply.result?.value;
    if (
      reply.exceptionDetails ||
      !ownerState ||
      typeof ownerState.attached !== "boolean" ||
      typeof ownerState.visible !== "boolean"
    ) {
      return null;
    }
    if (!ownerState.attached || !ownerState.visible) return false;
    current = parent;
  }
  return !graph.rootFrameId || current.frameId === graph.rootFrameId ? true : null;
}

export const __testing__ = {
  DEFAULT_WAIT_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_POLL_MS,
  MIN_POLL_MS,
  MAX_POLL_MS,
  MAX_TIMEOUT_MS,
  STATE_PROBE,
};

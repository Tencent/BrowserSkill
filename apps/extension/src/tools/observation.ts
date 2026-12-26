import { parsePngDimensions } from "./png";
import { clearVisualCapture, issueVisualCapture } from "./visual-capture";
import { captureVisualScreenshot } from "./visual-screenshot";
import { deduplicateVisualCandidates } from "./vom/visual-dedup";
import { discoverVisualCandidates } from "./vom/visual-discovery";
import {
  clearObservationContinuation,
  type ObservationOutput,
  prepareVisualObservation,
  publishObservationPage,
  renderObservationOutput,
} from "./vom/visual-observation";

export { parsePngDimensions } from "./png";

import type { CapturedSceneInput, ObservationFacts } from "./vom/facts";
// Observation handlers — `tool.snapshot`, `tool.get_html`, `tool.screenshot`,
// and semantic `tool.observe` (design §7). Each handler resolves the target
// tab (defaulting to the Agent Window's active tab when omitted) and
// returns a payload that mirrors the bsk-protocol Rust structs.

import {
  type ActiveScopeBlock,
  applyVomInteractionRecovery,
  type CondSurface,
  isVomReferenceNode,
  type VomNode,
  type VomOptions,
  type VomScene,
} from "@browser-skill/vom";
import { readTimeoutDetails } from "@/browser-driver/command-deadline";
import { type FrameNodeHandle, isStaleFrameHandleError } from "@/browser-driver/frame-handles";
import {
  type CaptureSuppressSendToTab,
  withExtensionOverlayHidden,
} from "@/lib/capture-suppress-bridge";
import {
  isAgentControlledTab,
  type SessionContext,
  type SessionManager,
} from "@/session-manager/manager";
import type { RefStore } from "@/session-manager/ref-store";
import type {
  GetHtmlParams,
  GetHtmlResult,
  ObserveParams,
  ObserveResult,
  RpcError,
  ScreenshotParams,
  ScreenshotResult,
  SnapshotParams,
  SnapshotResult,
} from "@/transport/types";
import { attachDialogs, markDialogCursor } from "./dialogs";
import { rpcError } from "./errors";
import { resolveNodeGeometry } from "./frame-geometry";
import { screenshotPageRect } from "./geometry/coordinate-types";
import {
  type ChromeTabsApi,
  enforceToolTargetScope,
  isRpcError,
  lookupSession,
  type ResolvedTargetTab,
  resolveCdpAccessibleTargetTab,
  type CdpRunner as SharedCdpRunner,
  sendToFrameHandle,
  normaliseRef as sharedNormaliseRef,
  type ToolEffect,
} from "./shared";
import { lookupRefTarget, resolveSnapshotRef } from "./snapshot-ref";
import { pointReachesTarget } from "./target-hit";
import {
  captureControlledViewport,
  isHiddenCompositorSurface,
  withAuraCompositorKeepalive,
} from "./viewport-screenshot";
import { type CapturedNode, type CapturedSurfaceProbe, probeHoverSurfaces } from "./vom/capture";
import {
  type AccessibilityLease,
  OBSERVE_IDENTITY_CHANGED,
  semanticCapture,
  withObservationFacts,
} from "./vom/capture-coordinator";
import type { FrameDocument as CapturedFrameDocument } from "./vom/frame-document";
import { withOverlayBypass } from "./vom/hover-perception";
import { markHitThroughLayers } from "./vom/layer-hit-check";
import { probeTooltipNames } from "./vom/name-enrichment";
import {
  type CaptureVomObservationResult,
  projectRecordSafeObservation,
} from "./vom/record-safe-observation";
import {
  buildSemanticGraph,
  buildSemanticVomScene,
  normalizeSemanticStructure,
  projectSemanticGraph,
  resolveSemanticGraph,
  type SemanticAxNode,
} from "./vom/semantic-graph";

// ---------------------------------------------------------------------------
// Shared helpers (legacy aliases — observation.ts kept exporting these
// for M6 callers; the live implementations now live in `./shared`).
// ---------------------------------------------------------------------------

export interface ChromeTabsCaptureApi extends ChromeTabsApi {
  captureVisibleTab(windowId: number, opts: chrome.tabs.CaptureVisibleTabOptions): Promise<string>;
}

export const chromeTabsCaptureApi: ChromeTabsCaptureApi = {
  captureVisibleTab: (windowId, opts) => chrome.tabs.captureVisibleTab(windowId, opts),
  get: (tabId) => chrome.tabs.get(tabId),
  query: (q) => chrome.tabs.query(q),
};

/** Re-export so the M6 test suite keeps its import path. */
export const normaliseRef = sharedNormaliseRef;

// ---------------------------------------------------------------------------
// screenshot — `tool.screenshot`
// ---------------------------------------------------------------------------

/**
 * Strip the `data:image/...;base64,` prefix from a Chrome
 * `captureVisibleTab` dataURL and return the raw base64 payload.
 * Falls back to the input untouched when the prefix is missing
 * (defensive — Chrome has always included it but we don't want to
 * crash if a fork changes behaviour).
 */
export function stripDataUrlPrefix(dataUrl: string): string {
  const m = /^data:image\/[a-z+]+;base64,/i.exec(dataUrl);
  return m ? dataUrl.slice(m[0].length) : dataUrl;
}

export interface ScreenshotDeps {
  cdp?: SharedCdpRunner;
  tabsApi: ChromeTabsApi;
  captureApi: ChromeTabsCaptureApi;
  /**
   * Bridge used to hide the in-page overlay while a screenshot is taken,
   * so captured frames only contain page content. Defaults to
   * `chrome.tabs.sendMessage`; tests inject a fake.
   */
  sendToTab?: CaptureSuppressSendToTab;
}

function cancelled(tool: string): RpcError {
  return { code: "cancelled", message: `${tool} aborted` };
}

function abortError(tool: string): Error {
  const error = new Error(`${tool} aborted`);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

function throwIfAborted(signal: AbortSignal | undefined, tool: string): void {
  if (signal?.aborted) throw abortError(tool);
}

async function captureElementScreenshot(
  cdp: SharedCdpRunner,
  tabId: number,
  handle: FrameNodeHandle,
  signal?: AbortSignal,
  scrollIntoView = true,
): Promise<{ image_base64: string; width: number; height: number } | RpcError> {
  if (signal?.aborted) return cancelled("screenshot");
  const geometry = await resolveNodeGeometry(cdp, tabId, handle, { scrollIntoView });
  if (isRpcError(geometry)) {
    if (!scrollIntoView && geometry.code === "permission_denied") {
      return rpcError(
        "permission_denied",
        "element_not_visible",
        "element is not visible in the current viewport; unborrowed user tabs are not scrolled for screenshot --ref (borrow the tab first to capture off-screen elements)",
      );
    }
    return geometry;
  }
  if (signal?.aborted) return cancelled("screenshot");
  const rect = geometry.topBounds;
  const clip = screenshotPageRect(rect, geometry.topViewport);
  if (!clip) return { code: "cdp_failed", message: "invalid screenshot coordinate space" };

  try {
    const shot = await cdp.send<{ data?: string }>(tabId, "Page.captureScreenshot", {
      format: "png",
      clip: {
        ...clip.rect,
        scale: 1,
      },
    });
    if (signal?.aborted) return cancelled("screenshot");
    const image_base64 = shot.data ?? "";
    if (!image_base64) {
      return { code: "cdp_failed", message: "Page.captureScreenshot returned no data" };
    }
    const dims = parsePngDimensions(image_base64) ?? {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    return { image_base64, width: dims.width, height: dims.height };
  } catch (err) {
    return {
      code: "cdp_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Full-tab PNG capture. The primary path is `chrome.tabs.captureVisibleTab`;
 * when it rejects, fall back to CDP `Page.captureScreenshot` with
 * `fromSurface: true`. `captureVisibleTab` reads back the window surface,
 * which fails outright on some Windows/Chrome combinations (Chromium's
 * FAILURE_REASON_READBACK_FAILED — "Failed to capture tab: image readback
 * failed"); the CDP path captures through the renderer's BeginFrame
 * pipeline instead, which does not depend on that readback.
 *
 * When both paths fail the returned error carries
 * `data.reason = "screenshot_capture_failed"` and both underlying messages
 * so the CLI can point the user at the browser-side cause.
 */
async function captureFullTabPng(
  deps: ScreenshotDeps,
  ctx: SessionContext,
  target: ResolvedTargetTab,
  signal?: AbortSignal,
): Promise<string | RpcError> {
  if (signal?.aborted) return cancelled("screenshot");
  try {
    const dataUrl = await deps.captureApi.captureVisibleTab(target.windowId, { format: "png" });
    if (signal?.aborted) return cancelled("screenshot");
    return stripDataUrlPrefix(dataUrl);
  } catch (primaryErr) {
    if (signal?.aborted) return cancelled("screenshot");
    const cdp = deps.cdp;
    if (!cdp) {
      return {
        code: "cdp_failed",
        message: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      };
    }
    let fallbackMsg: string;
    try {
      if (signal?.aborted) return cancelled("screenshot");
      cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
      await cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
      if (signal?.aborted) return cancelled("screenshot");
      const shot = await withAuraCompositorKeepalive(cdp, target.tabId, true, signal, async () => {
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const pending = cdp.send<{ data?: string }>(target.tabId, "Page.captureScreenshot", {
            format: "png",
            fromSurface: true,
          });
          void pending?.catch?.(() => {});
          return await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              fallbackTimer = setTimeout(
                () => reject(new Error("Viewport capture timed out")),
                10_500,
              );
            }),
          ]);
        } finally {
          clearTimeout(fallbackTimer);
        }
      });
      if (signal?.aborted) return cancelled("screenshot");
      if (shot.data) return shot.data;
      fallbackMsg = "Page.captureScreenshot returned no data";
    } catch (fallbackErr) {
      fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
    }
    const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    return rpcError(
      "cdp_failed",
      "screenshot_capture_failed",
      `captureVisibleTab failed: ${primaryMsg}; CDP Page.captureScreenshot fallback failed: ${fallbackMsg}`,
    );
  }
}

export async function handleScreenshot(
  manager: SessionManager,
  params: ScreenshotParams,
  deps: ScreenshotDeps,
  signal?: AbortSignal,
): Promise<ScreenshotResult | RpcError> {
  if (signal?.aborted) return cancelled("screenshot");
  const ctxOrErr = lookupSession(manager, params, "screenshot");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const target = await resolveCdpAccessibleTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
    "screenshot",
  );
  if (isRpcError(target)) return target;
  if (signal?.aborted) return cancelled("screenshot");
  const dialogCursor = deps.cdp ? markDialogCursor(deps.cdp, target.tabId) : 0;
  const withShotDialogs = <T extends object>(result: T) =>
    deps.cdp ? attachDialogs(deps.cdp, target.tabId, dialogCursor, result) : result;

  const ref = typeof params.ref === "string" && params.ref.length > 0 ? params.ref : null;
  if (ref) {
    if (!deps.cdp) {
      return { code: "cdp_failed", message: "screenshot ref capture requires CDP" };
    }
    const entry = lookupRefTarget(ctx, ref, target.tabId);
    if (entry?.kind === "visual-region") {
      clearVisualCapture(ctx.refStore, ref);
      deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
      await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
      if (signal?.aborted) return cancelled("screenshot");
      const verifiedEntry = lookupRefTarget(ctx, ref, target.tabId);
      if (verifiedEntry !== entry) {
        if (!verifiedEntry) {
          const missing = resolveSnapshotRef(ctx, ref, target.tabId);
          if (isRpcError(missing)) return missing;
        }
        return rpcError(
          "not_found",
          "visual_target_changed",
          "visual ref changed during attachment; observe again before requesting a screenshot",
        );
      }
      const hiddenSurface = await isHiddenCompositorSurface(target.active, target.windowId);
      const captured = await withAuraCompositorKeepalive(
        deps.cdp,
        target.tabId,
        hiddenSurface,
        signal,
        () =>
          withExtensionOverlayHidden(
            target.tabId,
            () => captureVisualScreenshot(deps.cdp!, entry.candidate, signal),
            deps.sendToTab,
          ),
      );
      if (isRpcError(captured)) return captured;
      const { mapping, ...image } = captured;
      const captureId = mapping
        ? issueVisualCapture(ctx.refStore, ref, entry, mapping, image.width, image.height)
        : undefined;
      return withShotDialogs({
        ...image,
        format: "png",
        tab_id: target.tabId,
        ...(captureId
          ? { capture_id: captureId }
          : {
              capture_unavailable:
                image.capture_unavailable ??
                "observation replaced during capture; observe and screenshot again",
            }),
      });
    }
    const initialNode = resolveSnapshotRef(ctx, ref, target.tabId);
    if (isRpcError(initialNode)) return initialNode;
    if (signal?.aborted) return cancelled("screenshot");
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
    if (signal?.aborted) return cancelled("screenshot");
    const node = resolveSnapshotRef(ctx, ref, target.tabId);
    if (isRpcError(node)) return node;
    if (
      node.backendNodeId !== initialNode.backendNodeId ||
      node.frameId !== initialNode.frameId ||
      node.handle.loaderId !== initialNode.handle.loaderId
    ) {
      return rpcError(
        "not_found",
        "ref_not_found",
        `Ref @${node.refKey} changed during attachment; observe again before requesting a screenshot`,
      );
    }
    const cdp = deps.cdp;
    // passive_read must not mutate scroll position on unborrowed user tabs.
    const allowScrollIntoView =
      isAgentControlledTab(ctx, target.tabId) && target.windowId === ctx.agentWindowId;
    const hiddenSurface = await isHiddenCompositorSurface(target.active, target.windowId);
    const captured = await withAuraCompositorKeepalive(
      cdp,
      target.tabId,
      hiddenSurface,
      signal,
      () =>
        withExtensionOverlayHidden(
          target.tabId,
          () =>
            captureElementScreenshot(cdp, target.tabId, node.handle, signal, allowScrollIntoView),
          deps.sendToTab,
        ),
    );
    if (isRpcError(captured)) return captured;
    if (signal?.aborted) return cancelled("screenshot");
    return withShotDialogs({
      image_base64: captured.image_base64,
      width: captured.width,
      height: captured.height,
      format: "png",
      tab_id: target.tabId,
    });
  }

  // Pin controlled captures to their page, including when initially active:
  // the user can select another tab while overlay suppression is pending.
  if (isAgentControlledTab(ctx, target.tabId) && target.windowId === ctx.agentWindowId) {
    const cdp = deps.cdp;
    if (!cdp) {
      return rpcError(
        "cdp_failed",
        "screenshot_capture_failed",
        "Controlled viewport capture requires CDP",
      );
    }
    cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    let hiddenSurface = await isHiddenCompositorSurface(target.active, target.windowId);
    const captured = await captureControlledViewport(
      cdp,
      target.tabId,
      async () => {
        if (manager.get(ctx.sessionId) !== ctx || !isAgentControlledTab(ctx, target.tabId))
          return false;
        const tab = await deps.tabsApi.get(target.tabId);
        if (await isHiddenCompositorSurface(tab.active, tab.windowId)) hiddenSurface = true;
        return (
          manager.get(ctx.sessionId) === ctx &&
          isAgentControlledTab(ctx, target.tabId) &&
          tab.id === target.tabId &&
          tab.windowId === ctx.agentWindowId
        );
      },
      signal,
      deps.sendToTab,
      () => hiddenSurface,
    );
    if (isRpcError(captured)) return captured;
    return withShotDialogs({ ...captured, format: "png", tab_id: target.tabId });
  }

  if (!target.active) {
    return rpcError(
      "invalid_params",
      "tab_not_active",
      `tab ${target.tabId} is not active; screenshot can only capture the visible tab`,
    );
  }

  const captured = await withExtensionOverlayHidden(
    target.tabId,
    () => captureFullTabPng(deps, ctx, target, signal),
    deps.sendToTab,
  );
  if (isRpcError(captured)) return captured;
  if (signal?.aborted) return cancelled("screenshot");
  const image_base64 = captured;
  const dims = parsePngDimensions(image_base64) ?? { width: 0, height: 0 };
  return withShotDialogs({
    image_base64,
    width: dims.width,
    height: dims.height,
    format: "png",
    tab_id: target.tabId,
  });
}

// ---------------------------------------------------------------------------
// snapshot — `tool.snapshot`
// ---------------------------------------------------------------------------

/**
 * Minimal CDP surface the snapshot algorithm depends on. Backed by
 * `ChromiumCdp` in production; tests inject a fake. Re-exported from
 * `./shared` so M6 callers see the same type.
 */
export type CdpRunner = SharedCdpRunner;

/** Subset of CDP `AXNode` we care about — see `Accessibility.AXNode`. */
export type CdpAxNode = SemanticAxNode;

function normalizeTag(tag: string | undefined): string {
  return tag?.toLowerCase() ?? "";
}

function cleanAttr(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : undefined;
}

const ACTIVE_SCOPE_MAX_BLOCKS = 8;
const ACTIVE_SCOPE_MAX_LINES = 40;
const ACTIVE_SCOPE_MAX_LINE_LENGTH = 160;
const ACTIVE_SCOPE_MAX_TOTAL_CHARS = 8_000;
const ACTIVE_SCOPE_SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "textarea",
  "select",
]);
const SCOPE_INLINE_DISPLAY_NONE_RE = /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/i;
const SCOPE_INLINE_VISIBILITY_HIDDEN_RE =
  /(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)(?:\s*!important)?\s*(?:;|$)/i;
const SCOPE_INLINE_VISIBILITY_VISIBLE_RE =
  /(?:^|;)\s*visibility\s*:\s*visible(?:\s*!important)?\s*(?:;|$)/i;
const SCOPE_INLINE_OPACITY_RE = /(?:^|;)\s*opacity\s*:\s*([+-]?\d*\.?\d+)/i;

interface ScopeCapturedNode extends CapturedNode {
  layout?: { styles?: Readonly<Record<string, string>> };
}

function sceneFrameBackendKey(frameId: string, backendNodeId: number): string {
  return `${frameId}\u0000${backendNodeId}`;
}

function sceneFrameDomIdKey(frameId: string, treeScope: string, domId: string): string {
  return `${frameId}\u0000${treeScope}\u0000${domId}`;
}

interface VomNodeDomSignals {
  capturedByFrameBackendId: Map<string, CapturedNode>;
  childrenByFrameParentId: Map<string, CapturedNode[]>;
  treeScopeByFrameBackendId: Map<string, string>;
  panelByScopeDomId: Map<string, CapturedNode>;
  panelByFrameDomId: Map<string, CapturedNode>;
}

function capturedSignalsForDocuments(
  documents: VomFrameDocument[],
  fallbackRootNodes: CapturedNode[],
  rootFrameId: string,
): VomNodeDomSignals {
  const capturedByFrameBackendId = new Map<string, CapturedNode>();
  const childrenByFrameParentId = new Map<string, CapturedNode[]>();
  const indexedNodes: Array<{ frameId: string; node: CapturedNode }> = [];

  const indexFrameNodes = (defaultFrameId: string, nodes: CapturedNode[]) => {
    for (const node of nodes) {
      const frameId = node.frameId ?? defaultFrameId;
      capturedByFrameBackendId.set(sceneFrameBackendKey(frameId, node.backendNodeId), node);
      if (node.parentBackendNodeId !== null) {
        const parentKey = sceneFrameBackendKey(frameId, node.parentBackendNodeId);
        const siblings = childrenByFrameParentId.get(parentKey);
        if (siblings) siblings.push(node);
        else childrenByFrameParentId.set(parentKey, [node]);
      }
      indexedNodes.push({ frameId, node });
    }
  };

  let sawRoot = false;
  for (const document of documents) {
    if (document.frameId === rootFrameId) sawRoot = true;
    indexFrameNodes(document.frameId, document.domNodes);
  }
  if (!sawRoot && fallbackRootNodes.length > 0) {
    indexFrameNodes(rootFrameId, fallbackRootNodes);
  }

  // Scope `id` lookup per DOM tree root (document vs each ShadowRoot) so repeated
  // Web Components reusing the same `id` in separate shadow trees do not collide.
  // In real Chrome DOMSnapshot, shadow children point directly at their host via
  // `parentBackendNodeId` and carry `shadowRootType` (`"open"`/`"closed"`/`"user-agent"`),
  // whereas light-DOM slotted nodes have `shadowRootType === undefined`.
  const treeScopeByFrameBackendId = new Map<string, string>();
  const resolveTreeScope = (frameId: string, node: CapturedNode): string => {
    const startKey = sceneFrameBackendKey(frameId, node.backendNodeId);
    const cached = treeScopeByFrameBackendId.get(startKey);
    if (cached !== undefined) return cached;
    const inShadow = Boolean(node.shadowRootType);
    const sameLayerPath: string[] = [];
    const visiting = new Set<string>();
    let current: CapturedNode | undefined = node;
    let scope = "doc";
    while (current) {
      const key = sceneFrameBackendKey(frameId, current.backendNodeId);
      const currentInShadow = Boolean(current.shadowRootType);
      if (currentInShadow === inShadow) {
        const hit = treeScopeByFrameBackendId.get(key);
        if (hit !== undefined) {
          scope = hit;
          break;
        }
        sameLayerPath.push(key);
      }
      if (visiting.has(key)) {
        scope = "doc";
        break;
      }
      visiting.add(key);
      if (normalizeTag(current.tag) === "#document-fragment") {
        scope = `shadow:${current.backendNodeId}`;
        break;
      }
      if (current.parentBackendNodeId === null) {
        scope = "doc";
        break;
      }
      const parent = capturedByFrameBackendId.get(
        sceneFrameBackendKey(frameId, current.parentBackendNodeId),
      );
      if (!parent) {
        scope = `root:${current.parentBackendNodeId}`;
        break;
      }
      if (inShadow && currentInShadow && !parent.shadowRootType) {
        scope = `shadow-host:${parent.backendNodeId}`;
        break;
      }
      current = parent;
    }
    for (const key of sameLayerPath) treeScopeByFrameBackendId.set(key, scope);
    return scope;
  };

  const panelByScopeDomId = new Map<string, CapturedNode>();
  const panelByFrameDomId = new Map<string, CapturedNode>();
  for (const { frameId, node } of indexedNodes) {
    const scope = resolveTreeScope(frameId, node);
    const domId = node.attrs.id;
    if (!domId) continue;
    const scopedKey = sceneFrameDomIdKey(frameId, scope, domId);
    if (!panelByScopeDomId.has(scopedKey)) {
      panelByScopeDomId.set(scopedKey, node);
    }
    const frameKey = sceneFrameDomIdKey(frameId, "", domId);
    if (!panelByFrameDomId.has(frameKey)) {
      panelByFrameDomId.set(frameKey, node);
    }
  }

  return {
    capturedByFrameBackendId,
    childrenByFrameParentId,
    treeScopeByFrameBackendId,
    panelByScopeDomId,
    panelByFrameDomId,
  };
}

function normalizeProbeKey(value: string | undefined): string {
  return cleanAttr(value)?.toLowerCase() ?? "";
}

function controlledIds(attrs: Record<string, string>): string[] {
  return (attrs["aria-controls"] ?? "").split(/\s+/).filter(Boolean);
}

function isActiveScopeTrigger(node: VomNode): boolean {
  const attrs = node.attrs ?? {};
  if (controlledIds(attrs).length === 0) return false;
  const role = normalizeTag(attrs.role) || normalizedVomRole(node);
  return (
    (role === "tab" && (attrs["aria-selected"] ?? "").toLowerCase() === "true") ||
    (attrs["aria-expanded"] ?? "").toLowerCase() === "true"
  );
}

function normalizedVomRole(node: VomNode): string {
  return node.role?.toLowerCase() ?? "";
}

function scopeNodeHidesSubtree(node: ScopeCapturedNode): boolean {
  const styles = node.layout?.styles;
  if (styles) {
    if (styles.display?.toLowerCase() === "none") return true;
    if (styles.opacity !== undefined && styles.opacity !== "1") {
      const op = Number.parseFloat(styles.opacity);
      if (Number.isFinite(op) && op < 0.05) return true;
    }
    return false;
  }
  if (node.rendered === undefined) {
    if (Object.prototype.hasOwnProperty.call(node.attrs, "hidden")) return true;
    const inlineStyle = node.attrs.style;
    if (inlineStyle) {
      if (SCOPE_INLINE_DISPLAY_NONE_RE.test(inlineStyle)) return true;
      const opMatch = SCOPE_INLINE_OPACITY_RE.exec(inlineStyle);
      if (opMatch) {
        const op = Number.parseFloat(opMatch[1]);
        if (Number.isFinite(op) && op < 0.05) return true;
      }
    }
  }
  return false;
}

function scopeNodeVisibility(
  node: ScopeCapturedNode,
  inheritedVisibilityHidden: boolean,
): { hideOwn: boolean; nextInheritedHidden: boolean } {
  const styles = node.layout?.styles;
  if (styles?.visibility) {
    const vis = styles.visibility.toLowerCase();
    const hidden = vis === "hidden" || vis === "collapse";
    return { hideOwn: hidden || node.rendered === false, nextInheritedHidden: hidden };
  }
  if (node.rendered === false) {
    return { hideOwn: true, nextInheritedHidden: inheritedVisibilityHidden };
  }
  const inlineStyle = node.attrs.style;
  if (node.rendered === undefined && inlineStyle) {
    if (SCOPE_INLINE_VISIBILITY_VISIBLE_RE.test(inlineStyle)) {
      return { hideOwn: false, nextInheritedHidden: false };
    }
    if (SCOPE_INLINE_VISIBILITY_HIDDEN_RE.test(inlineStyle)) {
      return { hideOwn: true, nextInheritedHidden: true };
    }
  }
  return { hideOwn: inheritedVisibilityHidden, nextInheritedHidden: inheritedVisibilityHidden };
}

function collectScopeLines(
  root: CapturedNode,
  triggerLabel: string,
  childrenByFrameParentId: Map<string, CapturedNode[]>,
  frameId: string,
): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  const visited = new Set<number>();
  const triggerKey = normalizeProbeKey(triggerLabel);
  const stack: Array<{ node: ScopeCapturedNode; visibilityHidden: boolean }> = [
    { node: root, visibilityHidden: false },
  ];
  while (stack.length > 0 && lines.length < ACTIVE_SCOPE_MAX_LINES) {
    const entry = stack.shift()!;
    const node = entry.node;
    if (visited.has(node.backendNodeId)) continue;
    visited.add(node.backendNodeId);
    const tag = normalizeTag(node.tag);
    if (ACTIVE_SCOPE_SKIP_TAGS.has(tag)) continue;
    if (
      (node.attrs.type ?? "").toLowerCase() === "password" ||
      Object.prototype.hasOwnProperty.call(node.attrs, "data-bsk-record-password")
    ) {
      continue;
    }
    if (scopeNodeHidesSubtree(node)) continue;

    const { hideOwn, nextInheritedHidden } = scopeNodeVisibility(node, entry.visibilityHidden);
    if (!hideOwn) {
      const text = cleanAttr(node.textContent);
      const key = normalizeProbeKey(text);
      if (text && key !== triggerKey && !seen.has(key)) {
        seen.add(key);
        lines.push(
          text.length > ACTIVE_SCOPE_MAX_LINE_LENGTH
            ? text.slice(0, ACTIVE_SCOPE_MAX_LINE_LENGTH)
            : text,
        );
      }
    }
    for (const child of childrenByFrameParentId.get(
      sceneFrameBackendKey(frameId, node.backendNodeId),
    ) ?? []) {
      stack.push({ node: child, visibilityHidden: nextInheritedHidden });
    }
  }
  return lines;
}

function buildActiveScopeBlocks(
  nodes: VomNode[],
  signals: VomNodeDomSignals,
  rootFrameId: string,
): ActiveScopeBlock[] {
  const blocks: ActiveScopeBlock[] = [];
  let totalChars = 0;
  for (const node of nodes) {
    if (blocks.length >= ACTIVE_SCOPE_MAX_BLOCKS) break;
    if (!isActiveScopeTrigger(node)) continue;
    const label =
      cleanAttr(node.name) ?? cleanAttr(node.text) ?? cleanAttr(node.attrs?.["aria-label"]);
    if (!label) continue;

    const frameId = node.frameId ?? rootFrameId;
    const triggerScope =
      node.backendNodeId === undefined
        ? undefined
        : signals.treeScopeByFrameBackendId.get(sceneFrameBackendKey(frameId, node.backendNodeId));
    const lines: string[] = [];
    for (const controlId of controlledIds(node.attrs ?? {})) {
      const panel =
        triggerScope !== undefined
          ? signals.panelByScopeDomId.get(sceneFrameDomIdKey(frameId, triggerScope, controlId))
          : signals.panelByFrameDomId.get(sceneFrameDomIdKey(frameId, "", controlId));
      if (!panel) continue;
      lines.push(...collectScopeLines(panel, label, signals.childrenByFrameParentId, frameId));
      if (lines.length >= ACTIVE_SCOPE_MAX_LINES) break;
    }

    const uniqueLines: string[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
      const key = normalizeProbeKey(line);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      uniqueLines.push(line);
      totalChars += line.length;
      if (
        uniqueLines.length >= ACTIVE_SCOPE_MAX_LINES ||
        totalChars >= ACTIVE_SCOPE_MAX_TOTAL_CHARS
      ) {
        break;
      }
    }
    if (uniqueLines.length === 0) continue;
    blocks.push({ triggerId: node.id, label, lines: uniqueLines });
    if (totalChars >= ACTIVE_SCOPE_MAX_TOTAL_CHARS) break;
  }
  return blocks;
}

function buildConditionalSurfaces(
  nodes: VomNode[],
  signals: VomNodeDomSignals,
  rootFrameId: string,
  probes: CapturedSurfaceProbe[],
): CondSurface[] {
  if (probes.length === 0) return [];

  const surfaces: CondSurface[] = [];
  const recoveredNodes = applyVomInteractionRecovery(nodes);
  const renderedByFrameBackendId = new Map<string, VomNode>();
  for (const node of recoveredNodes) {
    if (node.backendNodeId === undefined) continue;
    renderedByFrameBackendId.set(
      sceneFrameBackendKey(node.frameId ?? rootFrameId, node.backendNodeId),
      node,
    );
  }
  const usedTriggers = new Set<string>();
  const usedTargets = new Set<number>();
  for (const probe of probes) {
    const probeFrameId = probe.triggerFrameId ?? rootFrameId;
    const triggerKey = sceneFrameBackendKey(probeFrameId, probe.triggerBackendNodeId);
    if (probe.subItems.length === 0 || usedTriggers.has(triggerKey)) continue;
    const match = findSurfaceTriggerNode(
      probeFrameId,
      probe.triggerBackendNodeId,
      recoveredNodes,
      renderedByFrameBackendId,
      signals,
      rootFrameId,
      probe.triggerPoint,
    );
    if (!match) continue;
    if (usedTargets.has(match.id)) continue;
    usedTriggers.add(triggerKey);
    usedTargets.add(match.id);
    surfaces.push({
      triggerId: match.id,
      triggerAction: probe.triggerAction,
      subItems: probe.subItems,
    });
  }
  return surfaces;
}

function findSurfaceTriggerNode(
  probeFrameId: string,
  triggerBackendNodeId: number,
  nodes: VomNode[],
  renderedByFrameBackendId: Map<string, VomNode>,
  signals: VomNodeDomSignals,
  rootFrameId: string,
  triggerPoint?: { x: number; y: number },
): VomNode | undefined {
  const exact = renderedByFrameBackendId.get(
    sceneFrameBackendKey(probeFrameId, triggerBackendNodeId),
  );
  if (exact && isSurfaceAttachableNode(exact)) return exact;

  const isCapturedDescendant = (backendNodeId: number): boolean => {
    let current = signals.capturedByFrameBackendId.get(
      sceneFrameBackendKey(probeFrameId, backendNodeId),
    );
    const seen = new Set<number>();
    while (current?.parentBackendNodeId !== null && current?.parentBackendNodeId !== undefined) {
      if (current.parentBackendNodeId === triggerBackendNodeId) return true;
      if (seen.has(current.parentBackendNodeId)) break;
      seen.add(current.parentBackendNodeId);
      current = signals.capturedByFrameBackendId.get(
        sceneFrameBackendKey(probeFrameId, current.parentBackendNodeId),
      );
    }
    return false;
  };
  const domDescendant = nodes.find(
    (node) =>
      (node.frameId ?? rootFrameId) === probeFrameId &&
      isSurfaceAttachableNode(node) &&
      node.backendNodeId !== undefined &&
      isCapturedDescendant(node.backendNodeId),
  );
  if (domDescendant) return domDescendant;

  const queue = [
    ...(signals.childrenByFrameParentId.get(
      sceneFrameBackendKey(probeFrameId, triggerBackendNodeId),
    ) ?? []),
  ];
  const visitedChildren = new Set<number>();
  while (queue.length > 0) {
    const child = queue.shift() as CapturedNode;
    if (visitedChildren.has(child.backendNodeId)) continue;
    visitedChildren.add(child.backendNodeId);
    const rendered = renderedByFrameBackendId.get(
      sceneFrameBackendKey(probeFrameId, child.backendNodeId),
    );
    if (rendered && isSurfaceAttachableNode(rendered)) return rendered;
    queue.push(
      ...(signals.childrenByFrameParentId.get(
        sceneFrameBackendKey(probeFrameId, child.backendNodeId),
      ) ?? []),
    );
  }

  let current = signals.capturedByFrameBackendId.get(
    sceneFrameBackendKey(probeFrameId, triggerBackendNodeId),
  );
  const visitedAncestors = new Set<number>();
  while (current?.parentBackendNodeId !== null && current?.parentBackendNodeId !== undefined) {
    if (visitedAncestors.has(current.parentBackendNodeId)) break;
    visitedAncestors.add(current.parentBackendNodeId);
    const parent = renderedByFrameBackendId.get(
      sceneFrameBackendKey(probeFrameId, current.parentBackendNodeId),
    );
    if (parent && isSurfaceAttachableNode(parent)) return parent;
    current = signals.capturedByFrameBackendId.get(
      sceneFrameBackendKey(probeFrameId, current.parentBackendNodeId),
    );
  }

  if (triggerPoint) {
    return findSurfaceNodeByPoint(probeFrameId, triggerPoint, nodes, signals, rootFrameId);
  }

  return undefined;
}

function isSurfaceAttachableNode(node: VomNode): boolean {
  return isVomReferenceNode(node);
}

function findSurfaceNodeByPoint(
  probeFrameId: string,
  point: { x: number; y: number },
  nodes: VomNode[],
  signals: VomNodeDomSignals,
  rootFrameId: string,
): VomNode | undefined {
  let best: { node: VomNode; score: number } | undefined;
  for (const node of nodes) {
    if ((node.frameId ?? rootFrameId) !== probeFrameId) continue;
    if (!isSurfaceAttachableNode(node)) continue;
    const rect =
      node.rect ??
      (node.backendNodeId === undefined
        ? undefined
        : signals.capturedByFrameBackendId.get(
            sceneFrameBackendKey(probeFrameId, node.backendNodeId),
          )?.rect);
    if (!rect) continue;
    const contains =
      point.x >= rect.x &&
      point.x <= rect.x + rect.w &&
      point.y >= rect.y &&
      point.y <= rect.y + rect.h;
    const centerX = rect.x + rect.w / 2;
    const centerY = rect.y + rect.h / 2;
    const distance = Math.hypot(point.x - centerX, point.y - centerY);
    if (!contains && distance > 40) continue;
    const score = contains ? distance : distance + 1_000;
    if (!best || score < best.score) {
      best = { node, score };
    }
  }
  return best?.node;
}

export interface BuildVomSceneOptions {
  pageUrl?: string;
  supplementalNames?: ReadonlyMap<string, string>;
  surfaceProbes?: CapturedSurfaceProbe[];
}

export type VomFrameDocument = CapturedFrameDocument<CdpAxNode>;

export function buildFrameVomScene(
  documents: VomFrameDocument[],
  captured: CapturedSceneInput,
  options: BuildVomSceneOptions = {},
): VomScene {
  const scene = buildSemanticVomScene({
    documents,
    viewport: captured.viewport,
    rootFrameId: captured.rootFrameId,
    excludedBackendNodeIds: captured.excludedBackendNodeIds,
    supplementalNames: options.supplementalNames,
  });
  return attachCapturedSceneAnnotations(scene, documents, captured, options.surfaceProbes ?? []);
}

function attachCapturedSceneAnnotations(
  scene: VomScene,
  documents: VomFrameDocument[],
  captured: CapturedSceneInput,
  surfaceProbes: CapturedSurfaceProbe[],
): VomScene {
  if (surfaceProbes.length === 0 && !scene.nodes.some(isActiveScopeTrigger)) {
    return { ...scene };
  }
  const rootFrameId = scene.rootFrameId ?? captured.rootFrameId ?? documents[0]?.frameId ?? "root";
  const signals = capturedSignalsForDocuments(documents, captured.nodes, rootFrameId);
  const activeScopeBlocks = buildActiveScopeBlocks(scene.nodes, signals, rootFrameId);
  const surfaces = buildConditionalSurfaces(scene.nodes, signals, rootFrameId, surfaceProbes);
  return {
    ...scene,
    ...(surfaces.length > 0 ? { surfaces } : {}),
    ...(activeScopeBlocks.length > 0 ? { activeScopeBlocks } : {}),
  };
}

export interface SnapshotDeps {
  onScene?: (scene: VomScene) => void;
  /** A first policy negotiation publishes refs only after its sync succeeds. */
  refStore?: RefStore;
  accessibilityLease?: AccessibilityLease;
  includeVisualFacts?: boolean;
  cdp: CdpRunner;
  tabsApi: {
    get(tabId: number): Promise<chrome.tabs.Tab>;
    query(q: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
  };
  conditionalSurfaceProbe?: boolean;
  hoverProbeBypassOverlay?: (tabId: number, enabled: boolean) => Promise<void>;
  childReadTimeoutMs?: number;
  hiddenGapUrls?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// get_html — `tool.get_html`
// ---------------------------------------------------------------------------

/**
 * Default byte budget when callers don't pass `max_bytes`. Mirrors the
 * `524288` value documented in the bsk-protocol Rust struct so the
 * extension never differs from the spec without the caller asking.
 */
export const DEFAULT_GET_HTML_MAX_BYTES = 524_288;

/**
 * Compute the UTF-8 byte length of an HTML payload (TextEncoder is
 * available in MV3 service workers and happy-dom).
 */
function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Truncate `html` to at most `maxBytes` bytes without splitting a
 * multibyte UTF-8 sequence. Returns the truncated string + a flag.
 */
function truncateBytes(html: string, maxBytes: number): { out: string; truncated: boolean } {
  const enc = new TextEncoder();
  const bytes = enc.encode(html);
  if (bytes.length <= maxBytes) return { out: html, truncated: false };
  // Walk back to a UTF-8 boundary (bytes whose high bits aren't `10`).
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  const out = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, end));
  return { out, truncated: true };
}

export async function handleGetHtml(
  manager: SessionManager,
  params: GetHtmlParams,
  deps: SnapshotDeps,
  signal?: AbortSignal,
): Promise<GetHtmlResult | RpcError> {
  if (signal?.aborted) return cancelled("get_html");
  const ctxOrErr = lookupSession(manager, params, "get_html");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const target = await resolveCdpAccessibleTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
    "get_html",
  );
  if (isRpcError(target)) return target;
  if (signal?.aborted) return cancelled("get_html");
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  const maxBytes =
    params.max_bytes && params.max_bytes > 0 ? params.max_bytes : DEFAULT_GET_HTML_MAX_BYTES;

  try {
    throwIfAborted(signal, "get_html");
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
    throwIfAborted(signal, "get_html");
    let html: string;
    if (params.ref) {
      const resolved = resolveSnapshotRef(ctx, params.ref, target.tabId);
      if (isRpcError(resolved)) return resolved;
      const resp = await sendToFrameHandle<{ outerHTML?: string }>(
        deps.cdp,
        resolved.handle,
        "DOM.getOuterHTML",
        { backendNodeId: resolved.backendNodeId },
      );
      throwIfAborted(signal, "get_html");
      html = resp.outerHTML ?? "";
    } else {
      const doc = await deps.cdp.send<{ root?: { nodeId?: number } }>(
        target.tabId,
        "DOM.getDocument",
        { depth: 0 },
      );
      throwIfAborted(signal, "get_html");
      const nodeId = doc.root?.nodeId;
      if (typeof nodeId !== "number") {
        return {
          code: "cdp_failed",
          message: "DOM.getDocument returned no root nodeId",
        };
      }
      const resp = await deps.cdp.send<{ outerHTML?: string }>(target.tabId, "DOM.getOuterHTML", {
        nodeId,
      });
      throwIfAborted(signal, "get_html");
      html = resp.outerHTML ?? "";
    }
    const originalBytes = utf8ByteLength(html);
    const { out, truncated } = truncateBytes(html, maxBytes);
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      html: out,
      truncated,
      byte_size: originalBytes,
      tab_id: target.tabId,
    });
  } catch (err) {
    if (isAbortError(err)) return cancelled("get_html");
    if (isStaleFrameHandleError(err)) return rpcError("not_found", "ref_not_found", err.message);
    return {
      code: "cdp_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface HoverProbeOutcome {
  /** Whether any active hover was dispatched during this observation. */
  performed: boolean;
  /**
   * Whether hovering surfaced content absent from the static snapshot. Cached
   * tooltip names count, so this may over-report on repeat observations — it
   * errs towards telling the caller the snapshot is less fresh than it looks.
   */
  revealedContent: boolean;
  surfaceProbes: CapturedSurfaceProbe[];
  tooltipNames: Map<string, string>;
}

const NO_HOVER_PROBES: HoverProbeOutcome = {
  performed: false,
  revealedContent: false,
  surfaceProbes: [],
  tooltipNames: new Map(),
};

/**
 * Runs both active-hover chains back to back.
 *
 * Ordering matters: this happens after DOM *and* accessibility capture so a
 * hover that opens a menu cannot leave one half of the observation describing
 * the page before the change and the other half after it. Sharing one overlay
 * bypass span also means the agent overlay toggles once per observation
 * instead of once per chain.
 */
async function runHoverProbes(
  cdp: CdpRunner,
  tabId: number,
  captured: CapturedSceneInput,
  documents: VomFrameDocument[],
  staticSemantics: ReturnType<typeof resolveSemanticGraph>,
  options: CaptureVomObservationOptions,
): Promise<HoverProbeOutcome> {
  if (
    !options.conditionalSurfaceProbe ||
    captured.viewport.width <= 0 ||
    captured.viewport.height <= 0
  )
    return NO_HOVER_PROBES;

  return withOverlayBypass(options.hoverProbeBypassOverlay, tabId, async () => {
    const surfaceProbes = await probeHoverSurfaces(cdp, tabId, captured.nodes, {
      signal: options.signal,
    });
    throwIfAborted(options.signal, "observation");
    const tooltipNames = await probeTooltipNames(cdp, tabId, documents, staticSemantics, {
      signal: options.signal,
    });
    return {
      performed: true,
      revealedContent: surfaceProbes.length > 0 || tooltipNames.size > 0,
      surfaceProbes,
      tooltipNames,
    };
  });
}

export interface CaptureVomObservationOptions extends VomOptions {
  refStore?: RefStore;
  accessibilityLease?: AccessibilityLease;
  onScene?: (scene: VomScene) => void;
  includeVisualFacts?: boolean;
  deferPagePublish?: boolean;
  skipRender?: boolean;
  conditionalSurfaceProbe?: boolean;
  hoverProbeBypassOverlay?: (tabId: number, enabled: boolean) => Promise<void>;
  redactUnverifiedAxValues?: boolean;
  signal?: AbortSignal;
  childReadTimeoutMs?: number;
  hiddenGapUrls?: ReadonlySet<string>;
}

export async function captureVomObservation(
  cdp: CdpRunner,
  tabId: number,
  url: string | undefined,
  options: CaptureVomObservationOptions = {},
): Promise<CaptureVomObservationResult & { visualOutput?: ObservationOutput }> {
  throwIfAborted(options.signal, "observation");
  await cdp.ensureAttachedToUrl?.(tabId, url, options.signal);
  throwIfAborted(options.signal, "observation");
  return withObservationFacts(
    cdp,
    tabId,
    (facts: ObservationFacts<CdpAxNode>) => buildVomObservation(cdp, tabId, facts, options),
    options.signal,
    url,
    {
      includeVisualFacts: options.includeVisualFacts,
      accessibilityLease: options.accessibilityLease,
      ...(options.childReadTimeoutMs !== undefined
        ? { childReadTimeoutMs: options.childReadTimeoutMs }
        : {}),
      ...(options.hiddenGapUrls !== undefined ? { hiddenGapUrls: options.hiddenGapUrls } : {}),
    },
  );
}

async function buildVomObservation(
  cdp: CdpRunner,
  tabId: number,
  facts: ObservationFacts<CdpAxNode>,
  options: CaptureVomObservationOptions,
): Promise<CaptureVomObservationResult & { visualOutput?: ObservationOutput }> {
  const { captured, documents: normalizedDocuments } = semanticCapture(facts);
  const store = options.refStore?.stableRefsEnabled ? options.refStore : undefined;
  const loaderByFrameId = new Map(
    facts.documents.map((doc) => [doc.frame.frameId, doc.identity?.loaderId ?? doc.frame.loaderId]),
  );
  const rootFrameId = captured.rootFrameId;
  const renderOptions: VomOptions = {
    ...options,
    allocateRef: store
      ? (node) => {
          if (node.visualKey !== undefined) return store.allocateVisualRef();
          const frameId = node.frameId ?? rootFrameId;
          return store.allocateRef({
            backendNodeId: node.backendNodeId ?? node.id,
            tabId,
            frameId,
            loaderId: frameId ? loaderByFrameId.get(frameId) : undefined,
          });
        }
      : options.allocateRef,
  };
  throwIfAborted(options.signal, "observation");
  const semanticGraph = buildSemanticGraph({
    documents: normalizedDocuments,
    viewport: captured.viewport,
    rootFrameId: captured.rootFrameId,
    excludedBackendNodeIds: captured.excludedBackendNodeIds,
  });
  const hoverProbes =
    options.conditionalSurfaceProbe && captured.viewport.width > 0 && captured.viewport.height > 0
      ? await runHoverProbes(
          cdp,
          tabId,
          captured,
          normalizedDocuments,
          resolveSemanticGraph(semanticGraph, { identifierFallback: false }),
          options,
        )
      : NO_HOVER_PROBES;
  throwIfAborted(options.signal, "observation");
  const structured = normalizeSemanticStructure(
    resolveSemanticGraph(semanticGraph, {
      supplementalNames: hoverProbes.tooltipNames,
      ...(options.redactUnverifiedAxValues ? { redactUnverifiedAxValues: true } : {}),
    }),
  );
  const scene = projectSemanticGraph(structured);
  const decoratedScene = attachCapturedSceneAnnotations(
    scene,
    normalizedDocuments,
    captured,
    hoverProbes.surfaceProbes,
  );
  // Our own blocking overlay would answer every hit test, so it is bypassed
  // for the probes; without a bypass a covered probe keeps the candidate.
  if (!options.skipRender)
    await markHitThroughLayers(
      decoratedScene,
      (node, point) => {
        const frameId = node.frameId ?? rootFrameId ?? "";
        return pointReachesTarget(
          cdp,
          {
            handle: {
              tabId,
              frameId,
              loaderId: loaderByFrameId.get(frameId) ?? "",
              backendNodeId: node.backendNodeId!,
            },
          },
          point,
        );
      },
      (body) => withOverlayBypass(options.hoverProbeBypassOverlay, tabId, body),
    );
  throwIfAborted(options.signal, "observation");
  options.onScene?.(decoratedScene);
  // Reserve space using the renderer's token estimate. Like VOM
  // headers, this integrity notice remains visible even under a tiny token budget.
  const notices: string[] = [];
  if (facts.issues.some((issue) => issue.stage === "geometry"))
    notices.push(
      "@warning geometry incomplete: some page or frame content has no top-level coordinates.",
    );
  const incompleteStages = ["dom", "ax", "forms", "ownership"].filter((stage) =>
    facts.issues.some((issue) => issue.stage === stage),
  );
  if (incompleteStages.length)
    notices.push(
      `@warning observation incomplete: some ${incompleteStages.join(", ")} data is unavailable or omitted.`,
    );
  if (
    facts.issues.some(
      (issue) => issue.stage === "identity" && issue.reason !== "identity-unverified",
    )
  )
    notices.push(
      "@warning observation incomplete: some documents were omitted because their identity changed or could not be revalidated.",
    );
  if (facts.issues.some((issue) => issue.reason === "identity-unverified"))
    notices.push(
      "@warning document identity unverified: some retained documents could not be checked for changes during capture.",
    );
  const identities = new Map(
    facts.documents.flatMap((doc) =>
      doc.identity ? [[doc.frame.frameId, doc.identity] as const] : [],
    ),
  );
  const rootKey = captured.rootFrameId ?? normalizedDocuments[0]?.frameId ?? "root";
  if (options.skipRender) {
    throwIfAborted(options.signal, "observation");
    return projectRecordSafeObservation({
      rootFrameId: rootKey,
      frameDocuments: normalizedDocuments,
      identities,
      rendered: { text: "", refs: [], truncated: false },
      surfaceProbes: hoverProbes.surfaceProbes,
      hoverProbe: {
        performed: hoverProbes.performed,
        revealedContent: hoverProbes.revealedContent,
      },
    });
  }
  const discovery = options.includeVisualFacts
    ? await deduplicateVisualCandidates(
        await discoverVisualCandidates(facts, options.signal),
        options.signal,
      )
    : {
        candidates: [],
        complete: true,
        issues: [],
        captureIssues: facts.issues,
      };
  const visualOutput = prepareVisualObservation(
    decoratedScene,
    structured,
    discovery,
    identities,
    rootKey,
    notices,
    renderOptions,
  );
  if (options.deferPagePublish) {
    return {
      ...projectRecordSafeObservation({
        rootFrameId: rootKey,
        frameDocuments: normalizedDocuments,
        identities,
        rendered: { text: "", refs: [], truncated: false },
        surfaceProbes: hoverProbes.surfaceProbes,
        hoverProbe: {
          performed: hoverProbes.performed,
          revealedContent: hoverProbes.revealedContent,
        },
      }),
      visualOutput,
    };
  }
  const rendered = renderObservationOutput(visualOutput, { maxTokens: options.maxTokens });
  throwIfAborted(options.signal, "observation");
  return projectRecordSafeObservation({
    rootFrameId: rootKey,
    frameDocuments: normalizedDocuments,
    identities,
    rendered,
    surfaceProbes: hoverProbes.surfaceProbes,
    hoverProbe: {
      performed: hoverProbes.performed,
      revealedContent: hoverProbes.revealedContent,
    },
  });
}

// ---------------------------------------------------------------------------
// Anti-debugging reload-loop detection (issues #454 / #465). Sites that
// detect the debugger attach reload themselves, so every repeated read
// fails with the same identity error while the page keeps churning.
// After consecutive identity failures on the same tab inside a short
// window we name the condition with a stable reason instead of letting
// the agent retry (and never point it at a reload).
// ---------------------------------------------------------------------------

interface ObserveIdentityStreak {
  url: string;
  count: number;
  firstAt: number;
  lastAt: number;
}

const observeIdentityStreaks = new Map<string, ObserveIdentityStreak>();

/** Identity failures spread wider than this never count as a reload loop. */
export const OBSERVE_IDENTITY_LOOP_WINDOW_MS = 120_000;

/** Consecutive identity failures before the failure is named anti-debugging. */
export const OBSERVE_IDENTITY_LOOP_FAILURES = 3;

/** Identity-failure bookkeeping key for one session's tab. */
function observeIdentityKey(sessionId: string, tabId: number): string {
  return `${sessionId}:${tabId}`;
}

export function clearObserveIdentityStreaksForSession(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const key of observeIdentityStreaks.keys()) {
    if (key.startsWith(prefix)) observeIdentityStreaks.delete(key);
  }
}

export function clearObserveIdentityStreaksForTab(tabId: number): void {
  const suffix = `:${tabId}`;
  for (const key of observeIdentityStreaks.keys()) {
    if (key.endsWith(suffix)) observeIdentityStreaks.delete(key);
  }
}

/**
 * Pure rule so the streak logic is testable without a browser: a failure
 * joins the previous streak only when it is on the **same page** (identical
 * URL) and happens within `windowMs` of the streak's first failure; a
 * navigation to another site or an expired window restarts the counter
 * (maintainer review of issue #465: one transient failure each on three
 * different sites must not falsely diagnose the third site).
 */
export function nextObserveIdentityStreak(
  previous: ObserveIdentityStreak | undefined,
  url: string,
  failureAt: number,
  windowMs: number = OBSERVE_IDENTITY_LOOP_WINDOW_MS,
): { streak: ObserveIdentityStreak; isReloadLoop: boolean } {
  const continues =
    previous !== undefined && previous.url === url && failureAt - previous.firstAt <= windowMs;
  const streak: ObserveIdentityStreak = continues
    ? {
        url,
        count: previous!.count + 1,
        firstAt: previous!.firstAt,
        lastAt: failureAt,
      }
    : { url, count: 1, firstAt: failureAt, lastAt: failureAt };
  return { streak, isReloadLoop: streak.count >= OBSERVE_IDENTITY_LOOP_FAILURES };
}

/**
 * Turn a repeated observation identity failure into the distinct
 * anti-debugging error; returns null while the failure still looks
 * transient so the normal `cdp_failed` path applies.
 *
 * The streak is page-scoped, so an observation whose target could not
 * be resolved to a URL never counts toward one — that failure keeps
 * the plain identity-changed error (maintainer review of issue #465,
 * P1: `ResolvedTargetTab.url` is optional). Exported for tests.
 */
export function observeIdentityReloadLoopError(
  ctx: SessionContext,
  tabId: number,
  tabUrl: string | undefined,
  err: unknown,
): RpcError | null {
  const message = err instanceof Error ? err.message : String(err);
  if (!message.includes(OBSERVE_IDENTITY_CHANGED)) return null;
  if (!tabUrl) return null;
  const key = observeIdentityKey(ctx.sessionId, tabId);
  const next = nextObserveIdentityStreak(observeIdentityStreaks.get(key), tabUrl, Date.now());
  observeIdentityStreaks.set(key, next.streak);
  if (!next.isReloadLoop) return null;
  return rpcError(
    "cdp_failed",
    "observe_identity_reload_loop",
    `${OBSERVE_IDENTITY_CHANGED} — the page lost observation identity on ${next.streak.count} consecutive reads (the site is likely reloading itself when the debugger attaches; anti-debugging)`,
  );
}

async function handleVomObservation(
  manager: SessionManager,
  params: SnapshotParams | ObserveParams,
  toolName: "snapshot" | "observe",
  effect: ToolEffect,
  conditionalSurfaceProbe: boolean,
  deps: SnapshotDeps,
  signal?: AbortSignal,
): Promise<SnapshotResult | ObserveResult | RpcError> {
  if (signal?.aborted) return cancelled(toolName);
  const ctxOrErr = lookupSession(manager, params, toolName);
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  const sessionRefs = ctx.refStore;
  const refStore = deps.refStore ?? sessionRefs;
  const target = await resolveCdpAccessibleTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
    toolName,
  );
  if (isRpcError(target)) return target;
  if (signal?.aborted) return cancelled(toolName);
  const denied = enforceToolTargetScope(ctx, target, effect, toolName);
  if (denied) return denied;
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  // Anti-debugging reload-loop bookkeeping: the streak is cleared the
  // moment any read of this tab succeeds (see the helper above).
  const identityKey = observeIdentityKey(ctx.sessionId, target.tabId);
  let readSucceeded = false;

  try {
    throwIfAborted(signal, toolName);
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    const effectiveConditionalSurfaceProbe =
      deps.conditionalSurfaceProbe ?? conditionalSurfaceProbe;
    const cursor = toolName === "observe" ? (params as ObserveParams).cursor : undefined;
    if (cursor) {
      if (
        params.max_depth !== undefined ||
        (params as ObserveParams).probe_hover ||
        (params as ObserveParams).debug_surfaces
      )
        return {
          code: "invalid_params",
          message: "cursor cannot change depth or request hover/debug probes",
        };
      await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
      throwIfAborted(signal, toolName);
      const page = await publishObservationPage(
        refStore,
        deps.cdp,
        target.tabId,
        { cursor, maxTokens: params.max_tokens },
        signal,
      );
      if (isRpcError(page)) return page;
      if (ctx.refStore !== sessionRefs)
        return rpcError(
          "not_found",
          "ref_not_found",
          "Control policy changed during observation; observe again",
        );
      readSucceeded = true;
      return attachDialogs(deps.cdp, target.tabId, dialogCursor, page);
    }
    clearObservationContinuation(refStore);
    await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url, signal);
    throwIfAborted(signal, toolName);
    const documentRevision = sessionRefs.documentRevision(target.tabId);
    const observation = await captureVomObservation(deps.cdp, target.tabId, target.url, {
      refStore,
      accessibilityLease: deps.accessibilityLease,
      onScene: deps.onScene,
      includeVisualFacts: deps.includeVisualFacts ?? toolName === "observe",
      deferPagePublish: true,
      maxDepth: params.max_depth,
      maxTokens: params.max_tokens,
      activeRegionPolicy: true,
      conditionalSurfaceProbe: effectiveConditionalSurfaceProbe,
      hoverProbeBypassOverlay: deps.hoverProbeBypassOverlay,
      ...(deps.childReadTimeoutMs !== undefined
        ? { childReadTimeoutMs: deps.childReadTimeoutMs }
        : {}),
      ...(deps.hiddenGapUrls !== undefined ? { hiddenGapUrls: deps.hiddenGapUrls } : {}),
      signal,
    });
    throwIfAborted(signal, toolName);
    if (
      ctx.refStore !== sessionRefs ||
      sessionRefs.documentRevision(target.tabId) !== documentRevision
    ) {
      return {
        code: "not_found",
        message:
          ctx.refStore !== sessionRefs
            ? "Control policy changed during observation; observe again"
            : "Document changed during observation; observe again",
        data: { reason: "ref_not_found" },
      };
    }
    const page = await publishObservationPage(
      refStore,
      deps.cdp,
      target.tabId,
      {
        output: observation.visualOutput!,
        allowContinuation: toolName === "observe",
      },
      signal,
    );
    if (isRpcError(page)) return page;
    readSucceeded = true;
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      ...page,
      ...(toolName === "observe" && observation.hoverProbe?.performed
        ? {
            hover_probe: {
              performed: true,
              revealed_content: observation.hoverProbe.revealedContent,
            },
          }
        : {}),
      ...(toolName === "observe" && (params as ObserveParams).debug_surfaces
        ? {
            debug: {
              surface_probes: (observation.surfaceProbes ?? []).map((probe) => ({
                trigger_backend_node_id: probe.triggerBackendNodeId,
                trigger_action: probe.triggerAction,
                sub_items: probe.subItems,
                ...(probe.triggerPoint ? { trigger_point: probe.triggerPoint } : {}),
                ...(probe.confidence ? { confidence: probe.confidence } : {}),
              })),
            },
          }
        : {}),
    });
  } catch (err) {
    // Fresh observations clear their predecessor before capture. Continuation owns
    // invalidation; cancellation must preserve its unpublished page for retry.
    if (isAbortError(err)) return cancelled(toolName);
    const identityLoopError = observeIdentityReloadLoopError(ctx, target.tabId, target.url, err);
    if (identityLoopError) return identityLoopError;
    return {
      code: "cdp_failed",
      message: err instanceof Error ? err.message : String(err),
      ...readTimeoutDetails(err),
    };
  } finally {
    if (readSucceeded) {
      observeIdentityStreaks.delete(identityKey);
    }
  }
}

export async function handleSnapshot(
  manager: SessionManager,
  params: SnapshotParams,
  deps: SnapshotDeps,
  signal?: AbortSignal,
): Promise<SnapshotResult | RpcError> {
  return handleVomObservation(manager, params, "snapshot", "passive_read", false, deps, signal);
}

export async function handleObserve(
  manager: SessionManager,
  params: ObserveParams,
  deps: SnapshotDeps,
  signal?: AbortSignal,
): Promise<ObserveResult | RpcError> {
  return handleVomObservation(
    manager,
    params,
    "observe",
    "transient_input",
    params.probe_hover === true,
    deps,
    signal,
  );
}

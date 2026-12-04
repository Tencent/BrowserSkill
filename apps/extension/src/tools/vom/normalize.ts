import type { Viewport } from "@browser-skill/vom";
import {
  type FrameDocumentInfo,
  type FrameProcessBoundary,
  frameProcessIdentityKey,
} from "@/browser-driver/frame-handles";
import { type GeometryProjection, projectRectToViewport } from "../geometry";
import {
  type FrameProjectionState,
  projectSnapshotRect,
  type SnapshotCoordinates,
  snapshotCoordinates,
  snapshotViewportRect,
} from "../geometry/coordinate-types";
import {
  GeometryContext,
  type LayoutMetrics,
  snapshotLayoutScale,
} from "../geometry/frame-context";
import {
  createCaptureCheckpoint,
  isCaptureTerminalError as isCaptureAbort,
  throwIfAborted as throwCaptureAborted,
} from "./capture-abort";
import {
  applyHiddenTextExclusions,
  buildDocumentIndex,
  type CaptureIssue,
  type DecodedNode,
  type DocumentGeometry,
  type DocumentIndex,
  hasInlineBackdropFilter,
  hasNonNoneBackgroundImage,
  inferLayoutScale,
  isTransparentColor,
  type NodeFacts,
} from "./facts";
import {
  BASIC_SNAPSHOT,
  decodeDocument,
  type SnapshotDocument,
  type SnapshotProfile,
  type SnapshotReply,
  snapshotFrameId,
} from "./snapshot";

export interface FrameContext {
  frameId?: string;
  ownerFrameBackendNodeId: number | null;
  projection: FrameProjectionState | null;
  targetProjection?: GeometryProjection | null;
  process: FrameProcessBoundary;
  coordinates: SnapshotCoordinates | null;
  layoutScale?: number;
  pageScale?: number;
}

export interface NormalizedDocument {
  geometry?: DocumentGeometry;
  nodes: NodeFacts[];
  index: DocumentIndex;
  documentElementBackendNodeId?: number;
  hiddenExclusionsPending?: boolean;
}

/** Finalize deferred hidden-text exclusions once `layoutScale` is known (or fall back when geometry is unavailable). */
export function finalizeDocumentHiddenExclusions(
  document: NormalizedDocument,
  layoutScale?: number,
): void {
  if (!document.hiddenExclusionsPending) return;
  document.hiddenExclusionsPending = false;
  const excluded = new Set(document.index.excludedBackendNodeIds);
  applyHiddenTextExclusions(
    [...document.index.nodes.values()],
    document.index.nodes,
    excluded,
    layoutScale,
  );
  if (excluded.size !== document.index.excludedBackendNodeIds.size) {
    document.index = { ...document.index, excludedBackendNodeIds: excluded };
    document.nodes = document.nodes.filter((node) => !excluded.has(node.backendNodeId));
  }
}

/** Custom progress widgets have no native .form owner. Preserve their raw
 * containment before document/shadow roots and transparent forms are omitted.
 * Only a complete path to a document can establish that a widget is form-free. */
async function captureCustomProgressFormMembership(
  index: DocumentIndex,
  signal?: AbortSignal,
): Promise<void> {
  const checkpoint = createCaptureCheckpoint(signal);
  const membership = new Map<number, boolean | undefined>();
  let work = 0;
  for (const node of index.nodes.values()) {
    if (work++ % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    if (["input", "textarea", "select"].includes(node.tag)) continue;
    if (
      node.tag !== "progress" &&
      !node.attrs.role
        ?.toLowerCase()
        .split(/\s+/)
        .some((role) => ["slider", "progressbar"].includes(role))
    )
      continue;
    const path: number[] = [];
    const seen = new Set<number>();
    let current: NodeFacts | undefined = node;
    let inForm: boolean | undefined;
    while (current) {
      if (work++ % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      if (membership.has(current.backendNodeId)) {
        inForm = membership.get(current.backendNodeId);
        break;
      }
      if (seen.has(current.backendNodeId)) break;
      seen.add(current.backendNodeId);
      path.push(current.backendNodeId);
      if (current.tag === "form") {
        inForm = true;
        break;
      }
      if (current.parentMissing) break;
      if (current.parentBackendNodeId === null) {
        if (current.nodeType === 9) inForm = false;
        break;
      }
      current = index.nodes.get(current.parentBackendNodeId);
    }
    for (const id of path) {
      if (work++ % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      membership.set(id, inForm);
    }
    node.inForm = inForm;
  }
}

function parseNodeOpacity(raw: string | undefined): number {
  if (!raw || raw === "1") return 1;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 1;
}

function createsFixedContainingBlock(
  styles: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!styles) return false;
  const transform = styles.transform;
  if (transform && transform !== "none") return true;
  const perspective = styles.perspective;
  if (perspective && perspective !== "none") return true;
  const rotate = styles.rotate;
  if (rotate && rotate !== "none") return true;
  const scale = styles.scale;
  if (scale && scale !== "none") return true;
  const contain = styles.contain;
  if (contain && /\b(?:paint|layout|strict|content)\b/.test(contain)) return true;
  return false;
}

const REPLACED_OR_WIDGET_TAGS = new Set([
  "iframe",
  "frame",
  "object",
  "embed",
  "img",
  "svg",
  "canvas",
  "video",
  "picture",
  "input",
  "select",
  "textarea",
  "button",
  "meter",
  "progress",
]);

function hasOwnPaintedSurface(node: DecodedNode): boolean | undefined {
  const styles = node.layout?.styles;
  if (!styles) return undefined;
  if (REPLACED_OR_WIDGET_TAGS.has(node.tag.toLowerCase())) return true;
  const rawBg = styles["background-color"];
  if (!rawBg) return undefined;
  if (!isTransparentColor(rawBg)) return true;
  if (hasNonNoneBackgroundImage(styles["background-image"])) return true;
  if (hasInlineBackdropFilter(node.attrs.style)) return true;
  return false;
}

function hasFullBleedPaintedChild(
  node: DecodedNode,
  childrenByParent: ReadonlyMap<number, readonly DecodedNode[]>,
): boolean {
  const nb = node.layout?.bounds;
  if (!nb || nb.length < 4 || !(nb[2] > 0 && nb[3] > 0)) return false;
  for (const ch of childrenByParent.get(node.backendNodeId) ?? []) {
    if (ch.tag.startsWith("#")) continue;
    if (ch.position !== "static" && ch.position !== "relative") continue;
    if (ch.layout?.styles.display === "none") continue;
    const vis = ch.layout?.styles.visibility;
    if (vis === "hidden" || vis === "collapse") continue;
    if (parseNodeOpacity(ch.layout?.styles.opacity) < 0.05) continue;
    if (hasOwnPaintedSurface(ch) !== true) continue;
    const cb = ch.layout?.bounds;
    if (!cb || cb.length < 4) continue;
    if (
      cb[2] >= nb[2] * 0.95 &&
      cb[3] >= nb[3] * 0.95 &&
      Math.abs(cb[0] - nb[0]) <= nb[2] * 0.05 + 2 &&
      Math.abs(cb[1] - nb[1]) <= nb[3] * 0.05 + 2
    ) {
      return true;
    }
  }
  return false;
}

function isClippedByCollapsedOverflowAncestor(
  node: DecodedNode,
  byBackendId: ReadonlyMap<number, DecodedNode>,
  layoutScale: number,
): boolean {
  if (node.tag === "input" && (node.attrs.type ?? "").toLowerCase() === "file") {
    return false;
  }
  const onePx = 1.5 * layoutScale;
  const wideSpan = 4 * layoutScale;
  let mode: "flow" | "absolute" | "fixed" =
    node.position === "fixed" ? "fixed" : node.position === "absolute" ? "absolute" : "flow";
  let curId = node.parentBackendNodeId;
  let guard = 0;
  while (curId !== null && guard++ < 64) {
    const anc = byBackendId.get(curId);
    if (!anc) break;
    // CSS propagates overflow on <html>/<body> to the viewport, so a zero-height
    // body with overflow:hidden does not clip its descendants to 0px.
    if (anc.tag === "html" || anc.tag === "body") break;
    const st = anc.layout?.styles;
    const fixedCb = createsFixedContainingBlock(st);
    const establishesCb =
      mode === "flow" ||
      (mode === "absolute" && (anc.position !== "static" || fixedCb)) ||
      (mode === "fixed" && fixedCb);
    if (establishesCb) {
      const b = anc.layout?.bounds;
      if (st && b && b.length >= 4) {
        const ox = st["overflow-x"];
        const oy = st["overflow-y"];
        const clipX = ox === "hidden" || ox === "clip";
        const clipY = oy === "hidden" || oy === "clip";
        if ((clipX && !(b[2] > 0)) || (clipY && !(b[3] > 0))) {
          return true;
        }
        if (
          anc.tag !== "label" &&
          ((clipX && b[2] <= onePx && b[3] > wideSpan) ||
            (clipY && b[3] <= onePx && b[2] > wideSpan))
        ) {
          return true;
        }
      }
      mode = anc.position === "fixed" ? "fixed" : anc.position === "absolute" ? "absolute" : "flow";
    }
    curId = anc.parentBackendNodeId;
  }
  return false;
}

/** Interpret one document using a supplied projection. No live reads or frame scheduling. */
export async function normalizeDocument(
  doc: SnapshotDocument,
  strings: string[],
  context: FrameContext,
  signal?: AbortSignal,
  profile: SnapshotProfile = BASIC_SNAPSHOT,
  deferHiddenTextExclusions = false,
): Promise<NormalizedDocument> {
  const decoded = await decodeDocument(doc, strings, signal, profile);
  const checkpoint = createCaptureCheckpoint(signal);
  const decodedById = new Map<number, DecodedNode>();
  const childrenByParent = new Map<number, DecodedNode[]>();
  for (let i = 0; i < decoded.nodes.length; i++) {
    const item = decoded.nodes[i];
    decodedById.set(item.backendNodeId, item);
    if (item.parentBackendNodeId !== null) {
      let list = childrenByParent.get(item.parentBackendNodeId);
      if (!list) {
        list = [];
        childrenByParent.set(item.parentBackendNodeId, list);
      }
      list.push(item);
    }
  }
  const effectiveScale = inferLayoutScale(
    decoded.nodes,
    context.coordinates?.layoutUnitsPerCssPixel ?? context.layoutScale,
  );
  const opacityMemo = new Map<number, number>();
  const effectiveOpacity = (node: DecodedNode, depth = 0): number => {
    const hit = opacityMemo.get(node.backendNodeId);
    if (hit !== undefined) return hit;
    const own = parseNodeOpacity(node.layout?.styles.opacity);
    if (own <= 0 || node.parentBackendNodeId === null || depth >= 64) {
      opacityMemo.set(node.backendNodeId, own);
      return own;
    }
    const parent = decodedById.get(node.parentBackendNodeId);
    const val = parent ? own * effectiveOpacity(parent, depth + 1) : own;
    opacityMemo.set(node.backendNodeId, val);
    return val;
  };
  const nodes: NodeFacts[] = [];
  for (let i = 0; i < decoded.nodes.length; i++) {
    if (i % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    const node = decoded.nodes[i];
    const bounds = node.layout?.bounds ?? [];
    const visibility = node.layout?.styles.visibility || "visible";
    const zeroClipped = isClippedByCollapsedOverflowAncestor(node, decodedById, effectiveScale);
    const ownSurface = hasOwnPaintedSurface(node);
    const transparentBackground =
      ownSurface === false && !hasFullBleedPaintedChild(node, childrenByParent);
    nodes.push({
      ...node,
      ...(zeroClipped ? { pointerEvents: "none", clickable: undefined, clippedOut: true } : {}),
      ...(transparentBackground ? { transparentBackground: true } : {}),
      ...(context.frameId ? { frameId: context.frameId } : {}),
      ownerFrameBackendNodeId: context.ownerFrameBackendNodeId,
      localRect: null,
      rect: null,
      rendered:
        !zeroClipped &&
        bounds.length >= 4 &&
        Number.isFinite(bounds[0]) &&
        Number.isFinite(bounds[1]) &&
        Number.isFinite(bounds[2]) &&
        Number.isFinite(bounds[3]) &&
        bounds[2] > 0 &&
        bounds[3] > 0 &&
        visibility !== "hidden" &&
        visibility !== "collapse" &&
        effectiveOpacity(node) >= 0.05,
    });
  }
  const index = await buildDocumentIndex(
    nodes,
    signal,
    profile.includeVisualFacts,
    context.coordinates?.layoutUnitsPerCssPixel ?? context.layoutScale,
    deferHiddenTextExclusions ? { deferHiddenTextExclusions: true } : undefined,
  );
  await captureCustomProgressFormMembership(index, signal);
  const document: NormalizedDocument = {
    nodes: nodes.filter(
      (node) => !node.tag.startsWith("#") && !index.excludedBackendNodeIds.has(node.backendNodeId),
    ),
    index,
    ...(deferHiddenTextExclusions ? { hiddenExclusionsPending: true } : {}),
    documentElementBackendNodeId: nodes.find(
      (node) =>
        node.nodeType === 1 &&
        node.parentBackendNodeId !== null &&
        index.nodes.get(node.parentBackendNodeId)?.nodeType === 9,
    )?.backendNodeId,
  };
  if (context.coordinates) await projectDocument(document, context, signal, profile);
  return document;
}

/** Project the already decoded nodes in place, preserving form enrichment and
 * index references. This phase needs no further snapshot or identity reads. */
async function projectDocument(
  document: NormalizedDocument,
  context: FrameContext,
  signal?: AbortSignal,
  profile: SnapshotProfile = BASIC_SNAPSHOT,
): Promise<void> {
  finalizeDocumentHiddenExclusions(
    document,
    context.coordinates?.layoutUnitsPerCssPixel ?? context.layoutScale,
  );
  const checkpoint = createCaptureCheckpoint(signal);
  let i = 0;
  for (const node of document.index.nodes.values()) {
    if (i++ % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    if (node.clippedOut) {
      node.localRect = null;
      node.rect = null;
      continue;
    }
    const bounds = node.layout?.bounds ?? [];
    const input = snapshotViewportRect(
      bounds,
      { process: context.process, frameId: context.frameId },
      context.coordinates,
    );
    const local = input?.rect;
    let rect =
      input && context.projection?.status === "available"
        ? projectSnapshotRect(input, context.projection.projection)
        : null;
    if (rect && context.targetProjection !== undefined)
      rect = context.targetProjection
        ? projectRectToViewport(
            { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            context.targetProjection,
          )
        : null;
    node.localRect = local ? { x: local.x, y: local.y, w: local.width, h: local.height } : null;
    node.rect = rect ? { x: rect.x, y: rect.y, w: rect.width, h: rect.height } : null;
  }
  if (
    profile.includeVisualFacts &&
    context.coordinates &&
    context.projection?.status === "available" &&
    context.targetProjection !== null
  ) {
    document.geometry = {
      projections: [
        context.projection.projection.geometry,
        ...(context.targetProjection ? [context.targetProjection] : []),
      ],
      coordinates: context.coordinates,
      pageScale: context.pageScale,
    };
  } else delete document.geometry;
}

export interface NormalizedFrameDocument extends NormalizedDocument {
  frame: FrameDocumentInfo;
}

export interface PreparedFrameDocument extends NormalizedFrameDocument {
  snapshot: SnapshotDocument;
}

/** Decode captured data without live reads. Identity can then be verified
 * before optional geometry is allowed to time out and close the read gate. */
export async function prepareSnapshot(
  snapshot: SnapshotReply,
  process: FrameProcessBoundary,
  frames: readonly FrameDocumentInfo[],
  issues: CaptureIssue[],
  signal?: AbortSignal,
  profile: SnapshotProfile = BASIC_SNAPSHOT,
): Promise<PreparedFrameDocument[]> {
  const strings = snapshot.strings ?? [];
  const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));
  const seen = new Set<string>();
  const documents: PreparedFrameDocument[] = [];
  for (const doc of snapshot.documents ?? []) {
    const id = snapshotFrameId(doc, strings);
    const frame = id ? frameById.get(id) : undefined;
    if (!id || !frame || seen.has(id)) {
      issues.push({
        tabId: process.tabId,
        processKey: process.processKey,
        frameId: id,
        stage: "ownership",
        reason: "frame-ownership-unresolved",
      });
      continue;
    }
    seen.add(id);
    const normalized = await normalizeDocument(
      doc,
      strings,
      {
        frameId: id,
        process,
        ownerFrameBackendNodeId: frame.ownerBackendNodeId ?? null,
        projection: null,
        coordinates: null,
      },
      signal,
      profile,
      true,
    );
    documents.push({ ...normalized, frame, snapshot: doc });
  }
  return documents;
}

/** Apply optional geometry after collection and document verification. */
export async function projectSnapshot(
  documents: readonly PreparedFrameDocument[],
  process: FrameProcessBoundary,
  frames: readonly FrameDocumentInfo[],
  geometry: GeometryContext,
  issues: CaptureIssue[],
  signal?: AbortSignal,
  rootFrameId?: string,
  profile: SnapshotProfile = BASIC_SNAPSHOT,
): Promise<void> {
  const ownerIds = new Set<number>();
  for (const { snapshot } of documents) {
    for (const index of snapshot.nodes?.contentDocumentIndex?.index ?? []) {
      const id = snapshot.nodes?.backendNodeId?.[index];
      if (id !== undefined) ownerIds.add(id);
    }
  }
  geometry.registerSnapshotOwners(process, ownerIds);
  const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));
  const sources = new Map(documents.map((doc) => [doc.frame.frameId, doc.snapshot]));
  const prepared = new Map(documents.map((doc) => [doc.frame.frameId, doc]));
  let metrics: LayoutMetrics = {};
  try {
    metrics = await geometry.layoutMetrics(process);
  } catch (error) {
    if (isCaptureAbort(error)) throw error;
  }
  const viewport: Viewport = {
    width: metrics.cssLayoutViewport?.clientWidth ?? 0,
    height: metrics.cssLayoutViewport?.clientHeight ?? 0,
  };
  const layoutUnitsPerCssPixel = snapshotLayoutScale(metrics);
  const viewportAvailable = [viewport.width, viewport.height].every(
    (size) => Number.isFinite(size) && size > 0,
  );

  const children = new Map<string, FrameDocumentInfo[]>();
  const pending: FrameDocumentInfo[] = [];
  for (const frame of frames) {
    if (!frame.parentFrameId || !frameById.has(frame.parentFrameId)) pending.push(frame);
    else {
      const siblings = children.get(frame.parentFrameId);
      if (siblings) siblings.push(frame);
      else children.set(frame.parentFrameId, [frame]);
    }
  }
  const projections = new Map<string, FrameProjectionState | null>();
  let targetProjection: GeometryProjection | null = null;
  const targetRoot = rootFrameId ? frameById.get(rootFrameId) : undefined;
  if (process.isOutOfProcess && targetRoot) {
    try {
      const known = await geometry.frame(targetRoot.frameId);
      if (
        known &&
        frameProcessIdentityKey({ tabId: known.handle.tabId, processKey: known.processKey }) ===
          frameProcessIdentityKey(process)
      )
        targetProjection = await geometry.targetProjection(targetRoot.frameId);
    } catch (error) {
      if (isCaptureAbort(error)) throw error;
    }
  }
  const checkpoint = createCaptureCheckpoint(signal);
  const visited = new Set<string>();
  const remaining = frames[Symbol.iterator]();
  for (let cursor = 0; visited.size < frames.length; cursor++) {
    if (cursor >= pending.length) {
      let next = remaining.next();
      while (!next.done && visited.has(next.value.frameId)) next = remaining.next();
      if (next.done) break;
      pending.push(next.value);
    }
    if (cursor % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    const frame = pending[cursor];
    if (visited.has(frame.frameId)) continue;
    visited.add(frame.frameId);
    for (const child of children.get(frame.frameId) ?? []) pending.push(child);
    const doc = sources.get(frame.frameId);
    if (!doc) continue;
    const source = { process, frameId: frame.frameId };
    const coordinates = snapshotCoordinates(
      doc,
      layoutUnitsPerCssPixel,
      frame.frameId === rootFrameId
        ? { x: metrics.cssLayoutViewport?.pageX, y: metrics.cssLayoutViewport?.pageY }
        : undefined,
    );
    let state: FrameProjectionState | null =
      frame.frameId === rootFrameId
        ? viewportAvailable && coordinates
          ? {
              status: "available",
              projection: {
                source,
                geometry: { sourceClips: [], edges: [], topViewport: viewport },
              },
            }
          : { status: "unavailable", source, reason: "snapshot-coordinates-unavailable" }
        : (projections.get(frame.frameId) ?? null);
    if (!state && frame.frameId !== rootFrameId)
      issues.push({
        tabId: process.tabId,
        processKey: process.processKey,
        frameId: frame.frameId,
        stage: "ownership",
        reason: "frame-ownership-unresolved",
      });
    if (!coordinates && (!state || state.status === "available"))
      state = { status: "unavailable", source, reason: "snapshot-coordinates-unavailable" };
    projections.set(frame.frameId, state);
    const projection = state?.status === "available" ? state.projection : null;
    if (!projection || (process.isOutOfProcess && !targetProjection))
      issues.push({
        tabId: process.tabId,
        processKey: process.processKey,
        frameId: frame.frameId,
        stage: "geometry",
        reason: "geometry-unavailable",
        ...(state && state.status !== "available" ? { projectionIssue: state } : {}),
      });

    // Only direct siblings share this pool. Keep normalization in its existing
    // breadth-first order, independent of owner read completion order.
    const siblings = (children.get(frame.frameId) ?? []).filter((child) =>
      sources.has(child.frameId),
    );
    const edge = projection?.geometry.edges[0];
    const clips = edge
      ? [edge.destinationQuad, ...(edge.destinationClips ?? [])]
      : (projection?.geometry.sourceClips ?? []);
    let next = 0;
    let failure: unknown;
    await Promise.all(
      Array.from({ length: Math.min(4, siblings.length) }, async () => {
        while (next < siblings.length && !signal?.aborted && !failure) {
          const child = siblings[next++];
          const childSource = { process, frameId: child.frameId };
          if (!projection) {
            projections.set(
              child.frameId,
              state && state.status !== "available"
                ? {
                    status: "blocked",
                    source: childSource,
                    cause: state.status === "blocked" ? state.cause : state,
                  }
                : null,
            );
            continue;
          }
          if (child.ownerBackendNodeId === undefined) {
            projections.set(child.frameId, null);
            continue;
          }
          if (!snapshotCoordinates(sources.get(child.frameId)!, layoutUnitsPerCssPixel)) {
            projections.set(child.frameId, {
              status: "unavailable",
              source: childSource,
              reason: "snapshot-coordinates-unavailable",
            });
            continue;
          }
          try {
            projections.set(
              child.frameId,
              await geometry.snapshotProjection(
                childSource,
                child.ownerBackendNodeId,
                clips,
                viewport,
              ),
            );
          } catch (error) {
            failure ??= error;
          }
        }
      }),
    );
    // Join active reads and their cleanup before returning cancellation.
    if (failure) throw failure;
    throwCaptureAborted(signal);
    await projectDocument(
      prepared.get(frame.frameId)!,
      {
        frameId: frame.frameId,
        ownerFrameBackendNodeId: frame.ownerBackendNodeId ?? null,
        projection: state,
        ...(profile.includeVisualFacts
          ? { pageScale: metrics.cssVisualViewport?.scale ?? metrics.visualViewport?.scale }
          : {}),
        process,
        ...(process.isOutOfProcess ? { targetProjection } : {}),
        coordinates,
        layoutScale: layoutUnitsPerCssPixel ?? undefined,
      },
      signal,
      profile,
    );
  }
}

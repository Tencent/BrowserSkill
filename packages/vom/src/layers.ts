import type { BlockingLayer, Rect, Viewport, VomNode } from "./types";

/** CSS pixels of layout rounding allowed at each viewport edge. */
const VIEWPORT_EDGE_TOLERANCE = 1;

const POSITIONED = new Set(["fixed", "absolute", "sticky"]);
const FORM_TAGS = new Set(["input", "textarea", "select"]);
const ROOT_DOCUMENT_TAGS = new Set(["html", "body"]);
const ROOT_DOCUMENT_ROLES = new Set(["rootwebarea", "webarea"]);
const APP_SHELL_LANDMARK_TAGS = new Set(["header", "nav", "aside", "footer", "article", "h1"]);
const APP_SHELL_LANDMARK_ROLES = new Set([
  "banner",
  "navigation",
  "complementary",
  "contentinfo",
  "article",
]);

function normalizedRole(node: VomNode): string {
  return node.role?.toLowerCase() ?? "";
}

function normalizedTag(node: VomNode): string {
  return node.tag.toLowerCase();
}

export function isRootDocumentShell(node: VomNode): boolean {
  return (
    ROOT_DOCUMENT_TAGS.has(normalizedTag(node)) || ROOT_DOCUMENT_ROLES.has(normalizedRole(node))
  );
}

/** Root documents and `<main>` landmarks form the base page, never a full-page overlay. */
export function isNonBlockingPageStructure(node: VomNode): boolean {
  return (
    isRootDocumentShell(node) || normalizedTag(node) === "main" || normalizedRole(node) === "main"
  );
}

/**
 * Ancestors (DOM or semantic) in the same frame that wrap a `<main>` landmark —
 * or, when the document omits `<main>`, a non-dialog layout shell wrapping the
 * page's primary landmarks without covering lower-paintOrder base-page content.
 */
export function collectMainShellAncestorIds(nodes: VomNode[], rootFrameId?: string): Set<number> {
  const inRootFrame = (node: VomNode): boolean =>
    rootFrameId === undefined || node.frameId === rootFrameId;
  const mainNodes = nodes.filter(
    (node) =>
      inRootFrame(node) && (normalizedTag(node) === "main" || normalizedRole(node) === "main"),
  );
  const shellIds = new Set<number>();
  const byId = new Map(nodes.map((node) => [node.id, node]));

  const addSameFrameAncestors = (node: VomNode): void => {
    for (const ancestorId of node.domAncestorIds ?? []) {
      const anc = byId.get(ancestorId);
      if (!anc || anc.frameId !== node.frameId) continue;
      shellIds.add(ancestorId);
    }
    let currentId = node.parentId;
    let guard = 0;
    while (currentId !== null && guard <= nodes.length) {
      const anc = byId.get(currentId);
      if (!anc || anc.frameId !== node.frameId) break;
      if (shellIds.has(currentId)) break;
      shellIds.add(currentId);
      currentId = anc.parentId;
      guard += 1;
    }
  };

  if (mainNodes.length > 0) {
    for (const node of mainNodes) addSameFrameAncestors(node);
    return shellIds;
  }

  const dialogMemo = new Map<number, boolean>();
  const visitingDialog = new Set<number>();
  const hasDialogAncestor = (node: VomNode): boolean => {
    const cached = dialogMemo.get(node.id);
    if (cached !== undefined) return cached;
    if (visitingDialog.has(node.id)) return false;
    visitingDialog.add(node.id);
    let result = looksLikeDialog(node);
    if (!result && node.parentId !== null) {
      const parent = byId.get(node.parentId);
      if (parent && parent.frameId === node.frameId && hasDialogAncestor(parent)) {
        result = true;
      }
    }
    if (!result && node.domAncestorIds) {
      for (const ancestorId of node.domAncestorIds) {
        const anc = byId.get(ancestorId);
        if (anc && anc.frameId === node.frameId && looksLikeDialog(anc)) {
          result = true;
          break;
        }
      }
    }
    visitingDialog.delete(node.id);
    dialogMemo.set(node.id, result);
    return result;
  };

  const nonDialogLandmarks: VomNode[] = [];
  for (const node of nodes) {
    if (!inRootFrame(node)) continue;
    const tag = normalizedTag(node);
    const role = normalizedRole(node);
    if (!APP_SHELL_LANDMARK_TAGS.has(tag) && !APP_SHELL_LANDMARK_ROLES.has(role)) continue;
    if (hasDialogAncestor(node)) continue;
    nonDialogLandmarks.push(node);
  }
  if (nonDialogLandmarks.length === 0) return shellIds;

  const candidateShells = new Set<number>();
  const walked = new Set<number>();
  for (const landmark of nonDialogLandmarks) {
    for (const ancestorId of landmark.domAncestorIds ?? []) {
      const anc = byId.get(ancestorId);
      if (
        anc &&
        anc.frameId === landmark.frameId &&
        isBlockingCandidate(anc) &&
        !looksLikeDialog(anc)
      ) {
        candidateShells.add(ancestorId);
      }
    }
    let cur = landmark.parentId;
    let guard = 0;
    while (cur !== null && guard <= nodes.length) {
      if (walked.has(cur)) break;
      walked.add(cur);
      const anc = byId.get(cur);
      if (!anc || anc.frameId !== landmark.frameId) break;
      if (isBlockingCandidate(anc) && !looksLikeDialog(anc)) candidateShells.add(cur);
      cur = anc.parentId;
      guard += 1;
    }
  }
  if (candidateShells.size === 0) return shellIds;

  // Memoize the nearest same-frame paint-order anchor (null = none above node).
  const anchorPaintMemo = new Map<number, number | null>();
  const hasDuplicateIds = byId.size !== nodes.length;
  const effectivePaintOrder = (node: VomNode): number => {
    if (node.rect !== null || node.domParentId !== undefined) return node.paintOrder;
    const isCanonical = !hasDuplicateIds || byId.get(node.id) === node;
    const cached = isCanonical ? anchorPaintMemo.get(node.id) : undefined;
    if (cached !== undefined) return cached ?? node.paintOrder;
    const path: number[] = [];
    const visiting = new Set<number>(isCanonical ? [node.id] : []);
    let cur = node.parentId;
    let anchor: number | null = null;
    while (cur !== null) {
      const memo = anchorPaintMemo.get(cur);
      if (memo !== undefined) {
        anchor = memo;
        break;
      }
      if (visiting.has(cur)) break;
      const anc = byId.get(cur);
      if (!anc || anc.frameId !== node.frameId) break;
      if (anc.rect !== null || anc.domParentId !== undefined) {
        anchor = anc.paintOrder;
        break;
      }
      visiting.add(cur);
      path.push(cur);
      cur = anc.parentId;
    }
    if (isCanonical) anchorPaintMemo.set(node.id, anchor);
    for (const id of path) anchorPaintMemo.set(id, anchor);
    return anchor ?? node.paintOrder;
  };

  // Memoize parentId-chain flow state for nodes that omit domAncestorIds.
  type ParentFlowSummary = { rootZNeg?: boolean; outermostZ?: number; negPaint: boolean };
  const parentFlowMemo = new Map<number, ParentFlowSummary>();
  const resolveParentFlow = (
    start: VomNode,
    frameId: string | undefined,
  ): ParentFlowSummary | null => {
    const path: VomNode[] = [];
    const visiting = new Set<number>();
    let cur: VomNode | undefined = start;
    let base: ParentFlowSummary = { negPaint: false };
    while (cur && cur.frameId === frameId) {
      const cached = parentFlowMemo.get(cur.id);
      if (cached !== undefined) {
        base = cached;
        break;
      }
      if (cur.rootZIndex !== undefined) {
        base = { rootZNeg: cur.rootZIndex < 0, negPaint: false };
        parentFlowMemo.set(cur.id, base);
        break;
      }
      if (visiting.has(cur.id)) return null;
      visiting.add(cur.id);
      path.push(cur);
      cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
    }
    let summary = base;
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const item = path[i];
      if (summary.rootZNeg !== undefined) {
        parentFlowMemo.set(item.id, summary);
      } else {
        const ownZ =
          item.position !== "static" && item.zIndex !== undefined ? item.zIndex : undefined;
        summary = {
          outermostZ: summary.outermostZ ?? ownZ,
          negPaint: summary.negPaint || item.paintOrder < 0,
        };
        parentFlowMemo.set(item.id, summary);
      }
    }
    return summary;
  };

  const isBehindFlowCached = (node: VomNode): boolean => {
    if (node.domAncestorIds?.length) return isBehindPageNormalFlow(node, byId);
    if (node.modal === true) return false;
    if (node.rootZIndex !== undefined) return node.rootZIndex < 0;
    const ownZ = node.position !== "static" && node.zIndex !== undefined ? node.zIndex : undefined;
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    const parentSummary =
      parent && parent.frameId === node.frameId
        ? resolveParentFlow(parent, node.frameId)
        : undefined;
    if (parentSummary === null) return isBehindPageNormalFlow(node, byId);
    if (parentSummary?.rootZNeg !== undefined) return parentSummary.rootZNeg;
    const outermostZ = parentSummary?.outermostZ ?? ownZ;
    if (outermostZ !== undefined) return outermostZ < 0;
    return node.paintOrder < 0 || (parentSummary?.negPaint ?? false);
  };

  const sameFrameChildren = new Map<number, number[]>();
  const rootIds: number[] = [];
  const rootIdSeen = new Set<number>();
  const foregroundNodes: Array<{ node: VomNode; paintOrder: number }> = [];
  for (const node of nodes) {
    if (!inRootFrame(node)) continue;
    if (node.parentId !== null) {
      const parent = byId.get(node.parentId);
      if (parent && parent.frameId === node.frameId) {
        let list = sameFrameChildren.get(node.parentId);
        if (!list) {
          list = [];
          sameFrameChildren.set(node.parentId, list);
        }
        list.push(node.id);
      } else if (!rootIdSeen.has(node.id)) {
        rootIdSeen.add(node.id);
        rootIds.push(node.id);
      }
    } else if (!rootIdSeen.has(node.id)) {
      rootIdSeen.add(node.id);
      rootIds.push(node.id);
    }
    if (!isRootDocumentShell(node) && !isBehindFlowCached(node)) {
      foregroundNodes.push({ node, paintOrder: effectivePaintOrder(node) });
    }
  }

  // Euler tour over the acyclic same-frame forest gives O(1) subtree tests and
  // contiguous [tin, tout] ranges without allocating a subtree Set per candidate.
  const tin = new Map<number, number>();
  const tout = new Map<number, number>();
  let eulerCount = 0;
  const dfsStack: Array<{ id: number; exit: boolean }> = [];
  for (let i = rootIds.length - 1; i >= 0; i -= 1) {
    dfsStack.push({ id: rootIds[i], exit: false });
  }
  while (dfsStack.length > 0) {
    const frame = dfsStack.pop()!;
    if (frame.exit) {
      tout.set(frame.id, eulerCount - 1);
      continue;
    }
    if (tin.has(frame.id)) continue;
    tin.set(frame.id, eulerCount);
    eulerCount += 1;
    dfsStack.push({ id: frame.id, exit: true });
    const kids = sameFrameChildren.get(frame.id);
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        if (!tin.has(kids[i])) dfsStack.push({ id: kids[i], exit: false });
      }
    }
  }

  // Min-paintOrder segment tree indexed by Euler `tin` skips every node inside a
  // candidate's subtree and prunes outside ranges whose minimum paintOrder >= cand.paintOrder.
  const fgAtTin: Array<VomNode | undefined> = new Array(eulerCount);
  const extraForeground: Array<{ node: VomNode; paintOrder: number }> = [];
  let segSize = 1;
  while (segSize < eulerCount) segSize <<= 1;
  const segMin = new Float64Array(segSize * 2);
  segMin.fill(Number.POSITIVE_INFINITY);
  for (const entry of foregroundNodes) {
    const t = tin.get(entry.node.id);
    if (t !== undefined && fgAtTin[t] === undefined && !Number.isNaN(entry.paintOrder)) {
      fgAtTin[t] = entry.node;
      segMin[segSize + t] = entry.paintOrder;
    } else {
      extraForeground.push(entry);
    }
  }
  for (let i = segSize - 1; i >= 1; i -= 1) {
    const left = segMin[i << 1];
    const right = segMin[(i << 1) | 1];
    segMin[i] = left < right ? left : right;
  }

  const collectPureWrapperAncestors = (cand: VomNode): Set<number> => {
    const pureWrapperAncestors = new Set<number>();
    for (const ancestorId of cand.domAncestorIds ?? []) {
      const anc = byId.get(ancestorId);
      if (anc && anc.frameId === cand.frameId && !anc.text && !anc.name && !anc.clickable) {
        pureWrapperAncestors.add(ancestorId);
      }
    }
    let cur = cand.parentId;
    let guard = 0;
    while (cur !== null && guard <= nodes.length) {
      const anc = byId.get(cur);
      if (!anc || anc.frameId !== cand.frameId) break;
      if (!anc.text && !anc.name && !anc.clickable) pureWrapperAncestors.add(cur);
      cur = anc.parentId;
      guard += 1;
    }
    return pureWrapperAncestors;
  };

  const hasOccludingInRange = (
    nodeIdx: number,
    segL: number,
    segR: number,
    qL: number,
    qR: number,
    threshold: number,
    checkOutside: (other: VomNode) => boolean,
  ): boolean => {
    if (qL > segR || qR < segL || segMin[nodeIdx] >= threshold) return false;
    if (segL === segR) {
      const other = fgAtTin[segL];
      return other !== undefined && checkOutside(other);
    }
    const mid = (segL + segR) >> 1;
    return (
      hasOccludingInRange(nodeIdx << 1, segL, mid, qL, qR, threshold, checkOutside) ||
      hasOccludingInRange((nodeIdx << 1) | 1, mid + 1, segR, qL, qR, threshold, checkOutside)
    );
  };

  for (const candId of candidateShells) {
    const cand = byId.get(candId);
    if (!cand) continue;

    const cTin = hasDuplicateIds ? undefined : tin.get(candId);
    if (cTin !== undefined) {
      const cTout = tout.get(candId)!;
      let pureWrappers: Set<number> | undefined;
      const inCandSubtree = (id: number): boolean => {
        const t = tin.get(id);
        return t !== undefined && t >= cTin && t <= cTout;
      };
      const isOccludingOutside = (other: VomNode): boolean => {
        if (!other.text && !other.name && !other.clickable) {
          pureWrappers ??= collectPureWrapperAncestors(cand);
          if (pureWrappers.has(other.id)) return false;
        }
        const domAncs = other.domAncestorIds;
        if (domAncs) {
          for (let i = 0; i < domAncs.length; i += 1) {
            if (inCandSubtree(domAncs[i])) return false;
          }
        }
        return true;
      };

      // Any lower-paintOrder foreground node outside `cand` (div-soup controls, sticky headers,
      // base-page text) means `cand` is covering an underlying page and must remain a blocker.
      let occludesOutsideNode =
        (cTin > 0 &&
          hasOccludingInRange(
            1,
            0,
            segSize - 1,
            0,
            cTin - 1,
            cand.paintOrder,
            isOccludingOutside,
          )) ||
        (cTout + 1 < eulerCount &&
          hasOccludingInRange(
            1,
            0,
            segSize - 1,
            cTout + 1,
            eulerCount - 1,
            cand.paintOrder,
            isOccludingOutside,
          ));
      if (!occludesOutsideNode && extraForeground.length > 0) {
        for (const { node: other, paintOrder } of extraForeground) {
          if (paintOrder >= cand.paintOrder) continue;
          if (inCandSubtree(other.id)) continue;
          if (isOccludingOutside(other)) {
            occludesOutsideNode = true;
            break;
          }
        }
      }
      if (!occludesOutsideNode) {
        shellIds.add(candId);
      }
      continue;
    }

    // Fallback for candidates inside a cyclic parentId component.
    const subtree = new Set<number>([candId]);
    const queue = [candId];
    for (let idx = 0; idx < queue.length; idx += 1) {
      for (const childId of sameFrameChildren.get(queue[idx]) ?? []) {
        if (subtree.has(childId)) continue;
        subtree.add(childId);
        queue.push(childId);
      }
    }
    let pureWrappers: Set<number> | undefined;
    const occludesOutsideNode = foregroundNodes.some(({ node: other, paintOrder }) => {
      if (paintOrder >= cand.paintOrder) return false;
      if (subtree.has(other.id)) return false;
      if (!other.text && !other.name && !other.clickable) {
        pureWrappers ??= collectPureWrapperAncestors(cand);
        if (pureWrappers.has(other.id)) return false;
      }
      if (other.domAncestorIds?.some((ancId) => subtree.has(ancId))) return false;
      return true;
    });
    if (!occludesOutsideNode) {
      shellIds.add(candId);
    }
  }

  return shellIds;
}

/** True when a non-modal node lives behind normal flow in its stacking context. */
export function isBehindNormalFlow(
  node: VomNode,
  nodesById: ReadonlyMap<number, VomNode>,
): boolean {
  if (node.modal === true) return false;
  let cur: VomNode | undefined = node;
  let guard = 0;
  while (cur && cur.frameId === node.frameId && guard <= nodesById.size) {
    if (cur.paintOrder < 0) return true;
    if (cur.position !== "static" && cur.zIndex !== undefined && cur.zIndex < 0) return true;
    const parentId: number | null = cur.parentId;
    cur = parentId === null ? undefined : nodesById.get(parentId);
    guard += 1;
  }
  for (const ancestorId of node.domAncestorIds ?? []) {
    const anc = nodesById.get(ancestorId);
    if (!anc || anc.frameId !== node.frameId) continue;
    if (anc.paintOrder < 0) return true;
    if (anc.position !== "static" && anc.zIndex !== undefined && anc.zIndex < 0) return true;
  }
  return false;
}

/**
 * True when a non-modal node paints behind the document's root normal flow.
 * A `z-index: -1` backdrop nested inside a `z-index: 1000` modal wrapper paints
 * at the wrapper's stacking level (above the base page), not behind root flow.
 */
export function isBehindPageNormalFlow(
  node: VomNode,
  nodesById: ReadonlyMap<number, VomNode>,
): boolean {
  if (node.modal === true) return false;
  if (node.rootZIndex !== undefined) return node.rootZIndex < 0;

  let outermostZ: number | undefined =
    node.position !== "static" && node.zIndex !== undefined ? node.zIndex : undefined;
  let negativePaintOrder = node.paintOrder < 0;

  // domAncestorIds is ordered nearest-to-furthest; later entries are closer to root.
  for (const ancestorId of node.domAncestorIds ?? []) {
    const anc = nodesById.get(ancestorId);
    if (!anc || anc.frameId !== node.frameId) continue;
    if (anc.rootZIndex !== undefined) return anc.rootZIndex < 0;
    if (anc.position !== "static" && anc.zIndex !== undefined) outermostZ = anc.zIndex;
    if (anc.paintOrder < 0) negativePaintOrder = true;
  }
  if (!node.domAncestorIds?.length) {
    let cur: VomNode | undefined =
      node.parentId === null ? undefined : nodesById.get(node.parentId);
    let guard = 0;
    while (cur && cur.frameId === node.frameId && guard <= nodesById.size) {
      if (cur.rootZIndex !== undefined) return cur.rootZIndex < 0;
      if (cur.position !== "static" && cur.zIndex !== undefined) outermostZ = cur.zIndex;
      if (cur.paintOrder < 0) negativePaintOrder = true;
      cur = cur.parentId === null ? undefined : nodesById.get(cur.parentId);
      guard += 1;
    }
  }
  if (outermostZ !== undefined) return outermostZ < 0;
  return negativePaintOrder;
}

export function coverage(rect: Rect | null, vp: Viewport): number {
  if (!rect || vp.width <= 0 || vp.height <= 0) return 0;
  const ix = Math.max(0, Math.min(rect.x + rect.w, vp.width) - Math.max(rect.x, 0));
  const iy = Math.max(0, Math.min(rect.y + rect.h, vp.height) - Math.max(rect.y, 0));
  const overlap = ix * iy;
  if (overlap <= 0) return 0;
  return Math.min(1, overlap / (vp.width * vp.height));
}

export function spansViewport(rect: Rect | null, vp: Viewport): boolean {
  if (!rect || vp.width <= 0 || vp.height <= 0) return false;
  const t = VIEWPORT_EDGE_TOLERANCE;
  return (
    rect.x <= t &&
    rect.y <= t &&
    rect.x + rect.w >= vp.width - t &&
    rect.y + rect.h >= vp.height - t
  );
}

function isBlockingCandidate(node: VomNode): boolean {
  if (node.pointerEvents === "none") return false;
  if (isNonBlockingPageStructure(node)) return false;
  return POSITIONED.has(node.position);
}

/** Naming only: dialog roles/tags do not determine whether a layer blocks. */
export function looksLikeDialog(node: VomNode): boolean {
  const role = normalizedRole(node);
  const tag = normalizedTag(node);
  return node.modal === true || tag === "dialog" || role === "dialog" || role === "alertdialog";
}

function classifyLayer(nodes: VomNode[], members: Set<number>): BlockingLayer["kind"] {
  for (const node of nodes) {
    if (!members.has(node.id)) continue;
    if (looksLikeDialog(node)) return "modal";
    const tag = normalizedTag(node);
    if (FORM_TAGS.has(tag) || tag === "iframe") return "modal";
  }
  return "mask";
}

export function detectBlockingLayer(
  nodes: VomNode[],
  vp: Viewport,
  rootFrameId?: string,
): BlockingLayer | null {
  let mainShellAncestors: Set<number> | undefined;
  let nodesById: Map<number, VomNode> | undefined;
  let blocker: { node: VomNode; coverage: number } | null = null;

  for (const node of nodes) {
    // A document's paint order is local to its iframe stacking context. Only
    // the root document can establish a page-level blocking layer; child
    // documents are constrained by their iframe owner in the parent document.
    if (rootFrameId !== undefined && node.frameId !== rootFrameId) continue;
    if (!isBlockingCandidate(node)) continue;
    const cov = coverage(node.rect, vp);
    // A large sidebar can leave usable page content beside it. Only actual
    // modality or a cover spanning the whole viewport can fold the base page.
    const qualifies = spansViewport(node.rect, vp) || (node.modal === true && cov > 0);
    if (!qualifies) continue;
    if (!looksLikeDialog(node)) {
      mainShellAncestors ??= collectMainShellAncestorIds(nodes, rootFrameId);
      if (mainShellAncestors.has(node.id)) continue;
      // Decorative negative-z-index backgrounds paint behind root normal flow even
      // when Chromium's DOMSnapshot assigns their PaintLayer a positive paintOrder.
      nodesById ??= new Map(nodes.map((item) => [item.id, item]));
      if (isBehindPageNormalFlow(node, nodesById)) continue;
    }
    if (
      blocker === null ||
      cov > blocker.coverage ||
      (cov === blocker.coverage && node.paintOrder > blocker.node.paintOrder)
    ) {
      blocker = { node, coverage: cov };
    }
  }

  if (!blocker) return null;

  const threshold = blocker.node.paintOrder;
  const members = new Set<number>();
  for (const node of nodes) {
    if (node.frameId === blocker.node.frameId && node.paintOrder >= threshold) {
      members.add(node.id);
    }
  }

  return {
    rootId: blocker.node.id,
    kind: classifyLayer(nodes, members),
    coverage: blocker.coverage,
    members,
  };
}

import type { Viewport } from "@browser-skill/vom";
import type { FrameDocument } from "../frame-document";
import {
  frameBackendKey,
  type SemanticAxNode,
  type SemanticFrame,
  type SemanticGraph,
  type SemanticGraphNode,
  type SemanticNodeId,
} from "./types";

export interface BuildSemanticGraphInput {
  documents: FrameDocument<SemanticAxNode>[];
  viewport: Viewport;
  rootFrameId?: string;
  excludedBackendNodeIds?: ReadonlySet<number>;
}

export function buildSemanticGraph(input: BuildSemanticGraphInput): SemanticGraph {
  const rootFrameId =
    input.rootFrameId ??
    input.documents.find((document) => !document.parentFrameId)?.frameId ??
    input.documents[0]?.frameId ??
    "root";
  const frames = new Map<string, SemanticFrame>();
  const nodes = new Map<SemanticNodeId, SemanticGraphNode>();
  const nodeByFrameBackend = new Map<string, SemanticNodeId>();
  let nextId = 1;

  for (const [frameOrder, document] of input.documents.entries()) {
    frames.set(document.frameId, {
      frameId: document.frameId,
      ...(document.loaderId !== undefined ? { loaderId: document.loaderId } : {}),
      ...(document.parentFrameId ? { parentFrameId: document.parentFrameId } : {}),
      ...(document.ownerBackendNodeId !== undefined
        ? { ownerBackendNodeId: document.ownerBackendNodeId }
        : {}),
      contextScopeId: document.contextScopeId,
      handle: document.handle,
      processKey: document.processKey,
      ...(document.url ? { url: document.url } : {}),
      order: frameOrder,
    });

    // Resolve edges using the native IDs inside each document. This also
    // handles a parent that appears later in either source array.
    const byBackend = new Map<number, SemanticGraphNode>();
    const byAx = new Map<string, SemanticGraphNode>();
    for (const [index, dom] of document.domNodes.entries()) {
      const id = byBackend.get(dom.backendNodeId)?.id ?? nextId++;
      const node: SemanticGraphNode = {
        id,
        frameId: document.frameId,
        backendNodeId: dom.backendNodeId,
        dom,
        sourceOrder: index,
        excluded:
          document.excludedBackendNodeIds?.has(dom.backendNodeId) === true ||
          (document.frameId === rootFrameId &&
            input.excludedBackendNodeIds?.has(dom.backendNodeId) === true),
      };
      nodes.set(id, node);
      byBackend.set(dom.backendNodeId, node);
      nodeByFrameBackend.set(frameBackendKey(document.frameId, dom.backendNodeId), id);
    }

    for (const [index, ax] of document.axNodes.entries()) {
      let node =
        typeof ax.backendDOMNodeId === "number" ? byBackend.get(ax.backendDOMNodeId) : undefined;
      node ??= byAx.get(ax.nodeId);
      if (node) {
        node.ax = ax;
        node.axNodeId = ax.nodeId;
      } else {
        node = {
          id: nextId++,
          frameId: document.frameId,
          ...(typeof ax.backendDOMNodeId === "number"
            ? { backendNodeId: ax.backendDOMNodeId }
            : {}),
          axNodeId: ax.nodeId,
          ax,
          sourceOrder: document.domNodes.length + index,
          excluded:
            typeof ax.backendDOMNodeId === "number" &&
            (document.excludedBackendNodeIds?.has(ax.backendDOMNodeId) === true ||
              (document.frameId === rootFrameId &&
                input.excludedBackendNodeIds?.has(ax.backendDOMNodeId) === true)),
        };
        nodes.set(node.id, node);
      }
      byAx.set(ax.nodeId, node);
    }

    for (const node of byBackend.values()) {
      const parent = node.dom?.parentBackendNodeId;
      if (parent != null) node.domParentId = byBackend.get(parent)?.id;
    }
    for (const ax of document.axNodes) {
      const node = byAx.get(ax.nodeId);
      if (node && ax.parentId) node.axParentId = byAx.get(ax.parentId)?.id;
    }
  }

  const axChildren = new Map<SemanticNodeId, SemanticNodeId[]>();
  const excludedQueue: SemanticNodeId[] = [];
  for (const node of nodes.values()) {
    if (node.axParentId) {
      const children = axChildren.get(node.axParentId) ?? [];
      children.push(node.id);
      axChildren.set(node.axParentId, children);
    }
    if (node.excluded) excludedQueue.push(node.id);
  }
  for (let index = 0; index < excludedQueue.length; index += 1) {
    for (const childId of axChildren.get(excludedQueue[index]) ?? []) {
      const child = nodes.get(childId);
      if (!child || child.excluded) continue;
      child.excluded = true;
      excludedQueue.push(childId);
    }
  }

  for (const frame of frames.values()) {
    if (!frame.parentFrameId || frame.ownerBackendNodeId === undefined) continue;
    frame.ownerNodeId = nodeByFrameBackend.get(
      frameBackendKey(frame.parentFrameId, frame.ownerBackendNodeId),
    );
  }

  return {
    viewport: input.viewport,
    rootFrameId,
    frames,
    nodes,
    nodeByFrameBackend,
  };
}

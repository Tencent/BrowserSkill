import {
  type FrameDocumentGraph,
  type FrameDocumentInfo,
  frameProcessIdentityKey,
} from "@/browser-driver/frame-handles";
import { createCaptureCheckpoint } from "./capture-abort";
import type { CapturedNode } from "./capture-types";

export interface FrameOwnedAxNode {
  nodeId: string;
  frameId?: string;
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface FrameAxBatch<T extends FrameOwnedAxNode> {
  frame: FrameDocumentInfo;
  nodes: T[];
}

export interface FrameDocument<T extends FrameOwnedAxNode> extends FrameDocumentInfo {
  contextScopeId: string;
  axNodes: T[];
  domNodes: CapturedNode[];
  excludedBackendNodeIds?: ReadonlySet<number>;
}

/** Explicit snapshot document data used to join DOM and AX ownership. */
export interface FrameDomInput {
  nodes: CapturedNode[];
  rootFrameId?: string;
  frameNodes?: ReadonlyMap<string, CapturedNode[]>;
  frameExcludedBackendNodeIds?: ReadonlyMap<string, ReadonlySet<number>>;
}

interface Ownership {
  frameId: string;
  strength: number;
}

interface OwnedCandidate<T> {
  node: T;
  processIdentity: string;
  ownership: Ownership;
}

function frameProcessKeyOf(frame: FrameDocumentInfo): string {
  return frameProcessIdentityKey({ tabId: frame.handle.tabId, processKey: frame.processKey });
}

function targetNodeKey(processIdentity: string, nodeId: string): string {
  return `${processIdentity}:${nodeId}`;
}

function targetBackendKey(processIdentity: string, backendNodeId: number): string {
  return `${processIdentity}:${backendNodeId}`;
}

function frameList<T extends FrameOwnedAxNode>(
  graph: Pick<FrameDocumentGraph, "rootFrameId" | "frames"> | null,
  batches: FrameAxBatch<T>[],
): FrameDocumentInfo[] {
  const frames = new Map<string, FrameDocumentInfo>();
  for (const frame of graph?.frames ?? []) frames.set(frame.frameId, frame);
  for (const batch of batches) {
    if (!frames.has(batch.frame.frameId)) frames.set(batch.frame.frameId, batch.frame);
  }
  return [...frames.values()];
}

export async function buildFrameDocuments<T extends FrameOwnedAxNode>(
  graph: Pick<FrameDocumentGraph, "rootFrameId" | "frames"> | null,
  batches: FrameAxBatch<T>[],
  captured: FrameDomInput,
  signal?: AbortSignal,
  unresolved?: (frame: FrameDocumentInfo) => void,
): Promise<FrameDocument<T>[]> {
  const checkpoint = createCaptureCheckpoint(signal);
  let work = 0;
  const frames = frameList(graph, batches);
  const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));
  const rootFrameId = graph?.rootFrameId ?? captured.rootFrameId ?? frames[0]?.frameId;
  const domNodesForFrame = (frameId: string): CapturedNode[] =>
    captured.frameNodes?.get(frameId) ?? (frameId === rootFrameId ? captured.nodes : []);
  // A single target, document and batch have only one possible owner.
  // Prove the IDs and explicit claims first. Ambiguity still needs the full
  // ownership walk below, including its diagnostics and tie breaking.
  if (
    frames.length === 1 &&
    batches.length === 1 &&
    frameProcessKeyOf(frames[0]) === frameProcessKeyOf(batches[0].frame)
  ) {
    const frame = frames[0];
    const nodes = batches[0].nodes;
    const ids = new Set<string>();
    for (const node of nodes) {
      if (work++ % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      if (node.frameId && node.frameId !== frame.frameId) break;
      ids.add(node.nodeId);
    }
    if (ids.size === nodes.length) {
      const axNodes: T[] = [];
      for (const node of nodes) {
        if (work++ % 256 === 0) {
          const pending = checkpoint();
          if (pending) await pending;
        }
        const owned = { ...node, frameId: frame.frameId };
        if (node.parentId && !ids.has(node.parentId)) owned.parentId = undefined;
        if (node.childIds?.some((id) => !ids.has(id)))
          owned.childIds = node.childIds.filter((id) => ids.has(id));
        axNodes.push(owned);
      }
      return [
        {
          ...frame,
          contextScopeId: frame.frameId,
          axNodes,
          domNodes: domNodesForFrame(frame.frameId),
          excludedBackendNodeIds: captured.frameExcludedBackendNodeIds?.get(frame.frameId),
        },
      ];
    }
  }
  const backendOwner = new Map<string, string>();
  for (const frame of frames) {
    const processIdentity = frameProcessKeyOf(frame);
    for (const node of domNodesForFrame(frame.frameId)) {
      if (work++ % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      backendOwner.set(targetBackendKey(processIdentity, node.backendNodeId), frame.frameId);
    }
  }

  const candidates = new Map<string, OwnedCandidate<T>>();
  for (const batch of batches) {
    const batchProcessIdentity = frameProcessKeyOf(batch.frame);
    const nodeById = new Map<string, T>();
    for (const node of batch.nodes) {
      if (work++ % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      nodeById.set(node.nodeId, node);
    }
    let reported = false;
    const ownershipByNodeId = new Map<string, Ownership>();
    for (const node of batch.nodes) {
      const path: T[] = [];
      const visiting = new Set<string>();
      let current: T | undefined = node;
      let ownership: Ownership = { frameId: batch.frame.frameId, strength: 1 };
      while (current) {
        if (work++ % 256 === 0) {
          const pending = checkpoint();
          if (pending) await pending;
        }
        const cached = ownershipByNodeId.get(current.nodeId);
        if (cached) {
          ownership = cached;
          break;
        }
        if (visiting.has(current.nodeId)) break;
        visiting.add(current.nodeId);
        if (current.frameId) {
          const frame = frameById.get(current.frameId);
          // An explicit contradiction must not fall through to a guessed owner.
          if (!frame || frameProcessKeyOf(frame) !== batchProcessIdentity) {
            if (!reported) {
              unresolved?.(batch.frame);
              reported = true;
            }
            ownership = { frameId: "", strength: 0 };
            break;
          }
          ownership = { frameId: frame.frameId, strength: 4 };
          ownershipByNodeId.set(current.nodeId, ownership);
          break;
        }
        const frameId =
          typeof current.backendDOMNodeId === "number"
            ? backendOwner.get(targetBackendKey(batchProcessIdentity, current.backendDOMNodeId))
            : undefined;
        if (frameId) {
          ownership = { frameId, strength: 3 };
          ownershipByNodeId.set(current.nodeId, ownership);
          break;
        }
        path.push(current);
        current = current.parentId ? nodeById.get(current.parentId) : undefined;
      }
      for (let i = path.length - 1; i >= 0; i--) {
        if (work++ % 256 === 0) {
          const pending = checkpoint();
          if (pending) await pending;
        }
        ownership = { frameId: ownership.frameId, strength: Math.min(2, ownership.strength) };
        ownershipByNodeId.set(path[i].nodeId, ownership);
      }
      if (!ownershipByNodeId.has(node.nodeId)) ownershipByNodeId.set(node.nodeId, ownership);
      if (!ownership.frameId) continue;
      const key = targetNodeKey(batchProcessIdentity, node.nodeId);
      const existing = candidates.get(key);
      if (!existing || ownership.strength > existing.ownership.strength) {
        candidates.set(key, { node, processIdentity: batchProcessIdentity, ownership });
      }
    }
  }

  const ownershipByTargetNode = new Map(
    [...candidates].map(([key, candidate]) => [key, candidate.ownership.frameId]),
  );
  const axNodesByFrame = new Map<string, T[]>();
  for (const candidate of candidates.values()) {
    if (work++ % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    const { node, processIdentity, ownership } = candidate;
    const parentFrameId = node.parentId
      ? ownershipByTargetNode.get(targetNodeKey(processIdentity, node.parentId))
      : undefined;
    const childIds = node.childIds?.filter(
      (childId) =>
        ownershipByTargetNode.get(targetNodeKey(processIdentity, childId)) === ownership.frameId,
    );
    const ownedNode = {
      ...node,
      frameId: ownership.frameId,
      ...(parentFrameId === ownership.frameId
        ? { parentId: node.parentId }
        : { parentId: undefined }),
      ...(childIds ? { childIds } : {}),
    };
    const nodes = axNodesByFrame.get(ownership.frameId) ?? [];
    nodes.push(ownedNode);
    axNodesByFrame.set(ownership.frameId, nodes);
  }

  return frames.map((frame) => ({
    ...frame,
    contextScopeId: frame.frameId,
    axNodes: axNodesByFrame.get(frame.frameId) ?? [],
    domNodes: domNodesForFrame(frame.frameId),
    excludedBackendNodeIds: captured.frameExcludedBackendNodeIds?.get(frame.frameId),
  }));
}

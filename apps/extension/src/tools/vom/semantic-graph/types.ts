import type { Viewport, VomNode } from "@browser-skill/vom";
import type { FrameDocumentHandle } from "@/browser-driver/frame-handles";
import type { CapturedNode } from "../capture";

export interface SemanticAxNode {
  nodeId: string;
  frameId?: string;
  parentId?: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  role?: { type: string; value?: string };
  name?: { type: string; value?: string };
  description?: { value?: string };
  value?: { value?: string | number | boolean };
  properties?: Array<{ name?: string; value?: { value?: string | number | boolean } }>;
  childIds?: string[];
}

/** Positive, local to a single graph. Only frame/backend keys cross captures. */
export type SemanticNodeId = number;

export interface SemanticFrame {
  frameId: string;
  loaderId?: string;
  parentFrameId?: string;
  ownerBackendNodeId?: number;
  ownerNodeId?: SemanticNodeId;
  contextScopeId: string;
  handle: FrameDocumentHandle;
  processKey: string;
  url?: string;
  order: number;
}

export interface SemanticGraphNode {
  id: SemanticNodeId;
  frameId: string;
  backendNodeId?: number;
  axNodeId?: string;
  ax?: SemanticAxNode;
  dom?: CapturedNode;
  axParentId?: SemanticNodeId;
  domParentId?: SemanticNodeId;
  sourceOrder: number;
  excluded: boolean;
}

export interface SemanticGraph {
  viewport: Viewport;
  rootFrameId: string;
  frames: Map<string, SemanticFrame>;
  /** Insertion order is frame order, then DOM rows, then unmatched AX nodes. */
  nodes: Map<SemanticNodeId, SemanticGraphNode>;
  nodeByFrameBackend: Map<string, SemanticNodeId>;
}

export interface ResolvedSemanticNode extends SemanticGraphNode {
  /** Uses graph-local IDs until projection assigns the final scene IDs. */
  vom: VomNode;
  roleSource: "ax" | "ax-ignored" | "dom-explicit" | "dom-native" | "none";
}

export interface ResolvedSemanticGraph extends Omit<SemanticGraph, "nodes"> {
  nodes: Map<SemanticNodeId, ResolvedSemanticNode>;
  domChildren: ReadonlyMap<SemanticNodeId, SemanticNodeId[]>;
  axChildren: ReadonlyMap<SemanticNodeId, SemanticNodeId[]>;
}

export type StructureDecision =
  | { kind: "keep"; reason: "semantic" | "frame-owner" }
  | { kind: "inferred-group"; reason: "independent-interaction-branches" }
  | { kind: "transparent"; reason: "wrapper" | "child-document-root" | "ax-ignored" }
  | {
      kind: "excluded";
      reason: "excluded" | "redundant-source" | "non-rendered-dom-fallback";
    };

export interface StructuredSemanticNode extends ResolvedSemanticNode {
  structure: StructureDecision;
  semanticParentId?: SemanticNodeId;
}

export interface StructuredSemanticGraph extends Omit<ResolvedSemanticGraph, "nodes"> {
  nodes: Map<SemanticNodeId, StructuredSemanticNode>;
}

export function frameBackendKey(frameId: string, backendNodeId: number): string {
  return `${frameId}\u0000${backendNodeId}`;
}

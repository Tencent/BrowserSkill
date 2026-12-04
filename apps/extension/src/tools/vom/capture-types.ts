import type { Rect } from "@browser-skill/vom";

export interface CapturedNode {
  backendNodeId: number;
  parentBackendNodeId: number | null;
  frameId?: string;
  /** Owning iframe backend node id; `null` for the top-level document. */
  ownerFrameBackendNodeId?: number | null;
  /** Shadow root type (`"open"`, `"closed"`, `"user-agent"`) reported by Chrome DOMSnapshot for shadow-tree nodes. */
  shadowRootType?: string;
  tag: string;
  attrs: Record<string, string>;
  /** Top-level viewport-relative CSS px, clipped to the owning frame viewport. */
  rect: Rect | null;
  /** Frame-local viewport-relative CSS px before top-level projection. */
  localRect?: Rect | null;
  paintOrder: number;
  /** Parsed integer CSS `z-index` when explicitly set (absent for `auto`). */
  zIndex?: number;
  position: string;
  pointerEvents: string;
  /** True when live styles prove this non-replaced box paints no background or backdrop filter. */
  transparentBackground?: boolean;
  /** True when clipped to <=1px along a collapsed non-root overflow:hidden/clip containing block. */
  clippedOut?: boolean;
  /**
   * computed `cursor`. `cursor: pointer` is the strongest CDP-free signal
   * that a non-semantic element (a `<div>`/`<span>` with a click handler)
   * is actually an interactive control — used by the adapter to surface
   * custom buttons/checkboxes the AX tree drops as `generic`. Optional like
   * `textContent`: the live parser always sets it, hand-built fixtures may not.
   */
  cursor?: string;
  /** Browser-reported clickability, including JavaScript event listeners. */
  clickable?: boolean;
  /**
   * Whether the live DOM snapshot provides a painted, non-hidden box for this
   * node. Semantic resolution uses this only for DOM fallback nodes; AX-backed
   * nodes remain authoritative even when they are outside the viewport.
   */
  rendered?: boolean;
  textContent?: string;
  /** Native form ownership, or raw containment for custom progress widgets;
   * absent when unavailable. Never infer this from the projected semantic tree. */
  inForm?: boolean;
  formState?: "empty" | "filled" | "default";
  formValue?: string;
  /** Live native checked state, independent of the submitted form value. */
  checked?: boolean;
  formDefaultValue?: string;
  formPlaceholder?: string;
}

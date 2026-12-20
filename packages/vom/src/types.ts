/** Viewport-relative layout box, CSS pixels. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export type LayerKind = "page" | "modal" | "mask";

export interface VomSelectOption {
  value: string;
  label: string;
  selected?: boolean;
}

/**
 * CDP-free data slice consumed by packages/vom.
 * The extension joins AX semantics and DOMSnapshot geometry by backendNodeId
 * before constructing these nodes.
 */
export interface VomNode {
  /** Internal render-only visual entry; never a DOM action target. */
  visualKey?: number;
  id: number;
  parentId: number | null;
  backendNodeId?: number;
  frameId?: string;
  contextScopeId?: string;
  /** False for semantic-only nodes that cannot be addressed through CDP. */
  referenceable?: boolean;

  role?: string;
  name?: string;
  value?: string;
  /** Checked state is separate from the control's submitted value. */
  checked?: boolean | "mixed";
  /** Browser accessibility focus, used to protect implicit keyboard recipients. */
  focused?: boolean;
  placeholder?: string;
  /** Native form ownership, or raw DOM form containment for custom widgets.
   * Absence means unknown, never proof that a control is outside a form. */
  inForm?: boolean;
  inputState?: "empty" | "filled" | "default" | "unknown";
  href?: string; // hostname of external link target; omitted for same-origin links
  text?: string;
  nearbyText?: string;
  selectOptions?: VomSelectOption[];
  selectOptionsTruncated?: boolean;
  rowAnchor?: string;

  tag: string;
  rect: Rect | null;
  paintOrder: number;
  /** Parsed integer CSS `z-index` when explicitly set (absent for `auto`). */
  zIndex?: number;
  /** Outermost stacking-context `z-index` in the document when an ancestor stacking context overrides `zIndex`. */
  rootZIndex?: number;
  position: string;
  pointerEvents: string;
  cursor?: string;
  /** Derived interaction hint; false suppresses an inherited cursor hint. */
  dragHint?: "draggable" | "drag-handle" | "drop-target" | false;
  /** Browser-reported clickability, independent of role and inline attributes. */
  clickable?: boolean;
  /** A row action already represents this passive cell across projection and rendering. */
  rowActionSuppressed?: boolean;
  attrs?: Record<string, string>;
  domParentId?: number | null;
  domAncestorIds?: number[];

  modal?: boolean;
  /** Capture-time hit testing reached content this node would fold, so its box
   * does not block the page. Geometry and layer paint order cannot tell a
   * backdrop from a negative z-index background or a fully clipped drawer. */
  hitThrough?: boolean;
  /** Accessibility/ARIA popup trigger state (`aria-haspopup` / AX `hasPopup`). */
  hasPopup?: boolean;
  /** Accessibility/ARIA expansion state (`aria-expanded` / AX `expanded`). */
  expanded?: boolean;
  sensitive?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  inert?: boolean;
  hasNativeDescendant?: boolean;
  insideNative?: boolean;
}

export interface VisualEntry {
  /** Existing capture geometry/order used only by observation scope filtering. */
  rect?: Rect;
  paintOrder?: number;
  /** Exact retained Canvas node, distinct from the next sibling insertion point. */
  sourceId?: number;
  fallbackContext?: string;
  key: number;
  parentId: number | null;
  beforeId?: number;
  label?: string;
  frameId: string;
}

export interface VomScene {
  visuals?: VisualEntry[];
  viewport: Viewport;
  nodes: VomNode[];
  /** Root document whose paint order defines page-level blocking layers. */
  rootFrameId?: string;
  surfaces?: CondSurface[];
  activeScopeBlocks?: ActiveScopeBlock[];
}

export interface VomOptions {
  maxDepth?: number;
  maxTokens?: number;
  /** Allocate names from a caller-owned identity store, before measuring row tokens. */
  allocateRef?: (node: VomNode) => string;
  /**
   * When true, form values are rendered as masks instead of literal values.
   */
  redactValues?: boolean;
  /**
   * Experimental: filter refs that are geometrically blocked by foreground
   * fixed/absolute/sticky regions. Disabled by default and does not alter the
   * public layer header format.
   */
  activeRegionPolicy?: boolean;
}

export interface CondSurface {
  triggerId: number;
  triggerAction: "hover" | "focus" | string;
  subItems: string[];
}

export interface ActiveScopeBlock {
  triggerId: number;
  label: string;
  lines: string[];
}

export interface VomRef {
  ref: string;
  backendNodeId: number;
  frameId?: string;
}

export interface RenderedRef extends VomRef {
  visualKey?: number;
  role?: string;
  name?: string;
  ctx?: string;
  rowAnchor?: string;
  /** Zero-based line index in `VomResult.text`. */
  line: number;
}

export interface VomLineMetadata {
  indent: number;
  kind: "header" | "layer" | "context" | "active-scope" | "notice" | "node";
  ref?: string;
  role?: string;
  /** JSON-escaped inner text of the line's primary quoted name, if present. */
  escapedName?: string;
  /** Start/end character offsets of `escapedName` inside the raw line (excluding surrounding quotes). */
  nameStart?: number;
  nameEnd?: number;
  /** Character offset where post-prefix page content begins on the raw line, if any. */
  contentStart?: number;
  /** True when the line is strictly `role "name"` without `@eN` or trailing annotations. */
  plainNamedNode: boolean;
  /** True when the renderer may cut the line's primary label without appending `…`. */
  silentlyTruncatesLabel: boolean;
}

export interface VomResult {
  text: string;
  refs: RenderedRef[];
  truncated: boolean;
}

export interface BlockingLayer {
  rootId: number;
  kind: Exclude<LayerKind, "page">;
  coverage: number;
  members: Set<number>;
}

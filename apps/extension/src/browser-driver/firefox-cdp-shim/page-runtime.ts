import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { withSyntheticAgentInput } from "@/content/dom-primitives";

/**
 * Per-frame page runtime for the Firefox CDP shim. In the extension this runs
 * as an isolated-world content script; ids are frame-local and the shim maps
 * them to tab-wide backend node ids. Values cross the boundary as JSON.
 */

export type LocalId = number;

export interface WireNodeRef {
  /** Node owned by this frame. */
  local?: LocalId;
  /** Node owned by another (same-origin) frame, addressed by child-index path. */
  foreign?: { frameId: string; path: number[] };
}

export interface WireRemote {
  type: string;
  subtype?: string;
  className?: string;
  description?: string;
  value?: unknown;
  handle?: string;
  node?: WireNodeRef & {
    nodeType: number;
    nodeName: string;
    localName: string;
    attributes?: string[];
  };
  deep?: unknown;
}

export interface WireSnapshotDocument {
  documentURL: string;
  title: string;
  scrollOffsetX: number;
  scrollOffsetY: number;
  contentWidth: number;
  contentHeight: number;
  nodes: {
    parentIndex: number[];
    nodeType: number[];
    nodeName: string[];
    nodeValue: (string | null)[];
    localId: LocalId[];
    attributes: string[][];
    shadowRootType: [number, string][];
    inputValue: [number, string][];
    textValue: [number, string][];
    inputChecked: number[];
    optionSelected: number[];
    isClickable: number[];
    /** Frame owner node index -> child-frame index path from this window. */
    frameOwners: [number, number][];
  };
  layout: {
    nodeIndex: number[];
    styles: string[][];
    bounds: number[][];
    clientRects: number[][];
    paintOrders: number[];
  };
}

export interface WireAxNode {
  id: LocalId | string;
  backend?: LocalId;
  ignored: boolean;
  ignoredReasons?: string[];
  role: string;
  internal?: boolean;
  name?: string;
  description?: string;
  value?: string;
  properties: [string, string | number | boolean][];
  parent?: LocalId | string;
  children: (LocalId | string)[];
}

export interface PageRuntime {
  setFrameMap(map: { path: number[]; frameId: string }[]): void;
  snapshot(computedStyles: string[]): WireSnapshotDocument;
  axTree(): WireAxNode[];
  frameOwner(index: number, frameId?: string): LocalId | undefined;
  documentInfo(): { url: string; readyState: DocumentReadyState; startedAt: number };
  /** Frame id of each `window.frames[i]`, null where the host cannot tell. */
  childFrameIds(): (string | null)[];
  localIdForPath(path: number[]): LocalId | undefined;
  /** `Document` node, so `DOM.getDocument` has something to address. */
  documentId(): LocalId;
  /** `DOM.querySelector` / `querySelectorAll`. `0` means no match. */
  query(local: LocalId, selector: string, all: boolean): LocalId | LocalId[];
  focus(local: LocalId): void;
  scrollIntoView(local: LocalId): void;
  contentQuads(local: LocalId): number[][];
  nodeForLocation(x: number, y: number): LocalId | undefined;
  mouse(event: Record<string, unknown>): void;
  wheel(event: Record<string, unknown>): void;
  drag(event: Record<string, unknown>): void;
  key(event: Record<string, unknown>): void;
  insertText(text: string): void;
  childFrameAtPoint(x: number, y: number): { frameId: string; x: number; y: number } | null;
  focusedChildFrame(): string | null;
  outerHTML(local: LocalId): string | undefined;
  setFileInputFiles(
    local: LocalId,
    files: Array<{ name: string; mimeType: string; bytesBase64: string }>,
  ): void;
  readBlobUrl(
    url: string,
    maxBytes?: number,
  ): Promise<{ bytesBase64: string; mimeType: string; byteLength: number }>;
  /** Test probe: input value, otherwise rendered text. */
  text(selector: string): string | undefined;
  resolve(local: LocalId, group?: string): WireRemote | undefined;
  describe(handleOrLocal: string | LocalId): WireRemote["node"] | undefined;
  evaluate(
    source: string,
    options: {
      group?: string;
      returnByValue?: boolean;
      deep?: boolean;
      maxDepth?: number;
      awaitPromise?: boolean;
    },
  ): Promise<{ result?: WireRemote; exception?: string }>;
  callFunctionOn(
    handle: string,
    source: string,
    args: { value?: unknown; handle?: string }[],
    options: {
      group?: string;
      returnByValue?: boolean;
      deep?: boolean;
      maxDepth?: number;
      awaitPromise?: boolean;
    },
  ): Promise<{ result?: WireRemote; exception?: string }>;
  boxModel(local: LocalId): number[][] | undefined;
  layoutMetrics(): Record<string, number>;
  release(handle: string): void;
  releaseGroup(group: string): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __bskShim: PageRuntime | undefined;
}

export type PageCodeKind = "expression" | "function";

export interface PageRuntimeHost {
  /** Page code comes from the build-time registry; content scripts cannot eval. */
  compile?(source: string, kind: PageCodeKind): ((...args: unknown[]) => unknown) | undefined;
  /** Frame id of a window or iframe element in this tab (`runtime.getFrameId` in the extension). */
  frameIdOf?(target: Window | Element): string | undefined;
}

function transformText(text: string, transform: string): string {
  if (transform === "uppercase") return text.toUpperCase();
  if (transform === "lowercase") return text.toLowerCase();
  if (transform === "capitalize")
    return text.replace(/(^|\s)(\S)/g, (_, s, c) => s + c.toUpperCase());
  return text;
}

const CSS_STRING = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`;
const CSS_CONTENT = new RegExp(
  `^((?:(?:${CSS_STRING})\\s*)+)(?:/\\s*((?:(?:${CSS_STRING})\\s*)*))?$`,
);

function cssStrings(list: string): string {
  return Array.from(list.matchAll(new RegExp(CSS_STRING, "g")), ([s]) =>
    s.slice(1, -1).replace(/\\(.)/g, "$1"),
  ).join("");
}

function pseudoText(el: Element, pseudo: "::before" | "::after"): string {
  const style = getComputedStyle(el, pseudo);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")
    return "";
  const match = CSS_CONTENT.exec(style.content.trim());
  if (!match) return "";
  return cssStrings(match[2] ?? match[1]);
}

function shadowRootOf(el: Element): ShadowRoot | null {
  return (
    (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ??
    el.shadowRoot
  );
}

/**
 * Rendered descendant text that keeps inter-element whitespace, like Chrome's
 * name-from-contents. `flat` walks the flat tree (shadow roots and slots) as
 * Chrome does; otherwise it mirrors dom-accessibility-api's light-DOM walk.
 */
function renderedText(node: Node, flat = true, root = true): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const parent = node.parentElement;
    return parent
      ? transformText(node.nodeValue ?? "", getComputedStyle(parent).textTransform)
      : (node.nodeValue ?? "");
  }
  if (!(node instanceof Element)) return "";
  const style = getComputedStyle(node);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.visibility === "collapse" ||
    node.getAttribute("aria-hidden") === "true" ||
    node.localName === "style" ||
    node.localName === "script"
  )
    return "";
  if (node.localName === "img") return (node as HTMLImageElement).alt;
  if (node.localName === "br" || node.localName === "wbr") return " ";
  const sep = style.display === "inline" ? "" : " ";
  const label = root ? "" : node.getAttribute("aria-label")?.trim();
  if (label) return `${sep}${label}${sep}`;
  const shadow = flat ? shadowRootOf(node) : null;
  const children = shadow
    ? Array.from(shadow.childNodes)
    : node instanceof HTMLSlotElement && node.assignedNodes({ flatten: true }).length
      ? node.assignedNodes({ flatten: true })
      : Array.from(node.childNodes);
  const inner = children.map((child) => renderedText(child, flat, false)).join("");
  if (!flat) return `${sep}${inner}${sep}`;
  const text = `${pseudoText(node, "::before")}${inner}${pseudoText(node, "::after")}`;
  // accname 2I: a descendant without rendered text falls back to its tooltip.
  const title = !root && !text.trim() ? (node.getAttribute("title")?.trim() ?? "") : "";
  return `${sep}${title || text}${sep}`;
}

function accessibleName(el: Element): string {
  const name = computeAccessibleName(el, { computedStyleSupportsPseudoElements: false });
  if (!name) return name;
  const loose = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  if (loose(renderedText(el, false)) !== loose(name)) return name;
  return renderedText(el).replace(/\s+/g, " ").trim();
}

export function installPageRuntime(host: PageRuntimeHost = {}): PageRuntime {
  if (globalThis.__bskShim) return globalThis.__bskShim;

  const ids = new WeakMap<Node, LocalId>();
  const nodes = new Map<LocalId, WeakRef<Node>>();
  let nextId = 1;
  const handles = new Map<string, { value: unknown; group?: string }>();
  let nextHandle = 1;
  let frameMap: { path: number[]; frameId: string }[] = [];

  const idOf = (node: Node): LocalId => {
    let id = ids.get(node);
    if (id === undefined) {
      id = nextId++;
      ids.set(node, id);
      nodes.set(id, new WeakRef(node));
    }
    return id;
  };
  const nodeOf = (id: LocalId): Node | undefined => nodes.get(id)?.deref();
  const markerIds = new WeakMap<Element, LocalId>();
  const markerIdOf = (li: Element): LocalId => {
    let id = markerIds.get(li);
    if (id === undefined) {
      id = nextId++;
      markerIds.set(li, id);
    }
    return id;
  };
  const hasMarker = (el: Element, style = getComputedStyle(el)) =>
    style.display === "list-item" && style.listStyleType !== "none";

  const childrenOf = (node: Node): Node[] => {
    const out: Node[] = [];
    if (node instanceof Element) {
      const root =
        (node as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ??
        node.shadowRoot;
      if (root) out.push(root);
    }
    for (const child of Array.from(node.childNodes)) out.push(child);
    return out;
  };

  const windowFor = (path: number[]): Window | undefined => {
    let w: Window = window;
    for (const i of path) {
      const next = w.frames[i];
      if (!next) return undefined;
      w = next;
    }
    return w;
  };
  const childFramePath = (frame: Element): number[] | undefined => {
    const win = (frame as HTMLIFrameElement).contentWindow;
    if (!win) return undefined;
    for (let i = 0; i < window.frames.length; i++) if (window.frames[i] === win) return [i];
    return undefined;
  };
  const frameIdOfWindow = (win: Window): string | undefined =>
    host.frameIdOf
      ? host.frameIdOf(win)
      : frameMap.find((entry) => windowFor(entry.path) === win)?.frameId;

  const pathOf = (node: Node): number[] => {
    const path: number[] = [];
    let current: Node | null = node;
    while (current && current.nodeType !== Node.DOCUMENT_NODE) {
      const parent: Node | null = current instanceof ShadowRoot ? current.host : current.parentNode;
      if (!parent) break;
      path.unshift(childrenOf(parent).indexOf(current));
      current = parent;
    }
    return path;
  };

  const refOf = (node: Node): WireNodeRef => {
    const view = (node.ownerDocument ?? (node as Document)).defaultView;
    if (!view || view === window) return { local: idOf(node) };
    const frameId = frameIdOfWindow(view);
    return frameId ? { foreign: { frameId, path: pathOf(node) } } : { local: idOf(node) };
  };

  const nodeInfo = (node: Node) => ({
    ...refOf(node),
    nodeType: node.nodeType,
    nodeName: node.nodeName,
    localName: node instanceof Element ? node.localName : "",
    ...(node instanceof Element
      ? { attributes: Array.from(node.attributes).flatMap((attr) => [attr.name, attr.value]) }
      : {}),
  });

  const isNode = (value: unknown): value is Node =>
    !!value &&
    typeof value === "object" &&
    typeof (value as Node).nodeType === "number" &&
    typeof (value as Node).nodeName === "string";

  const deepSerialize = (
    value: unknown,
    depth: number,
    seen: WeakSet<object> = new WeakSet(),
  ): unknown => {
    if (value === null) return { type: "null" };
    if (value === undefined) return { type: "undefined" };
    const t = typeof value;
    if (t === "string" || t === "boolean") return { type: t, value };
    if (t === "number") return { type: "number", value };
    if (isNode(value)) return { type: "node", node: nodeInfo(value) };
    if (Array.isArray(value)) {
      if (depth <= 0 || seen.has(value)) return { type: "array" };
      seen.add(value);
      const serialized = value.map((item) => deepSerialize(item, depth - 1, seen));
      seen.delete(value);
      return { type: "array", value: serialized };
    }
    if (t === "object") {
      const obj = value as object;
      if (depth <= 0 || seen.has(obj)) return { type: "object" };
      seen.add(obj);
      const serialized = Object.entries(obj).map(([k, v]) => [
        k,
        deepSerialize(v, depth - 1, seen),
      ]);
      seen.delete(obj);
      return { type: "object", value: serialized };
    }
    return { type: t };
  };

  const remote = (
    value: unknown,
    options: { group?: string; returnByValue?: boolean; deep?: boolean; maxDepth?: number },
  ): WireRemote => {
    const t = typeof value;
    if (value === undefined) return { type: "undefined" };
    if (value === null) return { type: "object", subtype: "null", value: null };
    if (t !== "object" && t !== "function") return { type: t, value };
    if (options.returnByValue) return { type: "object", value: JSON.parse(JSON.stringify(value)) };
    const handle = `h${nextHandle++}`;
    handles.set(handle, { value, group: options.group });
    if (isNode(value))
      return {
        type: "object",
        subtype: "node",
        className: value.constructor?.name,
        description: value.nodeName.toLowerCase(),
        handle,
        node: nodeInfo(value),
        ...(options.deep ? { deep: deepSerialize(value, 1) } : {}),
      };
    const deepMaxDepth = typeof options.maxDepth === "number" ? options.maxDepth : 16;
    return {
      type: t,
      ...(Array.isArray(value) ? { subtype: "array" } : {}),
      handle,
      ...(options.deep ? { deep: deepSerialize(value, deepMaxDepth) } : {}),
    };
  };

  const settle = async (
    run: () => unknown,
    options: {
      group?: string;
      returnByValue?: boolean;
      deep?: boolean;
      maxDepth?: number;
      awaitPromise?: boolean;
    },
  ) => {
    try {
      let value = run();
      if (options.awaitPromise && value && typeof (value as Promise<unknown>).then === "function")
        value = await value;
      return { result: remote(value, options) };
    } catch (error) {
      return { exception: String((error as Error)?.stack ?? error) };
    }
  };

  // ---- paint layers -------------------------------------------------------
  const createsLayer = (style: CSSStyleDeclaration): boolean =>
    style.position !== "static" ||
    Number(style.opacity) < 1 ||
    style.transform !== "none" ||
    style.filter !== "none" ||
    (style as CSSStyleDeclaration & { isolation?: string }).isolation === "isolate" ||
    style.willChange.includes("transform") ||
    style.contain.includes("paint");
  const stackingContext = (style: CSSStyleDeclaration): boolean =>
    (style.position !== "static" && style.zIndex !== "auto") ||
    style.position === "fixed" ||
    style.position === "sticky" ||
    Number(style.opacity) < 1 ||
    style.transform !== "none" ||
    style.filter !== "none";

  interface Layer {
    element: Element | null;
    z: number;
    order: number;
    stacking: boolean;
    children: Layer[];
  }

  const paintOrderMap = (elements: Element[], styles: Map<Element, CSSStyleDeclaration>) => {
    const root: Layer = { element: null, z: 0, order: 0, stacking: true, children: [] };
    const layerOf = new Map<Element, Layer>();
    let order = 0;
    for (const element of elements) {
      const style = styles.get(element);
      if (!style || !createsLayer(style)) continue;
      let parent: Layer = root;
      for (let a = element.parentElement; a; a = a.parentElement) {
        const candidate = layerOf.get(a);
        if (candidate?.stacking) {
          parent = candidate;
          break;
        }
      }
      if (parent === root) {
        // Non-stacking positioned ancestors still order inside the nearest stacking context.
      }
      const layer: Layer = {
        element,
        z: style.zIndex === "auto" ? 0 : Number(style.zIndex) || 0,
        order: order++,
        stacking: stackingContext(style),
        children: [],
      };
      layerOf.set(element, layer);
      parent.children.push(layer);
    }
    const numbering = new Map<Layer, number>();
    let next = 1;
    const walk = (layer: Layer) => {
      const sorted = [...layer.children].sort((a, b) => a.z - b.z || a.order - b.order);
      for (const child of sorted.filter((c) => c.z < 0)) walk(child);
      numbering.set(layer, next++);
      for (const child of sorted.filter((c) => c.z >= 0)) walk(child);
    };
    walk(root);
    return (element: Element | null): number => {
      for (let a = element; a; a = a.parentElement) {
        const layer = layerOf.get(a);
        if (layer) return numbering.get(layer) ?? 1;
      }
      return numbering.get(root) ?? 1;
    };
  };

  // ---- snapshot -----------------------------------------------------------
  const NATIVE_CLICKABLE =
    "a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,label,[onclick],[onmousedown],[onmouseup],[onpointerdown],[onpointerup]";

  const snapshot = (computedStyles: string[]): WireSnapshotDocument => {
    const doc: WireSnapshotDocument = {
      documentURL: location.href,
      title: document.title,
      scrollOffsetX: window.scrollX,
      scrollOffsetY: window.scrollY,
      contentWidth: document.documentElement?.scrollWidth ?? 0,
      contentHeight: document.documentElement?.scrollHeight ?? 0,
      nodes: {
        parentIndex: [],
        nodeType: [],
        nodeName: [],
        nodeValue: [],
        localId: [],
        attributes: [],
        shadowRootType: [],
        inputValue: [],
        textValue: [],
        inputChecked: [],
        optionSelected: [],
        isClickable: [],
        frameOwners: [],
      },
      layout: { nodeIndex: [], styles: [], bounds: [], clientRects: [], paintOrders: [] },
    };
    const sx = window.scrollX;
    const sy = window.scrollY;
    const order: { node: Node; index: number }[] = [];
    const markers: { li: Element; index: number }[] = [];
    const visit = (node: Node, parentIndex: number) => {
      const index = doc.nodes.localId.length;
      const n = doc.nodes;
      n.parentIndex.push(parentIndex);
      n.nodeType.push(node.nodeType);
      n.nodeName.push(node.nodeName);
      n.nodeValue.push(
        node.nodeType === Node.TEXT_NODE || node.nodeType === Node.COMMENT_NODE
          ? (node.nodeValue ?? "")
          : null,
      );
      n.localId.push(idOf(node));
      const attrs: string[] = [];
      if (node instanceof Element) {
        for (const attr of Array.from(node.attributes)) attrs.push(attr.name, attr.value);
        const tag = node.localName;
        if (tag === "input") {
          const input = node as HTMLInputElement;
          n.inputValue.push([index, input.value]);
          if ((input.type === "checkbox" || input.type === "radio") && input.checked)
            n.inputChecked.push(index);
        } else if (tag === "textarea")
          n.textValue.push([index, (node as HTMLTextAreaElement).value]);
        else if (tag === "option" && (node as HTMLOptionElement).selected)
          n.optionSelected.push(index);
        if (node.matches(NATIVE_CLICKABLE)) n.isClickable.push(index);
        if (tag === "iframe" || tag === "frame") {
          const path = childFramePath(node);
          if (path) n.frameOwners.push([index, path[0]!]);
        }
      } else if (node instanceof ShadowRoot) n.shadowRootType.push([index, node.mode]);
      n.attributes.push(attrs);
      order.push({ node, index });
      if (node instanceof Element && node.localName === "li" && hasMarker(node)) {
        const markerIndex = n.localId.length;
        n.parentIndex.push(index);
        n.nodeType.push(Node.ELEMENT_NODE);
        n.nodeName.push("::marker");
        n.nodeValue.push(null);
        n.localId.push(markerIdOf(node));
        n.attributes.push([]);
        markers.push({ li: node, index: markerIndex });
      }
      const isFrameOwner =
        node instanceof Element && (node.localName === "iframe" || node.localName === "frame");
      if (!isFrameOwner) for (const child of childrenOf(node)) visit(child, index);
    };
    visit(document, -1);

    const elements: Element[] = [];
    const styleOf = new Map<Element, CSSStyleDeclaration>();
    for (const { node } of order)
      if (node instanceof Element) {
        const style = getComputedStyle(node);
        styleOf.set(node, style);
        elements.push(node);
      }
    const paintOrder = paintOrderMap(elements, styleOf);
    const styleRow = (element: Element) => {
      const style = styleOf.get(element)!;
      return computedStyles.map((prop) => style.getPropertyValue(prop));
    };
    const range = document.createRange();
    const clipChainByIndex = new Map<number, readonly OverflowClipFrame[]>();
    const clippedIndices = new Set<number>();
    for (const { node, index } of order) {
      const l = doc.layout;
      if (node.nodeType === Node.DOCUMENT_NODE) {
        l.nodeIndex.push(index);
        l.styles.push([]);
        l.bounds.push([0, 0, window.innerWidth, window.innerHeight]);
        l.clientRects.push([]);
        l.paintOrders.push(0);
        clipChainByIndex.set(index, EMPTY_OVERFLOW_CLIP_CHAIN);
        continue;
      }
      const parentIdx = doc.nodes.parentIndex[index] ?? -1;
      const parentChain = clipChainByIndex.get(parentIdx) ?? EMPTY_OVERFLOW_CLIP_CHAIN;
      if (node instanceof Element) {
        const style = styleOf.get(node)!;
        if (style.display === "none") continue;
        if (style.display === "contents") {
          clipChainByIndex.set(index, parentChain);
          continue;
        }
        const hasLayoutRect = node.getClientRects().length > 0;
        if (!hasLayoutRect && node !== document.documentElement) {
          clipChainByIndex.set(index, parentChain);
          continue;
        }
        const r = node.getBoundingClientRect();
        const tag = node.localName;
        const zeroClipped =
          tag !== "option" &&
          tag !== "optgroup" &&
          isZeroVisibleAreaByOverflowClip(node, style, r, hasLayoutRect, parentChain);
        if (zeroClipped) clippedIndices.add(index);
        l.nodeIndex.push(index);
        l.styles.push(styleRow(node));
        l.bounds.push(
          zeroClipped ? [r.x + sx, r.y + sy, 0, 0] : [r.x + sx, r.y + sy, r.width, r.height],
        );
        l.clientRects.push(
          node instanceof HTMLElement
            ? [node.clientLeft, node.clientTop, node.clientWidth, node.clientHeight]
            : [],
        );
        l.paintOrders.push(paintOrder(node));
        const nextFrame = buildOverflowClipFrame(node, style, r, hasLayoutRect);
        clipChainByIndex.set(index, nextFrame ? [...parentChain, nextFrame] : parentChain);
        continue;
      }
      if (node.nodeType === Node.TEXT_NODE && node.parentElement && node.nodeValue?.trim()) {
        if (clippedIndices.has(parentIdx)) continue;
        const parent = node.parentElement;
        const style = styleOf.get(parent);
        if (!style || style.display === "none") continue;
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        if (!rects.length) continue;
        const r = range.getBoundingClientRect();
        l.nodeIndex.push(index);
        l.styles.push(styleRow(parent));
        l.bounds.push([r.x + sx, r.y + sy, r.width, r.height]);
        l.clientRects.push([]);
        l.paintOrders.push(paintOrder(parent));
      } else {
        clipChainByIndex.set(index, parentChain);
      }
    }
    for (const { li, index } of markers) {
      // ::marker geometry is not script-visible; approximate an outside marker box.
      const r = li.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const lineHeight = Number.parseFloat(styleOf.get(li)?.lineHeight ?? "") || r.height;
      doc.layout.nodeIndex.push(index);
      doc.layout.styles.push(styleRow(li));
      doc.layout.bounds.push([r.x + sx - 16, r.y + sy, 8, Math.min(lineHeight, r.height)]);
      doc.layout.clientRects.push([]);
      doc.layout.paintOrders.push(paintOrder(li));
    }
    return doc;
  };

  // ---- overflow visibility clipping ---------------------------------------
  interface OverflowClipFrame {
    rect: DOMRect;
    clipsX: boolean;
    clipsY: boolean;
    isContainingBlock: boolean;
    isFixedContainingBlock: boolean;
  }

  const EMPTY_OVERFLOW_CLIP_CHAIN: readonly OverflowClipFrame[] = [];

  const isOverflowClipValue = (value: string): boolean => value === "hidden" || value === "clip";

  const establishesFixedContainingBlock = (style: CSSStyleDeclaration): boolean => {
    const transform = style.transform;
    if (transform && transform !== "none") return true;
    const filter = style.filter;
    if (filter && filter !== "none") return true;
    const perspective = style.perspective;
    if (perspective && perspective !== "none") return true;
    const backdrop = (style as CSSStyleDeclaration & { backdropFilter?: string }).backdropFilter;
    if (backdrop && backdrop !== "none") return true;
    const contain = (style as CSSStyleDeclaration & { contain?: string }).contain ?? "";
    if (/\b(paint|layout|strict|content)\b/.test(contain)) return true;
    const willChange = style.willChange ?? "";
    if (/\b(transform|filter|perspective)\b/.test(willChange)) return true;
    return false;
  };

  const buildOverflowClipFrame = (
    el: Element,
    style: CSSStyleDeclaration,
    rect: DOMRect,
    hasLayoutRect: boolean,
  ): OverflowClipFrame | null => {
    if (
      !hasLayoutRect ||
      style.display === "contents" ||
      el === document.documentElement ||
      el === document.body ||
      el.localName === "select"
    ) {
      return null;
    }
    const clipsX = isOverflowClipValue(style.overflowX || style.overflow);
    const clipsY = isOverflowClipValue(style.overflowY || style.overflow);
    const isFixedContainingBlock = establishesFixedContainingBlock(style);
    const isContainingBlock = isFixedContainingBlock || style.position !== "static";
    if (!clipsX && !clipsY && !isContainingBlock) return null;
    return { rect, clipsX, clipsY, isContainingBlock, isFixedContainingBlock };
  };

  /**
   * Returns `true` when `el` has zero visible area due to its own or an
   * applicable non-scrollable (`overflow: hidden | clip`) ancestor's clipping
   * box under CSS containing-block rules.
   */
  const isZeroVisibleAreaByOverflowClip = (
    el: Element,
    style: CSSStyleDeclaration,
    rect: DOMRect,
    hasLayoutRect: boolean,
    ancestors: readonly OverflowClipFrame[],
  ): boolean => {
    if (!hasLayoutRect || style.display === "contents") return false;
    if (el === document.documentElement || el === document.body) return false;
    const ownClipsX = isOverflowClipValue(style.overflowX || style.overflow);
    const ownClipsY = isOverflowClipValue(style.overflowY || style.overflow);
    if ((ownClipsX && rect.width <= 0) || (ownClipsY && rect.height <= 0)) {
      return true;
    }
    if (ancestors.length === 0) return false;

    const pos = style.position;
    let clipStartIndex = ancestors.length - 1;
    if (pos === "fixed") {
      clipStartIndex = -1;
      for (let i = ancestors.length - 1; i >= 0; i--) {
        if (ancestors[i]!.isFixedContainingBlock) {
          clipStartIndex = i;
          break;
        }
      }
      if (clipStartIndex < 0) return false;
    } else if (pos === "absolute") {
      clipStartIndex = -1;
      for (let i = ancestors.length - 1; i >= 0; i--) {
        if (ancestors[i]!.isContainingBlock) {
          clipStartIndex = i;
          break;
        }
      }
      if (clipStartIndex < 0) return false;
    }

    let left = rect.left;
    let right = rect.right;
    let top = rect.top;
    let bottom = rect.bottom;
    for (let i = clipStartIndex; i >= 0; i--) {
      const frame = ancestors[i]!;
      if (frame.clipsX) {
        if (frame.rect.width <= 0) return true;
        if (rect.width > 0) {
          left = Math.max(left, frame.rect.left);
          right = Math.min(right, frame.rect.right);
          if (right <= left) return true;
        } else if (rect.right < frame.rect.left || rect.left > frame.rect.right) {
          return true;
        }
      }
      if (frame.clipsY) {
        if (frame.rect.height <= 0) return true;
        if (rect.height > 0) {
          top = Math.max(top, frame.rect.top);
          bottom = Math.min(bottom, frame.rect.bottom);
          if (bottom <= top) return true;
        } else if (rect.bottom < frame.rect.top || rect.top > frame.rect.bottom) {
          return true;
        }
      }
    }
    return false;
  };

  // ---- accessibility ------------------------------------------------------
  const INPUT_ROLES: Record<string, string> = {
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    range: "slider",
    number: "spinbutton",
    search: "searchbox",
    email: "textbox",
    tel: "textbox",
    text: "textbox",
    url: "textbox",
    password: "textbox",
    color: "ColorWell",
    date: "Date",
    "datetime-local": "DateTime",
    file: "button",
  };
  const TAG_ROLES: Record<string, string> = {
    article: "article",
    aside: "complementary",
    blockquote: "blockquote",
    button: "button",
    caption: "caption",
    code: "code",
    dd: "definition",
    del: "deletion",
    details: "group",
    dialog: "dialog",
    dl: "DescriptionList",
    dt: "term",
    em: "emphasis",
    fieldset: "group",
    figure: "figure",
    form: "form",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
    hr: "separator",
    iframe: "Iframe",
    frame: "Iframe",
    ins: "insertion",
    label: "LabelText",
    legend: "Legend",
    li: "listitem",
    main: "main",
    mark: "mark",
    menu: "list",
    meter: "meter",
    nav: "navigation",
    ol: "list",
    optgroup: "group",
    option: "option",
    output: "status",
    p: "paragraph",
    progress: "progressbar",
    strong: "strong",
    sub: "subscript",
    summary: "DisclosureTriangle",
    sup: "superscript",
    table: "table",
    tbody: "none",
    td: "cell",
    textarea: "textbox",
    tfoot: "rowgroup",
    th: "columnheader",
    thead: "rowgroup",
    time: "time",
    tr: "row",
    ul: "list",
    video: "Video",
    audio: "Audio",
    canvas: "Canvas",
    br: "LineBreak",
    abbr: "Abbr",
  };
  const INTERNAL_ROLES = new Set([
    "RootWebArea",
    "StaticText",
    "LabelText",
    "Legend",
    "ListMarker",
    "DisclosureTriangle",
    "Iframe",
    "MenuListPopup",
    "Caption",
    "DescriptionList",
    "Video",
    "Audio",
    "Canvas",
    "LineBreak",
    "Abbr",
    "ColorWell",
    "Date",
    "DateTime",
  ]);
  const SECTIONING = "article,aside,main,nav,section";

  const implicitRole = (el: Element): string => {
    const tag = el.localName;
    if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "img") return el.getAttribute("alt") === "" ? "none" : "image";
    if (tag === "svg") return "image";
    if (tag === "input") {
      const input = el as HTMLInputElement;
      if (input.list) return "combobox";
      return INPUT_ROLES[input.type] ?? "textbox";
    }
    if (tag === "select") {
      const select = el as HTMLSelectElement;
      return select.multiple || select.size > 1 ? "listbox" : "combobox";
    }
    if (tag === "th") {
      const scope = el.getAttribute("scope")?.toLowerCase();
      if (scope === "row" || scope === "rowgroup") return "rowheader";
      if (scope === "col" || scope === "colgroup" || el.closest("thead")) return "columnheader";
      return el.parentElement &&
        Array.from(el.parentElement.children).some((c) => c.localName === "td")
        ? "rowheader"
        : "columnheader";
    }
    if (tag === "header") return el.parentElement?.closest(SECTIONING) ? "sectionheader" : "banner";
    if (tag === "footer")
      return el.parentElement?.closest(SECTIONING) ? "sectionfooter" : "contentinfo";
    if (tag === "section")
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")
        ? "region"
        : "generic";
    return TAG_ROLES[tag] ?? "generic";
  };

  const explicitRole = (el: Element): string | undefined =>
    el.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase() || undefined;

  const isFocusable = (el: Element): boolean => {
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.hasAttribute("tabindex")) return (el as HTMLElement).tabIndex >= -1;
    if (
      el.matches(
        "a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[contenteditable=''],[contenteditable=true]",
      )
    )
      return true;
    return false;
  };

  const axTree = (): WireAxNode[] => {
    const out: WireAxNode[] = [];
    const active = document.activeElement;
    const rootId = idOf(document);
    const root: WireAxNode = {
      id: rootId,
      backend: rootId,
      ignored: false,
      role: "RootWebArea",
      internal: true,
      name: document.title,
      properties: [
        ["focusable", true],
        ...((!active || active === document.body ? [["focused", true]] : []) as [
          string,
          boolean,
        ][]),
        ["url", location.href],
      ],
      children: [],
    };
    out.push(root);

    const add = (
      node: Node,
      parent: WireAxNode,
      hiddenByAria: boolean,
      quietText = false,
      clipChain: readonly OverflowClipFrame[] = EMPTY_OVERFLOW_CLIP_CHAIN,
      parentClipped = false,
    ) => {
      if (node instanceof ShadowRoot) {
        for (const child of Array.from(node.childNodes))
          add(child, parent, hiddenByAria, quietText, clipChain, parentClipped);
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        if (parentClipped) return;
        let text = (node.nodeValue ?? "").replace(/\s+/g, " ");
        if (!text.trim()) return;
        const parentEl = node.parentElement;
        const parentStyle = parentEl ? getComputedStyle(parentEl) : undefined;
        if (parentStyle?.visibility === "hidden" || parentStyle?.visibility === "collapse") return;
        if (parentStyle) text = transformText(text, parentStyle.textTransform);
        const id = idOf(node);
        const silent = hiddenByAria || quietText;
        const entry: WireAxNode = {
          id,
          backend: id,
          ignored: silent,
          ...(silent
            ? { ignoredReasons: [hiddenByAria ? "ariaHiddenSubtree" : "presentationalRole"] }
            : {}),
          role: silent ? "none" : "StaticText",
          internal: !silent,
          ...(silent ? {} : { name: text }),
          properties: [],
          parent: parent.id,
          children: [],
        };
        parent.children.push(id);
        out.push(entry);
        return;
      }
      if (!(node instanceof Element)) return;
      const el = node;
      const tag = el.localName;
      if (
        ["script", "style", "template", "noscript", "head", "meta", "link", "title"].includes(tag)
      )
        return;
      if (tag === "input" && (el as HTMLInputElement).type === "hidden") return;
      const style = getComputedStyle(el);
      if (style.display === "none") return;
      // Covers closed <details> content and content-visibility:hidden subtrees.
      if (style.display !== "contents" && el.checkVisibility && !el.checkVisibility()) return;
      const hasLayoutRect = style.display !== "contents" && el.getClientRects().length > 0;
      const rect = hasLayoutRect ? el.getBoundingClientRect() : null;
      const clippedByOverflow =
        tag !== "option" &&
        tag !== "optgroup" &&
        rect !== null &&
        isZeroVisibleAreaByOverflowClip(el, style, rect, hasLayoutRect, clipChain);
      const nextFrame =
        rect !== null ? buildOverflowClipFrame(el, style, rect, hasLayoutRect) : null;
      const nextClipChain = nextFrame ? [...clipChain, nextFrame] : clipChain;
      const ariaHidden = hiddenByAria || el.getAttribute("aria-hidden") === "true";
      const labelForToggle =
        tag === "label" &&
        ["checkbox", "radio"].includes(
          ((el as HTMLLabelElement).control as HTMLInputElement | null)?.type ?? "",
        );
      const id = idOf(el);
      let role = explicitRole(el) ?? implicitRole(el);
      const presentational = role === "none" || role === "presentation";
      const focusable = isFocusable(el);
      let ignored = false;
      let reason: string | undefined;
      if (ariaHidden) {
        ignored = true;
        reason = "ariaHiddenSubtree";
      } else if (style.visibility === "hidden" || style.visibility === "collapse") {
        ignored = true;
        reason = "hiddenByCSS";
      } else if (clippedByOverflow) {
        ignored = true;
        reason = "hiddenByCSS";
      } else if (presentational && !focusable) {
        ignored = true;
        reason = "presentationalRole";
      } else if (labelForToggle) {
        ignored = true;
        reason = "labelFor";
      } else if (tag === "html" || tag === "body") {
        ignored = true;
        reason = "uninteresting";
      } else if (
        role === "generic" &&
        !focusable &&
        !el.hasAttribute("onclick") &&
        !el.hasAttribute("aria-label") &&
        !el.hasAttribute("aria-labelledby") &&
        !Array.from(el.childNodes).some((c) => c.nodeType === Node.TEXT_NODE && c.nodeValue?.trim())
      ) {
        ignored = true;
        reason = "uninteresting";
      }
      if (ignored) role = "none";
      const properties: [string, string | number | boolean][] = [];
      let name: string | undefined;
      let description: string | undefined;
      let value: string | undefined;
      if (!ignored) {
        try {
          name = accessibleName(el);
          description = computeAccessibleDescription(el) || undefined;
        } catch {
          name = "";
        }
        if (focusable) properties.push(["focusable", true]);
        if (active === el && el !== document.body) properties.push(["focused", true]);
        if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true")
          properties.push(["disabled", true]);
        if (role === "heading") {
          const level = Number(el.getAttribute("aria-level")) || Number(tag.slice(1)) || 2;
          properties.push(["level", level]);
        }
        if (role === "link" && (el as HTMLAnchorElement).href)
          properties.push(["url", (el as HTMLAnchorElement).href]);
        if (role === "image" && (el as HTMLImageElement).src)
          properties.push(["url", (el as HTMLImageElement).src]);
        if (tag === "input") {
          const input = el as HTMLInputElement;
          if (input.type === "checkbox" || input.type === "radio")
            properties.push(["checked", input.indeterminate ? "mixed" : String(input.checked)]);
          else if (role === "textbox" || role === "searchbox" || role === "combobox") {
            value = input.value;
            properties.push(["editable", "plaintext"], ["settable", true]);
            if (input.readOnly) properties.push(["readonly", true]);
            if (input.required) properties.push(["required", true]);
          }
          if (input.type) properties.push(["inputType", input.type]);
        } else if (tag === "textarea") {
          const area = el as HTMLTextAreaElement;
          value = area.value;
          properties.push(["editable", "plaintext"], ["settable", true], ["multiline", true]);
          if (area.readOnly) properties.push(["readonly", true]);
          if (area.required) properties.push(["required", true]);
        } else if (tag === "select" && role === "combobox") {
          const select = el as HTMLSelectElement;
          value = select.selectedOptions[0]?.text ?? "";
          properties.push(["hasPopup", "menu"], ["expanded", false]);
        } else if (tag === "option") {
          properties.push(["selected", (el as HTMLOptionElement).selected]);
        } else if (tag === "summary") {
          properties.push(["expanded", !!(el.parentElement as HTMLDetailsElement | null)?.open]);
        } else if (tag === "dialog") {
          if (el.matches(":modal")) properties.push(["modal", true]);
        }
        if (
          tag !== "input" &&
          tag !== "textarea" &&
          (el as HTMLElement).isContentEditable &&
          !el.parentElement?.isContentEditable
        ) {
          value = (el as HTMLElement).innerText;
          properties.push(["editable", "richtext"]);
        }
        // Chrome does not name rows from their contents.
        if (role === "row" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby"))
          name = "";
        if (role === "combobox" && tag !== "select" && !el.hasAttribute("aria-haspopup"))
          properties.push(["hasPopup", "listbox"]);
        const ariaChecked = el.getAttribute("aria-checked");
        if (ariaChecked && tag !== "input") properties.push(["checked", ariaChecked]);
        const ariaExpanded = el.getAttribute("aria-expanded");
        if (ariaExpanded) properties.push(["expanded", ariaExpanded === "true"]);
        const ariaPopup = el.getAttribute("aria-haspopup");
        if (ariaPopup && ariaPopup !== "false")
          properties.push(["hasPopup", ariaPopup === "true" ? "menu" : ariaPopup]);
        if (el.getAttribute("aria-modal") === "true") properties.push(["modal", true]);
        const ariaSelected = el.getAttribute("aria-selected");
        if (ariaSelected) properties.push(["selected", ariaSelected === "true"]);
        const ariaControls = el.getAttribute("aria-controls");
        if (ariaControls) properties.push(["controls", ariaControls]);
      }
      const entry: WireAxNode = {
        id,
        backend: id,
        ignored,
        ...(reason ? { ignoredReasons: [reason] } : {}),
        role,
        internal: INTERNAL_ROLES.has(role),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(value !== undefined ? { value } : {}),
        properties,
        parent: parent.id,
        children: [],
      };
      parent.children.push(id);
      out.push(entry);
      if (!ignored && tag === "li" && hasMarker(el, style)) {
        const markerId = markerIdOf(el);
        entry.children.unshift(markerId);
        out.push({
          id: markerId,
          backend: markerId,
          ignored: false,
          role: "ListMarker",
          internal: true,
          name:
            style.listStyleType === "decimal"
              ? `${Array.from(el.parentElement?.children ?? []).indexOf(el) + 1}. `
              : "• ",
          properties: [],
          parent: id,
          children: [],
        });
      }
      if (tag === "select" && role === "combobox") {
        const popupId = `p${id}`;
        entry.children.push(popupId);
        const popup: WireAxNode = {
          id: popupId,
          ignored: false,
          role: "MenuListPopup",
          internal: true,
          properties: [],
          parent: id,
          children: [],
        };
        out.push(popup);
        for (const option of Array.from((el as HTMLSelectElement).options))
          add(option, popup, ariaHidden, false, nextClipChain, clippedByOverflow);
        return;
      }
      const quiet = quietText || labelForToggle;
      if (tag === "iframe" || tag === "frame") return;
      const shadow =
        (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ??
        el.shadowRoot;
      if (shadow) {
        for (const child of Array.from(shadow.childNodes)) {
          if (child instanceof HTMLSlotElement) {
            const assigned = child.assignedNodes({ flatten: true });
            for (const a of assigned.length ? assigned : Array.from(child.childNodes))
              add(a, entry, ariaHidden, quiet, nextClipChain, clippedByOverflow);
          } else add(child, entry, ariaHidden, quiet, nextClipChain, clippedByOverflow);
        }
        return;
      }
      if (el instanceof HTMLSlotElement) {
        const assigned = el.assignedNodes({ flatten: true });
        for (const a of assigned.length ? assigned : Array.from(el.childNodes))
          add(a, entry, ariaHidden, quiet, nextClipChain, clippedByOverflow);
        return;
      }
      for (const child of Array.from(el.childNodes))
        add(child, entry, ariaHidden, quiet, nextClipChain, clippedByOverflow);
    };
    const html = document.documentElement;
    const modal = html?.querySelector(":modal");
    if (html && modal) {
      // Chrome prunes everything but the active modal dialog under an ignored <html>.
      const htmlId = idOf(html);
      const holder: WireAxNode = {
        id: htmlId,
        backend: htmlId,
        ignored: true,
        ignoredReasons: ["activeModalDialog"],
        role: "none",
        properties: [],
        parent: root.id,
        children: [],
      };
      root.children.push(htmlId);
      out.push(holder);
      add(modal, holder, false);
    } else if (html) add(html, root, false);
    return out;
  };

  const lookupHandle = (handle: string): unknown => {
    if (!handles.has(handle)) throw new Error(`Could not find object with given id: ${handle}`);
    return handles.get(handle)!.value;
  };
  const compile = (source: string, kind: PageCodeKind) => {
    const fn = host.compile?.(source, kind);
    if (!fn) throw new Error(`Unregistered page code (${kind}): ${source.slice(0, 80)}`);
    return fn;
  };

  // Synthetic input. Untrusted events do not run browser default actions, so link
  // navigation and form submission are performed when the page does not cancel them.
  let pointerTarget: Element | null = null;
  let pointerButtons = 0;
  let activeHtml5Drag: {
    source: Element;
    dataTransfer: DataTransfer | null;
    over: Element | null;
    started: boolean;
    startX: number;
    startY: number;
  } | null = null;
  const createPageDataTransfer = (): DataTransfer => {
    const pageWin = (
      window as Window & { wrappedJSObject?: Window & { DataTransfer?: typeof DataTransfer } }
    ).wrappedJSObject;
    if (pageWin?.DataTransfer) {
      try {
        return new pageWin.DataTransfer();
      } catch {
        // Fall back to isolated-world DataTransfer.
      }
    }
    return new DataTransfer();
  };
  const dispatchHtml5DragEvent = (
    el: Element,
    eventType: string,
    x: number,
    y: number,
    dt: DataTransfer,
  ): boolean => {
    const pageWin = (
      window as Window & { wrappedJSObject?: Window & { DragEvent?: typeof DragEvent } }
    ).wrappedJSObject;
    const cloneIntoFn = (
      globalThis as unknown as {
        cloneInto?: <T>(obj: T, targetScope: object, opts?: { cloneFunctions?: boolean }) => T;
      }
    ).cloneInto;
    if (pageWin?.DragEvent && typeof cloneIntoFn === "function") {
      try {
        const pageInit = cloneIntoFn(
          { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y },
          pageWin,
        ) as DragEventInit;
        pageInit.dataTransfer = dt;
        const pageTarget = (el as Element & { wrappedJSObject?: Element }).wrappedJSObject ?? el;
        return pageTarget.dispatchEvent(new pageWin.DragEvent(eventType, pageInit));
      } catch {
        // Fall back to isolated-world DragEvent.
      }
    }
    return el.dispatchEvent(
      new DragEvent(eventType, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        dataTransfer: dt,
      }),
    );
  };
  const modifierState = (bit: number) => ({
    altKey: (bit & 1) !== 0,
    ctrlKey: (bit & 2) !== 0,
    metaKey: (bit & 4) !== 0,
    shiftKey: (bit & 8) !== 0,
  });
  const buttonCode = (button: unknown) => (button === "right" ? 2 : button === "middle" ? 1 : 0);
  const ancestors = (el: Element | null): Element[] => {
    const chain: Element[] = [];
    for (let node = el; node; node = node.parentElement) chain.push(node);
    return chain;
  };
  const deepElementFromPoint = (vx: number, vy: number): Element | null => {
    let el = document.elementFromPoint(vx, vy);
    while (el) {
      const sr = shadowRootOf(el);
      if (!sr) break;
      const inner = sr.elementFromPoint(vx, vy);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const elementAt = (x: number, y: number) =>
    deepElementFromPoint(x, y) ?? document.documentElement;
  const activeElementDeep = (): Element | null => {
    let el = document.activeElement;
    while (el) {
      const sr = shadowRootOf(el);
      if (!sr?.activeElement || sr.activeElement === el) break;
      el = sr.activeElement;
    }
    return el;
  };
  const focusInitialValues = new WeakMap<Element, string>();
  const dispatchSyntheticBlurIfNeeded = (el: Element, relatedTarget: EventTarget | null) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const prev = focusInitialValues.get(el);
      if (prev !== undefined && prev !== el.value) {
        focusInitialValues.set(el, el.value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    el.dispatchEvent(new FocusEvent("blur", { bubbles: false, relatedTarget }));
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true, relatedTarget }));
  };
  const typeText = (text: string) => {
    const target = activeElementDeep();
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      if (target.readOnly || target.disabled) return;
      let start = target.value.length;
      let end = start;
      try {
        start = target.selectionStart ?? target.value.length;
        end = target.selectionEnd ?? start;
      } catch {
        // Input types like date/number/email may disallow selectionStart/selectionEnd.
      }
      const before = target.value.slice(0, start);
      const after = target.value.slice(end);
      const maxLen = target.maxLength;
      const inserted =
        typeof maxLen === "number" && maxLen >= 0
          ? text.slice(0, Math.max(0, maxLen - (before.length + after.length)))
          : text;
      const beforeInput = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        composed: true,
        data: inserted,
        inputType: "insertText",
      });
      if (!target.dispatchEvent(beforeInput)) return;
      const proto =
        target instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const next = before + inserted + after;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(target, next);
      const caret = start + inserted.length;
      try {
        target.setSelectionRange(caret, caret);
      } catch {
        // Ignore InvalidStateError on input types that do not support selection ranges.
      }
      target.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: false,
          composed: true,
          data: inserted,
          inputType: "insertText",
        }),
      );
      return;
    }
    if (target instanceof HTMLElement && target.isContentEditable)
      document.execCommand("insertText", false, text);
  };

  const defaultActivation = (target: Element, event: Event) => {
    if (event.defaultPrevented) return;
    const link = target.closest("a[href]");
    if (link instanceof HTMLAnchorElement) {
      const href = link.getAttribute("href");
      if (href && !href.startsWith("javascript:")) {
        if (link.hasAttribute("download")) {
          // Trigger native download without navigating the controlled tab or
          // dispatching a duplicate click event on page listeners.
          const trigger = document.createElement("a");
          trigger.href = link.href;
          trigger.download = link.download;
          trigger.rel = "noopener";
          trigger.click();
          return;
        }
        if (link.target === "_blank") {
          window.open(link.href, "_blank", "noopener");
        } else {
          location.assign(link.href);
        }
      }
      return;
    }
    if (event instanceof KeyboardEvent && event.key !== "Enter") return;
    const candidate = target.closest("button, input[type='submit']");
    const submitter =
      (candidate instanceof HTMLButtonElement && candidate.type === "submit") ||
      (candidate instanceof HTMLInputElement && candidate.type === "submit")
        ? candidate
        : undefined;
    const form =
      submitter?.form ?? (event instanceof KeyboardEvent ? target.closest("form") : null);
    if (form instanceof HTMLFormElement) form.requestSubmit(submitter);
  };

  const runtime: PageRuntime = {
    setFrameMap(map) {
      frameMap = map;
    },
    snapshot,
    axTree,
    frameOwner(index, frameId) {
      const win = index >= 0 ? window.frames[index] : undefined;
      const matches = (owner: Element): boolean => {
        if (frameId !== undefined && host.frameIdOf) {
          try {
            if (host.frameIdOf(owner) === frameId) return true;
          } catch {
            // Fall back to contentWindow checks below.
          }
          const cw = (owner as HTMLIFrameElement).contentWindow;
          if (cw) {
            try {
              if (host.frameIdOf(cw) === frameId) return true;
            } catch {
              // Ignore cross-origin / detached contentWindow errors.
            }
          }
        }
        return win !== undefined && (owner as HTMLIFrameElement).contentWindow === win;
      };
      for (const owner of Array.from(document.querySelectorAll("iframe,frame")))
        if (matches(owner)) return idOf(owner);
      const searchShadow = (scope: Document | ShadowRoot): Element | undefined => {
        for (const el of Array.from(scope.querySelectorAll("*"))) {
          const sr = shadowRootOf(el);
          if (!sr) continue;
          for (const owner of Array.from(sr.querySelectorAll("iframe,frame")))
            if (matches(owner)) return owner;
          const nested = searchShadow(sr);
          if (nested) return nested;
        }
        return undefined;
      };
      const shadowOwner = searchShadow(document);
      return shadowOwner ? idOf(shadowOwner) : undefined;
    },
    documentId() {
      return idOf(document);
    },
    query(local, selector, all) {
      const node = nodeOf(local);
      const root =
        node && (node.nodeType === Node.DOCUMENT_NODE || node instanceof Element)
          ? (node as Document | Element)
          : undefined;
      if (!root) return all ? [] : 0;
      if (all) return Array.from(root.querySelectorAll(selector)).map(idOf);
      const found = root.querySelector(selector);
      return found ? idOf(found) : 0;
    },
    focus(local) {
      const node = nodeOf(local);
      if (!(node instanceof HTMLElement || node instanceof SVGElement)) {
        throw new Error("Node does not support focus");
      }
      const prev = activeElementDeep();
      let fired = false;
      const mark = () => {
        fired = true;
      };
      node.addEventListener("focus", mark, { once: true });
      try {
        withSyntheticAgentInput(() => {
          node.focus();
          if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
            focusInitialValues.set(node, node.value);
          }
          if (!fired && activeElementDeep() === node) {
            if (prev && prev !== node && prev instanceof Element) {
              dispatchSyntheticBlurIfNeeded(prev, node);
            }
            node.dispatchEvent(
              new FocusEvent("focus", { bubbles: false, relatedTarget: prev ?? null }),
            );
            node.dispatchEvent(
              new FocusEvent("focusin", {
                bubbles: true,
                composed: true,
                relatedTarget: prev ?? null,
              }),
            );
          }
        });
      } finally {
        node.removeEventListener("focus", mark);
      }
    },
    scrollIntoView(local) {
      const node = nodeOf(local);
      if (!(node instanceof Element)) throw new Error("Node is not an Element");
      // Never scroll `<body>` or `<html>` to center: centering the document root
      // jumps `window.scrollY` to `(scrollHeight - innerHeight) / 2` on every
      // targeted wheel/action.
      if (node === document.body || node === document.documentElement) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const ixLeft = Math.max(0, r.left);
        const ixRight = Math.min(vw, r.right);
        const ixTop = Math.max(0, r.top);
        const ixBottom = Math.min(vh, r.bottom);
        const ixWidth = ixRight - ixLeft;
        const ixHeight = ixBottom - ixTop;
        const fitsHorizontally =
          (r.left >= 0 && r.right <= vw) || (r.width >= vw && ixWidth >= vw * 0.5);
        const fitsVertically =
          (r.top >= 0 && r.bottom <= vh) || (r.height >= vh && ixHeight >= vh * 0.5);
        if (fitsHorizontally && fitsVertically && ixWidth > 0 && ixHeight > 0) {
          const cx = ixLeft + ixWidth / 2;
          const cy = ixTop + ixHeight / 2;
          const hit = deepElementFromPoint(cx, cy);
          if (hit && (hit === node || node.contains(hit))) return;
        }
      }
      try {
        node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        node.scrollIntoView({ block: "center", inline: "center" });
      }
    },
    contentQuads(local) {
      const node = nodeOf(local);
      if (!(node instanceof Element)) return [];
      return Array.from(node.getClientRects())
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .map((rect) => [
          rect.x,
          rect.y,
          rect.right,
          rect.y,
          rect.right,
          rect.bottom,
          rect.x,
          rect.bottom,
        ]);
    },
    nodeForLocation(x, y) {
      // CDP DOM.getNodeForLocation receives document CSS coordinates, whereas
      // elementFromPoint takes viewport CSS coordinates.
      const el = deepElementFromPoint(x - window.scrollX, y - window.scrollY);
      return el ? idOf(el) : undefined;
    },
    mouse(event) {
      withSyntheticAgentInput(() => {
        const x = Number(event.x) || 0;
        const y = Number(event.y) || 0;
        const type = String(event.type);
        const target = elementAt(x, y);
        const button = buttonCode(event.button);
        const buttonsBit = button === 1 ? 4 : button === 2 ? 2 : 1;
        if (type === "mousePressed") pointerButtons |= buttonsBit;
        if (type === "mouseReleased") pointerButtons &= ~buttonsBit;
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: x,
          clientY: y,
          button,
          buttons: pointerButtons,
          detail: Number(event.clickCount) || 0,
          ...modifierState(Number(event.modifiers) || 0),
        };
        if (type === "mouseMoved") {
          const previous = pointerTarget;
          if (previous !== target) {
            const left = ancestors(previous).filter((node) => !ancestors(target).includes(node));
            const entered = ancestors(target).filter((node) => !ancestors(previous).includes(node));
            previous?.dispatchEvent(new MouseEvent("mouseout", { ...init, relatedTarget: target }));
            for (const node of left)
              node.dispatchEvent(
                new MouseEvent("mouseleave", { ...init, bubbles: false, relatedTarget: target }),
              );
            target.dispatchEvent(new MouseEvent("mouseover", { ...init, relatedTarget: previous }));
            for (const node of entered.reverse())
              node.dispatchEvent(
                new MouseEvent("mouseenter", { ...init, bubbles: false, relatedTarget: previous }),
              );
          }
          target.dispatchEvent(new MouseEvent("mousemove", init));
          if ((pointerButtons & 1) !== 0 && activeHtml5Drag) {
            const dist = Math.hypot(x - activeHtml5Drag.startX, y - activeHtml5Drag.startY);
            if (!activeHtml5Drag.started && dist >= 3) {
              const dt = createPageDataTransfer();
              const allowed = dispatchHtml5DragEvent(
                activeHtml5Drag.source,
                "dragstart",
                activeHtml5Drag.startX,
                activeHtml5Drag.startY,
                dt,
              );
              if (!allowed) {
                activeHtml5Drag = null;
              } else {
                activeHtml5Drag.dataTransfer = dt;
                activeHtml5Drag.started = true;
              }
            }
            if (activeHtml5Drag?.started && activeHtml5Drag.dataTransfer) {
              const dt = activeHtml5Drag.dataTransfer;
              if (activeHtml5Drag.over !== target) {
                if (activeHtml5Drag.over) {
                  dispatchHtml5DragEvent(activeHtml5Drag.over, "dragleave", x, y, dt);
                }
                dispatchHtml5DragEvent(target, "dragenter", x, y, dt);
                activeHtml5Drag.over = target;
              }
              dispatchHtml5DragEvent(target, "dragover", x, y, dt);
            }
          }
          pointerTarget = target;
          return;
        }
        if (type === "mousePressed") {
          target.dispatchEvent(
            new PointerEvent("pointerdown", { ...init, pointerId: 1, pointerType: "mouse" }),
          );
          const downEvt = new MouseEvent("mousedown", init);
          const notPrevented = target.dispatchEvent(downEvt);
          if (button === 0 && notPrevented) {
            const draggable = target.closest('[draggable="true"]');
            activeHtml5Drag = draggable
              ? {
                  source: draggable,
                  dataTransfer: null,
                  over: null,
                  started: false,
                  startX: x,
                  startY: y,
                }
              : null;
          }
          pointerTarget = target;
          return;
        }
        if (type === "mouseReleased") {
          const dragState = activeHtml5Drag;
          activeHtml5Drag = null;
          if (dragState?.started && dragState.dataTransfer) {
            const dt = dragState.dataTransfer;
            const notCanceledOver = dispatchHtml5DragEvent(target, "dragover", x, y, dt);
            if (!notCanceledOver) {
              dispatchHtml5DragEvent(target, "drop", x, y, dt);
            }
            dispatchHtml5DragEvent(dragState.source, "dragend", x, y, dt);
            pointerTarget = target;
            return;
          }
          target.dispatchEvent(
            new PointerEvent("pointerup", { ...init, pointerId: 1, pointerType: "mouse" }),
          );
          target.dispatchEvent(new MouseEvent("mouseup", init));
          if (button === 0) {
            const click = new MouseEvent("click", init);
            target.dispatchEvent(click);
            defaultActivation(target, click);
            if (init.detail === 2) {
              target.dispatchEvent(new MouseEvent("dblclick", init));
            }
          } else if (button === 1) {
            target.dispatchEvent(new MouseEvent("auxclick", init));
          } else if (button === 2) {
            target.dispatchEvent(new MouseEvent("auxclick", init));
            target.dispatchEvent(new MouseEvent("contextmenu", init));
          }
          pointerTarget = target;
          return;
        }
        if (type === "mouseWheel") {
          target.dispatchEvent(
            new WheelEvent("wheel", {
              ...init,
              deltaX: Number(event.deltaX) || 0,
              deltaY: Number(event.deltaY) || 0,
            }),
          );
          window.scrollBy(Number(event.deltaX) || 0, Number(event.deltaY) || 0);
        }
      });
    },
    key(event) {
      withSyntheticAgentInput(() => {
        const type = String(event.type);
        const active = activeElementDeep();
        const target = active instanceof Element ? active : document.body;
        const keyName = typeof event.key === "string" ? event.key : "";
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          key: keyName,
          code: typeof event.code === "string" ? event.code : "",
          keyCode: Number(event.windowsVirtualKeyCode) || 0,
          ...modifierState(Number(event.modifiers) || 0),
        };
        const commands = Array.isArray(event.commands) ? (event.commands as string[]) : [];
        if (
          commands.includes("moveToEndOfDocument") &&
          (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
        ) {
          const end = target.value.length;
          try {
            target.setSelectionRange(end, end);
          } catch {
            // Ignore InvalidStateError on input types that do not support selection ranges.
          }
        }
        if (type === "keyDown" || type === "rawKeyDown") {
          const down = new KeyboardEvent("keydown", init);
          target.dispatchEvent(down);
          if (type === "keyDown") target.dispatchEvent(new KeyboardEvent("keypress", init));
          defaultActivation(target, down);
          return;
        }
        if (type === "char" && typeof event.text === "string") {
          typeText(event.text);
          target.dispatchEvent(new KeyboardEvent("keypress", init));
          return;
        }
        if (type === "keyUp") target.dispatchEvent(new KeyboardEvent("keyup", init));
      });
    },
    insertText(text) {
      withSyntheticAgentInput(() => {
        typeText(text);
      });
    },
    text(selector) {
      const el = document.querySelector(selector);
      if (!el) return undefined;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      )
        return el.value;
      return (el as HTMLElement).innerText;
    },
    localIdForPath(path) {
      let node: Node = document;
      for (const i of path) {
        const next = childrenOf(node)[i];
        if (!next) return undefined;
        node = next;
      }
      return idOf(node);
    },
    resolve(local, group) {
      const node = nodeOf(local);
      return node ? remote(node, { group }) : undefined;
    },
    describe(handleOrLocal) {
      const node =
        typeof handleOrLocal === "number" ? nodeOf(handleOrLocal) : lookupHandle(handleOrLocal);
      return isNode(node) ? nodeInfo(node) : undefined;
    },
    documentInfo() {
      return {
        url: location.href,
        readyState: document.readyState,
        startedAt: performance.timeOrigin,
      };
    },
    childFrameIds() {
      return Array.from({ length: window.frames.length }, (_, i) => {
        try {
          return host.frameIdOf?.(window.frames[i]!) ?? null;
        } catch {
          return null;
        }
      });
    },
    childFrameAtPoint(x, y) {
      const el = deepElementFromPoint(x, y);
      if (!el || (el.tagName !== "IFRAME" && el.tagName !== "FRAME") || !host.frameIdOf) {
        return null;
      }
      let frameId: string | undefined;
      try {
        frameId = host.frameIdOf(el);
      } catch {
        // Fall back to contentWindow lookup.
      }
      if (!frameId) {
        const cw = (el as HTMLIFrameElement).contentWindow;
        if (cw) {
          try {
            frameId = host.frameIdOf(cw);
          } catch {
            // Unreachable frame.
          }
        }
      }
      if (!frameId) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const ox =
        r.left +
        (Number.parseFloat(cs.borderLeftWidth) || 0) +
        (Number.parseFloat(cs.paddingLeft) || 0);
      const oy =
        r.top +
        (Number.parseFloat(cs.borderTopWidth) || 0) +
        (Number.parseFloat(cs.paddingTop) || 0);
      return { frameId, x: x - ox, y: y - oy };
    },
    focusedChildFrame() {
      const el = activeElementDeep();
      if (!el || (el.tagName !== "IFRAME" && el.tagName !== "FRAME") || !host.frameIdOf) {
        return null;
      }
      try {
        const id = host.frameIdOf(el);
        if (id) return id;
      } catch {
        // Fall back to contentWindow lookup.
      }
      const cw = (el as HTMLIFrameElement).contentWindow;
      if (cw) {
        try {
          return host.frameIdOf(cw) ?? null;
        } catch {
          // Unreachable frame.
        }
      }
      return null;
    },
    evaluate(source, options) {
      return settle(() => compile(source, "expression")(), options);
    },
    callFunctionOn(handle, source, args, options) {
      return settle(() => {
        const self = handle ? lookupHandle(handle) : undefined;
        const fn = compile(source, "function");
        const values = args.map((arg) => (arg.handle ? lookupHandle(arg.handle) : arg.value));
        const blurTarget =
          self instanceof Element && source.includes("this.blur()") && activeElementDeep() === self
            ? self
            : undefined;
        if (!blurTarget) return fn.apply(self, values);
        let blurFired = false;
        const markBlur = () => {
          blurFired = true;
        };
        blurTarget.addEventListener("blur", markBlur, { once: true });
        try {
          const result = fn.apply(self, values);
          if (!blurFired && activeElementDeep() !== blurTarget) {
            withSyntheticAgentInput(() => {
              dispatchSyntheticBlurIfNeeded(blurTarget, null);
            });
          }
          return result;
        } finally {
          blurTarget.removeEventListener("blur", markBlur);
        }
      }, options);
    },
    boxModel(local) {
      const node = nodeOf(local);
      if (!(node instanceof Element)) return undefined;
      const r = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const px = (v: string) => Number.parseFloat(v) || 0;
      const quad = (x: number, y: number, w: number, h: number) => [
        x,
        y,
        x + w,
        y,
        x + w,
        y + h,
        x,
        y + h,
      ];
      const border = [r.x, r.y, r.width, r.height] as const;
      const bl = px(style.borderLeftWidth);
      const bt = px(style.borderTopWidth);
      const br = px(style.borderRightWidth);
      const bb = px(style.borderBottomWidth);
      const pad = [
        border[0] + bl,
        border[1] + bt,
        border[2] - bl - br,
        border[3] - bt - bb,
      ] as const;
      const pl = px(style.paddingLeft);
      const pt = px(style.paddingTop);
      const pr = px(style.paddingRight);
      const pb = px(style.paddingBottom);
      const content = [pad[0] + pl, pad[1] + pt, pad[2] - pl - pr, pad[3] - pt - pb] as const;
      const ml = px(style.marginLeft);
      const mt = px(style.marginTop);
      const margin = [
        border[0] - ml,
        border[1] - mt,
        border[2] + ml + px(style.marginRight),
        border[3] + mt + px(style.marginBottom),
      ] as const;
      return [
        quad(...content),
        quad(...pad),
        quad(...border),
        quad(...margin),
        [r.width, r.height],
      ];
    },
    layoutMetrics() {
      const vv = window.visualViewport;
      return {
        innerWidth: document.documentElement.clientWidth,
        innerHeight: document.documentElement.clientHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        vvOffsetX: vv?.offsetLeft ?? 0,
        vvOffsetY: vv?.offsetTop ?? 0,
        vvWidth: vv?.width ?? window.innerWidth,
        vvHeight: vv?.height ?? window.innerHeight,
        scale: vv?.scale ?? 1,
        contentWidth: document.documentElement.scrollWidth,
        contentHeight: document.documentElement.scrollHeight,
        devicePixelRatio: window.devicePixelRatio,
      };
    },
    release(handle) {
      handles.delete(handle);
    },
    releaseGroup(group) {
      for (const [key, entry] of handles) if (entry.group === group) handles.delete(key);
    },
    outerHTML(local) {
      const node = nodeOf(local);
      if (node instanceof Element) return node.outerHTML;
      if (node instanceof Document) return node.documentElement?.outerHTML ?? "";
      return undefined;
    },
    setFileInputFiles(local, files) {
      const node = nodeOf(local);
      if (!(node instanceof HTMLInputElement) || node.type !== "file") {
        throw new Error("Node is not a file input element");
      }
      const dt = new DataTransfer();
      for (const file of files) {
        const binary = atob(file.bytesBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        dt.items.add(
          new File([bytes], file.name, { type: file.mimeType || "application/octet-stream" }),
        );
      }
      node.files = dt.files;
      node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
    },
    async readBlobUrl(url, maxBytes) {
      if (typeof url !== "string" || !url.startsWith("blob:")) {
        throw new Error("readBlobUrl requires a blob: URL");
      }
      const contentWin = (globalThis as { content?: { fetch?: typeof fetch } }).content;
      let resp: Response;
      try {
        resp = await fetch(url);
      } catch (firstErr) {
        if (contentWin && typeof contentWin.fetch === "function") {
          resp = await contentWin.fetch(url);
        } else {
          throw firstErr;
        }
      }
      if (!resp.ok) {
        throw new Error(`blob fetch failed with status ${resp.status}`);
      }
      const blob = await resp.blob();
      if (typeof maxBytes === "number" && blob.size > maxBytes) {
        throw new Error(`download exceeds transfer limit ${maxBytes}`);
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string") resolve(reader.result);
          else reject(new Error("FileReader returned non-string result"));
        };
        reader.onerror = () =>
          reject(reader.error ?? new Error("FileReader failed to read blob download"));
        reader.readAsDataURL(blob);
      });
      const commaIdx = dataUrl.indexOf(",");
      const bytesBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
      return {
        bytesBase64,
        mimeType: blob.type || resp.headers.get("content-type") || "application/octet-stream",
        byteLength: blob.size,
      };
    },
    wheel(event) {
      withSyntheticAgentInput(() => {
        const x = Number(event.x) || 0;
        const y = Number(event.y) || 0;
        const deltaX = Number(event.deltaX) || 0;
        const deltaY = Number(event.deltaY) || 0;
        const modifiers = Number(event.modifiers) || 0;
        const target =
          (document.elementFromPoint(x, y) as Element | null) ?? document.documentElement;
        const wheelEvt = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: x,
          clientY: y,
          deltaX,
          deltaY,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          altKey: (modifiers & 1) !== 0,
          ctrlKey: (modifiers & 2) !== 0,
          metaKey: (modifiers & 4) !== 0,
          shiftKey: (modifiers & 8) !== 0,
        });
        const notPrevented = target.dispatchEvent(wheelEvt);
        if (!notPrevented) return;
        const instantScrollBy = (scroller: Element | Window, dx: number, dy: number) => {
          try {
            scroller.scrollBy({ left: dx, top: dy, behavior: "instant" });
          } catch {
            scroller.scrollBy(dx, dy);
          }
        };
        const isScrollableOverflow = (value: string) =>
          value === "auto" || value === "scroll" || value === "overlay";
        // Synthetic WheelEvent does not scroll natively in Firefox; walk scrollable ancestors
        // (crossing shadow roots and including body/documentElement) then fall back to window.
        let cur: Element | null = target;
        while (cur) {
          const isRoot = cur === document.documentElement || cur === document.body;
          const style = getComputedStyle(cur);
          const canY =
            deltaY !== 0 &&
            (isScrollableOverflow(style.overflowY) ||
              (isRoot && style.overflowY !== "hidden" && style.overflowY !== "clip")) &&
            cur.scrollHeight > cur.clientHeight;
          const canX =
            deltaX !== 0 &&
            (isScrollableOverflow(style.overflowX) ||
              (isRoot && style.overflowX !== "hidden" && style.overflowX !== "clip")) &&
            cur.scrollWidth > cur.clientWidth;
          if (canY || canX) {
            const prevTop = cur.scrollTop;
            const prevLeft = cur.scrollLeft;
            instantScrollBy(cur, deltaX, deltaY);
            if (cur.scrollTop !== prevTop || cur.scrollLeft !== prevLeft) return;
          }
          if (cur.parentElement) {
            cur = cur.parentElement;
          } else {
            const root = cur.getRootNode?.();
            cur = root instanceof ShadowRoot ? root.host : null;
          }
        }
        const docScroller = document.scrollingElement;
        if (docScroller) {
          const prevTop = docScroller.scrollTop;
          const prevLeft = docScroller.scrollLeft;
          instantScrollBy(docScroller, deltaX, deltaY);
          if (docScroller.scrollTop !== prevTop || docScroller.scrollLeft !== prevLeft) return;
        }
        instantScrollBy(window, deltaX, deltaY);
      });
    },
    drag(event) {
      withSyntheticAgentInput(() => {
        const type = String(event.type ?? "");
        const x = Number(event.x) || 0;
        const y = Number(event.y) || 0;
        const target =
          (document.elementFromPoint(x, y) as Element | null) ??
          document.body ??
          document.documentElement;
        const data = event.data as
          | {
              items?: Array<{ mimeType: string; data: string }>;
              files?: Array<{ name: string; mimeType: string; bytesBase64: string } | string>;
            }
          | undefined;
        const domType =
          type === "dragEnter"
            ? "dragenter"
            : type === "dragOver"
              ? "dragover"
              : type === "drop"
                ? "drop"
                : type === "dragCancel"
                  ? "dragleave"
                  : type;

        const decodedFiles = (data?.files ?? []).map((rawFile) => {
          const file =
            typeof rawFile === "string"
              ? {
                  name: rawFile.split(/[\\/]/).pop() || "file",
                  mimeType: "application/octet-stream",
                  bytesBase64: "",
                }
              : rawFile;
          const b64 = typeof file?.bytesBase64 === "string" ? file.bytesBase64 : "";
          const binary = b64 ? atob(b64) : "";
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          return {
            name: file?.name || "file",
            mimeType: file?.mimeType || "application/octet-stream",
            bytes,
          };
        });

        // In Firefox content scripts, DragEvent / DataTransfer created in the
        // isolated world have their `dataTransfer.files` stripped across the
        // Xray boundary when observed by page-world `ondrop` handlers. Construct
        // the DataTransfer, File objects, and DragEvent in the page compartment
        // via `window.wrappedJSObject` + `cloneInto` when available.
        const pageWin = (
          window as Window & {
            wrappedJSObject?: Window & {
              Array?: typeof Array;
              DataTransfer?: typeof DataTransfer;
              File?: typeof File;
              DragEvent?: typeof DragEvent;
              Uint8Array?: typeof Uint8Array;
            };
          }
        ).wrappedJSObject;
        const cloneIntoFn = (
          globalThis as unknown as {
            cloneInto?: <T>(obj: T, targetScope: object, opts?: { cloneFunctions?: boolean }) => T;
          }
        ).cloneInto;

        if (
          pageWin &&
          typeof cloneIntoFn === "function" &&
          pageWin.Array &&
          pageWin.DataTransfer &&
          pageWin.File &&
          pageWin.DragEvent &&
          pageWin.Uint8Array
        ) {
          try {
            const pageDt = new pageWin.DataTransfer();
            for (const item of data?.items ?? []) {
              try {
                pageDt.setData(item.mimeType, item.data);
              } catch {
                // Ignore unsupported mime types in synthetic DataTransfer.
              }
            }
            for (const f of decodedFiles) {
              const pageBytes = new pageWin.Uint8Array(f.bytes.length);
              for (let i = 0; i < f.bytes.length; i++) pageBytes[i] = f.bytes[i];
              const parts = new pageWin.Array();
              parts.push(pageBytes);
              const opts = cloneIntoFn({ type: f.mimeType }, pageWin);
              pageDt.items.add(new pageWin.File(parts, f.name, opts));
            }
            const pageInit = cloneIntoFn(
              {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: x,
                clientY: y,
              },
              pageWin,
            ) as DragEventInit;
            pageInit.dataTransfer = pageDt;
            const pageTarget =
              (target as Element & { wrappedJSObject?: Element }).wrappedJSObject ?? target;
            pageTarget.dispatchEvent(new pageWin.DragEvent(domType, pageInit));
            return;
          } catch {
            // Fall back to standard isolated-world DragEvent below.
          }
        }

        const dt = new DataTransfer();
        for (const item of data?.items ?? []) {
          try {
            dt.setData(item.mimeType, item.data);
          } catch {
            // Ignore unsupported mime types in synthetic DataTransfer.
          }
        }
        for (const f of decodedFiles) {
          dt.items.add(new File([f.bytes], f.name, { type: f.mimeType }));
        }
        target.dispatchEvent(
          new DragEvent(domType, {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: x,
            clientY: y,
            dataTransfer: dt,
          }),
        );
      });
    },
  };
  globalThis.__bskShim = runtime;
  return runtime;
}

import {
  type FrameDocumentInfo,
  type FrameProcessBoundary,
  frameProcessIdentityKey,
  toFrameDocumentHandle,
} from "@/browser-driver/frame-handles";
import {
  RECORD_PASSWORD_ATTRIBUTE,
  revealedPasswordInput,
  sensitiveAutocomplete,
} from "@/lib/sensitive-autocomplete";
import { createCaptureCheckpoint } from "./capture-abort";
import type { CapturedNode } from "./capture-types";
import type { DecodedDocument, DecodedNode } from "./facts";

/** Elements whose subtrees hold code/markup rather than visible label text. */
export const NON_TEXT_CONTAINER_TAGS = new Set(["style", "script", "noscript", "template"]);

export const REQUESTED_STYLES = [
  "position",
  "pointer-events",
  "cursor",
  "visibility",
  "opacity",
  "font-size",
  "color",
  "background-color",
  "background-image",
  "background-clip",
  "-webkit-background-clip",
  "overflow-x",
  "overflow-y",
  "width",
  "height",
  "z-index",
  "transform",
  "rotate",
  "scale",
  "perspective",
  "contain",
] as const;
export const VISUAL_STYLES = [
  ...REQUESTED_STYLES,
  "display",
  "zoom",
  "clip-path",
  "mask-image",
  "clip",
  "content-visibility",
  "container-type",
  "overflow-clip-margin",
] as const;

/** The same profile owns request columns, decoding and visual-only derived facts. */
export const BASIC_SNAPSHOT = {
  includeVisualFacts: false,
  computedStyles: REQUESTED_STYLES,
} as const;
export const VISUAL_SNAPSHOT = { includeVisualFacts: true, computedStyles: VISUAL_STYLES } as const;
/** The ordinary scene still needs display for semantic and visibility checks.
 * The remaining visual columns and client boxes are consumed by canvas clipping. */
export const SCENE_SNAPSHOT = {
  includeVisualFacts: true,
  computedStyles: [...REQUESTED_STYLES, "display"],
} as const;
export type SnapshotProfile =
  | typeof BASIC_SNAPSHOT
  | typeof VISUAL_SNAPSHOT
  | typeof SCENE_SNAPSHOT;
const EMPTY_STYLES: Readonly<Record<string, string>> = Object.freeze({});
/** Sparse array format Chrome uses for infrequently-set per-node fields. */
interface SparseArray {
  index: number[];
  value: number[];
}

interface RareBooleanData {
  index: number[];
}

export interface SnapshotDocument {
  frameId?: string | number;
  documentURL?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  nodes?: {
    parentIndex?: number[];
    nodeName?: number[];
    nodeType?: number[];
    backendNodeId?: number[];
    attributes?: number[][];
    /**
     * Per-node text value (index into strings), set for `#text` / CDATA nodes.
     * Element nodes carry -1. Same length as `backendNodeId`.
     */
    nodeValue?: number[];
    /** Maps node array index → index into `documents[]` for frame content. */
    contentDocumentIndex?: SparseArray;
    /** Shadow root type (`"open"`, `"closed"`, `"user-agent"`) per shadow-tree node. */
    shadowRootType?: SparseArray;
    inputValue?: SparseArray;
    textValue?: SparseArray;
    inputChecked?: RareBooleanData;
    optionSelected?: RareBooleanData;
    isClickable?: RareBooleanData;
  };
  layout?: {
    nodeIndex?: number[];
    styles?: number[][];
    bounds?: number[][];
    clientRects?: number[][];
    scrollRects?: number[][];
    paintOrders?: number[];
  };
}

export function snapshotFrameId(document: SnapshotDocument, strings: string[]): string | undefined {
  if (typeof document.frameId === "string") return document.frameId || undefined;
  if (typeof document.frameId === "number") return str(strings, document.frameId) || undefined;
  return undefined;
}

export interface SnapshotReply {
  strings?: string[];
  documents?: SnapshotDocument[];
}

/** Prove this reply needs neither canvas clipping nor inner-scroll evidence.
 * Check the raw bounds before filtering nodes, including text in shadow trees.
 * The hidden-text policy consults scroll offsets only for boxes wholly above
 * or left of the origin. Use zero here to cover every positive layout scale. */
export function canUseSceneSnapshot(snapshot: SnapshotReply, frameCount = 1): boolean {
  const strings = snapshot.strings;
  const docs = snapshot.documents;
  if (!strings || !docs?.length || docs.length !== frameCount) return false;
  // Only local documents can be checked together. Every frame owner must
  // point at a child in this reply, including frames inside shadow trees.
  const seen = docs.length > 1 ? new Set([0]) : undefined;
  for (let d = 0; d < docs.length; d++) {
    if (seen && !seen.has(d)) return false;
    const { nodes, layout } = docs[d];
    if (!nodes?.nodeName?.length || !layout?.bounds) return false;
    const edges = nodes.contentDocumentIndex;
    let edge = 0;
    for (let i = 0; i < nodes.nodeName.length; i++) {
      const tag = strings[nodes.nodeName[i]]?.toLowerCase();
      if (!tag || tag === "canvas") return false;
      if (tag === "iframe" || tag === "frame") {
        if (!seen || edges?.index[edge] !== i) return false;
        const child = edges.value[edge++];
        if (!Number.isInteger(child) || child <= d || child >= docs.length || seen.has(child))
          return false;
        seen.add(child);
      }
    }
    if (edge !== (edges?.index.length ?? 0)) return false;
    for (const box of layout.bounds) {
      if (box?.length === 4 && (box[0] + box[2] < 0 || box[1] + box[3] < 0)) return false;
    }
  }
  return true;
}

function parseZIndex(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isSensitiveFormControl(node: Pick<CapturedNode, "tag" | "attrs">): boolean {
  return (
    (node.tag === "input" &&
      ((node.attrs.type ?? "").toLowerCase() === "password" ||
        Object.prototype.hasOwnProperty.call(node.attrs, RECORD_PASSWORD_ATTRIBUTE))) ||
    sensitiveAutocomplete(node.attrs.autocomplete) ||
    revealedPasswordInput(node.tag, node.attrs)
  );
}

function snapshotFormState(
  value: string | undefined,
  defaultValue: string,
  hasDefaultValue: boolean,
  sensitive: boolean,
): CapturedNode["formState"] {
  if (sensitive) {
    if (value === undefined && !hasDefaultValue) return undefined;
    return (value ?? defaultValue) === "" ? "empty" : "filled";
  }
  if (value === undefined) return undefined;
  if (value === "") return "empty";
  return value === defaultValue ? "default" : "filled";
}

function str(strings: string[], idx: number | undefined): string {
  if (idx === undefined || idx < 0) return "";
  return strings[idx] ?? "";
}

export function sparseIndexMap(sparse: SparseArray | undefined): Map<number, number> {
  const out = new Map<number, number>();
  if (!sparse?.index || !sparse.value) return out;
  for (let i = 0; i < sparse.index.length; i++) {
    const nodeIndex = sparse.index[i];
    const docIndex = sparse.value[i];
    if (nodeIndex !== undefined && docIndex !== undefined) out.set(nodeIndex, docIndex);
  }
  return out;
}

export async function decodeDocument(
  doc: SnapshotDocument,
  strings: string[],
  signal?: AbortSignal,
  profile: SnapshotProfile = BASIC_SNAPSHOT,
): Promise<DecodedDocument> {
  const checkpoint = createCaptureCheckpoint(signal);
  const dn = doc.nodes;
  const dl = doc.layout;
  if (!dn?.backendNodeId) {
    return { nodes: [] };
  }

  const count = dn.backendNodeId.length;
  // Layout indices are dense offsets into this document. Zero means absent.
  const layoutByNode = new Uint32Array(count);
  const lastStyleByTag = new Map<string, { row: number[]; styles: Record<string, string> }>();
  for (let i = 0; i < (dl?.nodeIndex?.length ?? 0); i++) {
    if (i % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    layoutByNode[dl!.nodeIndex![i]] = i + 1;
  }

  const inputValues = sparseIndexMap(dn.inputValue);
  const textValues = sparseIndexMap(dn.textValue);
  const shadowRootTypes = sparseIndexMap(dn.shadowRootType);
  const checkedInputs = new Set(dn.inputChecked?.index ?? []);
  const selectedOptions = new Set(dn.optionSelected?.index ?? []);
  const clickableNodes = new Set(dn.isClickable?.index ?? []);

  // Collect visible text from #text child nodes so element CapturedNodes
  // carry a textContent value usable as a button/link label fallback.
  // nodeValue is a parallel array: string index for text nodes, -1 otherwise.
  const nodeTextContent = new Map<number, string[]>();
  if (dn.nodeValue) {
    // 0 = unvisited, 1 = visiting, 2 = allowed, 3 = inside style/script/noscript/template
    const textSubtreeState = new Uint8Array(count);
    const ancestorPath: number[] = [];
    const isExcludedTextContainer = (startIdx: number): boolean => {
      const cached = textSubtreeState[startIdx];
      if (cached === 2) return false;
      if (cached === 3) return true;
      ancestorPath.length = 0;
      let cur = startIdx;
      let excluded = false;
      while (cur >= 0 && cur < count) {
        const state = textSubtreeState[cur];
        if (state === 2 || state === 1) break;
        if (state === 3) {
          excluded = true;
          break;
        }
        const tag = str(strings, dn.nodeName?.[cur]).toLowerCase();
        if (NON_TEXT_CONTAINER_TAGS.has(tag)) {
          textSubtreeState[cur] = 3;
          excluded = true;
          break;
        }
        textSubtreeState[cur] = 1;
        ancestorPath.push(cur);
        cur = dn.parentIndex?.[cur] ?? -1;
      }
      const finalState = excluded ? 3 : 2;
      for (let i = 0; i < ancestorPath.length; i++) {
        textSubtreeState[ancestorPath[i]] = finalState;
      }
      return excluded;
    };

    for (let n = 0; n < count; n++) {
      if (n % 256 === 0) {
        const pending = checkpoint();
        if (pending) await pending;
      }
      const nvIdx = dn.nodeValue[n] ?? -1;
      if (nvIdx < 0) continue;
      // Chromium's DOMSnapshot emits `nodeValue` for Comment nodes (`nodeType === 8`,
      // e.g. Vue `<!--v-if-->`) as well as Text/CDATA nodes. Only Text (3) and CDATA (4)
      // contribute to element `textContent`.
      const nt = dn.nodeType?.[n];
      if (nt !== undefined) {
        if (nt !== 3 && nt !== 4) continue;
      } else {
        const rawName = str(strings, dn.nodeName?.[n]).toLowerCase();
        if (rawName && rawName !== "#text" && rawName !== "#cdata-section") continue;
      }
      const text = str(strings, nvIdx).trim();
      if (!text) continue;
      const parentIdx = dn.parentIndex?.[n] ?? -1;
      if (parentIdx < 0 || parentIdx >= count) continue;
      // Text anywhere inside code/markup subtrees (including `<noscript><p>…</p></noscript>`
      // and `<template>` -> `#document-fragment` -> descendants) is not visible content and
      // must not become an element's textContent fallback.
      if (isExcludedTextContainer(parentIdx)) continue;
      const existing = nodeTextContent.get(parentIdx);
      if (existing) existing.push(text);
      else nodeTextContent.set(parentIdx, [text]);
    }
  }

  // Decode fields without assigning a coordinate projection or semantic policy.
  const nodes: DecodedNode[] = [];
  for (let n = 0; n < count; n++) {
    if (n % 256 === 0) {
      const pending = checkpoint();
      if (pending) await pending;
    }
    const backendNodeId = dn.backendNodeId[n];
    const parentIdx = dn.parentIndex?.[n] ?? -1;
    const parentBackendNodeId = parentIdx >= 0 ? (dn.backendNodeId[parentIdx] ?? null) : null;
    const tag = str(strings, dn.nodeName?.[n]).toLowerCase();

    const attrs: Record<string, string> = {};
    const pairs = dn.attributes?.[n] ?? [];
    for (let a = 0; a + 1 < pairs.length; a += 2) {
      attrs[str(strings, pairs[a]).toLowerCase()] = str(strings, pairs[a + 1]);
    }

    const li = layoutByNode[n] ? layoutByNode[n] - 1 : undefined;
    let styles: Record<string, string> | undefined;
    let layout: DecodedNode["layout"];
    if (li !== undefined && tag !== "#text" && tag !== "#cdata-section") {
      const styleRow = dl?.styles?.[li] ?? [];
      // Share the read-only record only for identical string-table indices.
      // Retain just one row per tag, even on pages with unique inline styles.
      const last = lastStyleByTag.get(tag);
      if (
        last &&
        last.row.length === styleRow.length &&
        styleRow.every((value, i) => last.row[i] === value)
      ) {
        styles = last.styles;
      } else {
        styles = {};
        for (let i = 0; i < profile.computedStyles.length; i++)
          styles[profile.computedStyles[i]] = str(strings, styleRow[i]);
        lastStyleByTag.set(tag, { row: styleRow, styles });
      }
      layout = {
        boundsSpace: "snapshot-document-layout" as const,
        bounds: dl?.bounds?.[li],
        ...(dl?.scrollRects?.[li] ? { scrollRect: dl.scrollRects[li] } : {}),
        ...(profile.includeVisualFacts && dl?.clientRects?.[li]
          ? { clientRect: dl.clientRects[li] }
          : {}),
        styles,
      };
    } else if (li !== undefined) {
      const tb = dl?.bounds?.[li];
      if (tb && tb.length >= 4 && (tb[0] + tb[2] < -100 || tb[1] + tb[3] < -100)) {
        layout = {
          boundsSpace: "snapshot-document-layout" as const,
          bounds: tb,
          styles: EMPTY_STYLES,
        };
      }
    }

    const textContent =
      tag === "#text" || tag === "#cdata-section"
        ? str(strings, dn.nodeValue?.[n]).trim() || undefined
        : nodeTextContent.get(n)?.join(" ");

    const rawFormValueIndex = tag === "textarea" ? textValues.get(n) : inputValues.get(n);
    const rawFormValue =
      rawFormValueIndex !== undefined ? str(strings, rawFormValueIndex) : undefined;
    const sensitive = isSensitiveFormControl({ tag, attrs });
    const inputType = tag === "input" ? (attrs.type ?? "").toLowerCase() : "";
    const isCheckable = inputType === "checkbox" || inputType === "radio";
    const hasValueAttr = Object.prototype.hasOwnProperty.call(attrs, "value");
    const isChecked = isCheckable ? checkedInputs.has(n) : undefined;
    const defaultChecked = isCheckable && Object.prototype.hasOwnProperty.call(attrs, "checked");
    const formDefaultValue = attrs.value ?? "";
    const formValue =
      sensitive || (isCheckable && !hasValueAttr && rawFormValue === "on")
        ? undefined
        : rawFormValue;
    const formState = isCheckable
      ? !isChecked
        ? "empty"
        : defaultChecked
          ? "default"
          : "filled"
      : snapshotFormState(rawFormValue, formDefaultValue, hasValueAttr, sensitive);
    if (sensitive && "value" in attrs) delete attrs.value;

    const zIndex = parseZIndex(styles?.["z-index"]);
    const shadowRootTypeIdx = shadowRootTypes.get(n);
    const shadowRootType =
      shadowRootTypeIdx !== undefined ? str(strings, shadowRootTypeIdx) || undefined : undefined;
    const hiddenVisibility = styles?.visibility === "hidden" || styles?.visibility === "collapse";

    const node: DecodedNode = {
      backendNodeId,
      nodeType: dn.nodeType?.[n],
      parentBackendNodeId,
      tag,
      attrs,
      layout,
      paintOrder: li === undefined ? 0 : (dl?.paintOrders?.[li] ?? 0),
      position: styles?.position || "static",
      // Descendants of a visibility:hidden box can restore their own visibility.
      pointerEvents: hiddenVisibility ? "none" : styles?.["pointer-events"] || "auto",
      cursor: styles?.cursor || "auto",
      textContent,
    };
    if (dn.parentIndex?.[n] === undefined || (parentIdx >= 0 && parentBackendNodeId === null))
      node.parentMissing = true;
    if (shadowRootType) node.shadowRootType = shadowRootType;
    if (zIndex !== undefined) node.zIndex = zIndex;
    if (!hiddenVisibility && clickableNodes.has(n)) node.clickable = true;
    if (formValue !== undefined) node.formValue = formValue;
    if (tag === "input" || tag === "textarea") {
      node.formPlaceholder = attrs.placeholder ?? "";
      if (!sensitive) node.formDefaultValue = formDefaultValue;
      if (formState) node.formState = formState;
    }
    if (isCheckable) node.checked = isChecked;
    if (tag === "option" && dn.optionSelected !== undefined) node.checked = selectedOptions.has(n);
    if (selectedOptions.has(n)) node.formValue = attrs.value ?? textContent ?? "";
    nodes.push(node);
  }
  return { nodes };
}

/** Snapshot membership and same-target edges are current response evidence.
 * The earlier graph only supplies compatible metadata and cross-target edges. */
export function describeSnapshotFrames(
  snapshot: SnapshotReply,
  process: FrameProcessBoundary,
  hintById: ReadonlyMap<string, FrameDocumentInfo>,
  pageUrl?: string,
): { frames: FrameDocumentInfo[]; ids: Set<string>; rootFrameId?: string } {
  const raw = snapshot.documents ?? [];
  const strings = snapshot.strings ?? [];
  const ids = new Set<string>();
  const invalid = new Set<string>();
  const processIdentity = frameProcessIdentityKey(process);
  const frames = raw.map((doc) => {
    const frameId = snapshotFrameId(doc, strings);
    if (!frameId) return undefined;
    if (ids.has(frameId)) invalid.add(frameId);
    ids.add(frameId);
    const hint = hintById.get(frameId);
    const compatible =
      hint &&
      frameProcessIdentityKey({ tabId: hint.handle.tabId, processKey: hint.processKey }) ===
        processIdentity
        ? hint
        : undefined;
    const loaderId = compatible?.loaderId ?? "";
    const url =
      (doc.documentURL === undefined ? undefined : strings[doc.documentURL]) || compatible?.url;
    const next: {
      handle: FrameDocumentInfo["handle"];
      frameId: string;
      loaderId: string;
      parentFrameId?: string;
      ownerBackendNodeId?: number;
      url?: string;
      urlFragment?: string;
      processKey: string;
      isOutOfProcess: boolean;
    } = {
      handle: compatible?.handle ?? toFrameDocumentHandle(process.tabId, { frameId, loaderId }),
      frameId,
      loaderId,
      ...(url ? { url } : {}),
      ...(compatible?.urlFragment !== undefined ? { urlFragment: compatible.urlFragment } : {}),
      processKey: process.processKey,
      isOutOfProcess: process.isOutOfProcess,
    };
    return next;
  });
  const root = frames[0];
  if (root) {
    const hint = hintById.get(root.frameId);
    const parent = hint?.parentFrameId ? hintById.get(hint.parentFrameId) : undefined;
    if (
      process.isOutOfProcess &&
      hint &&
      frameProcessIdentityKey({ tabId: hint.handle.tabId, processKey: hint.processKey }) ===
        processIdentity &&
      parent &&
      frameProcessIdentityKey({ tabId: parent.handle.tabId, processKey: parent.processKey }) !==
        processIdentity
    ) {
      root.parentFrameId = parent.frameId;
      root.ownerBackendNodeId = hint.ownerBackendNodeId;
    }
    if (!process.isOutOfProcess && !root.url && pageUrl) root.url = pageUrl;
  }
  const owned = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const edges = raw[i].nodes?.contentDocumentIndex;
    const parent = frames[i];
    if (!parent || !edges) continue;
    for (let e = 0; e < edges.index.length; e++) {
      const child = frames[edges.value[e]];
      const owner = raw[i].nodes?.backendNodeId?.[edges.index[e]];
      if (!child || owner === undefined) continue;
      if (child === root || child === parent || owned.has(child.frameId)) {
        invalid.add(child.frameId);
        continue;
      }
      owned.add(child.frameId);
      child.parentFrameId = parent.frameId;
      child.ownerBackendNodeId = owner;
    }
  }
  return {
    frames: frames.filter(
      (frame): frame is FrameDocumentInfo => !!frame && !invalid.has(frame.frameId),
    ),
    ids,
    rootFrameId: root?.frameId,
  };
}

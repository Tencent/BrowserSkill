import type { CdpFrame, CdpFrameGraph } from "@/browser-driver/frame-graph";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { normalizeDirectFunctionSource } from "./direct-registry";
import { resolveStagedFilePayload } from "./file-payload-registry";
import type {
  LocalId,
  PageRuntime,
  WireAxNode,
  WireNodeRef,
  WireRemote,
  WireSnapshotDocument,
} from "./page-runtime";

function normalizeUploadFiles(
  files: Array<{ name: string; mimeType: string; bytesBase64: string } | string>,
): Array<{ name: string; mimeType: string; bytesBase64: string }> {
  return files.map((entry) => {
    if (typeof entry !== "string") return entry;
    const staged = resolveStagedFilePayload(entry);
    if (staged) return staged;
    return {
      name: entry.split(/[\\/]/).pop() ?? "file",
      mimeType: "application/octet-stream",
      bytesBase64: "",
    };
  });
}

/** One frame of the tab, in tree order. `childIndex` is the index in the parent's `window.frames`. */
export interface ShimFrame {
  frameId: string;
  parentFrameId?: string;
  childIndex?: number;
  url?: string;
}

export interface ShimTransport {
  frames(): Promise<ShimFrame[]>;
  call<K extends keyof PageRuntime>(
    frameId: string,
    op: K,
    args: Parameters<PageRuntime[K]>,
  ): Promise<Awaited<ReturnType<PageRuntime[K]>>>;
}

export class ShimUnsupportedError extends Error {
  constructor(readonly method: string) {
    super(`'${method}' wasn't found`);
  }
}

const FRAME_STRIDE = 2 ** 20;

/** Page-executed code the shim saw; production replaces eval with a build-time registry. */
export interface ShimStats {
  methods: Map<string, number>;
  sources: Map<string, number>;
  unsupported: Map<string, number>;
}

export function createFirefoxCdpShim(transport: ShimTransport, tabId: number) {
  const ordinals = new Map<string, number>();
  const frameIdsByOrdinal = new Map<number, string>();
  const contexts = new Map<number, string>();
  const nodeIds = new Map<string, number>();
  const nodesById = new Map<number, { frameId: string; local: number }>();
  let nextNodeId = 1;
  const stats: ShimStats = { methods: new Map(), sources: new Map(), unsupported: new Map() };
  const attachmentId = `firefox-shim-${tabId}`;
  let rootFrameId: string | undefined;
  let focusEmulationEnabled = false;

  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
  const ordinalOf = (frameId: string): number => {
    let ordinal = ordinals.get(frameId);
    if (ordinal === undefined) {
      ordinal = ordinals.size + 1;
      ordinals.set(frameId, ordinal);
      frameIdsByOrdinal.set(ordinal, frameId);
    }
    return ordinal;
  };
  const globalId = (frameId: string, local: LocalId) => ordinalOf(frameId) * FRAME_STRIDE + local;
  const decode = (backendNodeId: number) => {
    const frameId = frameIdsByOrdinal.get(Math.floor(backendNodeId / FRAME_STRIDE));
    if (!frameId) throw new Error("No node with given id found");
    return { frameId, local: backendNodeId % FRAME_STRIDE };
  };
  const objectId = (frameId: string, handle: string) => `${frameId}#${handle}`;
  const splitObjectId = (id: string) => {
    const at = id.lastIndexOf("#");
    if (at < 0) throw new Error("Invalid remote object id");
    return { frameId: id.slice(0, at), handle: id.slice(at + 1) };
  };

  const frames = async () => {
    const list = await transport.frames();
    for (const frame of list) ordinalOf(frame.frameId);
    rootFrameId = list[0]?.frameId;
    return list;
  };
  const root = async () => rootFrameId ?? (await frames())[0]!.frameId;

  /** Every runtime learns the window paths of its descendants so it can name foreign nodes. */
  const syncFrameMaps = async (list: ShimFrame[]) => {
    const byId = new Map(list.map((frame) => [frame.frameId, frame]));
    const pathFrom = (ancestor: string, frame: ShimFrame): number[] | undefined => {
      const path: number[] = [];
      let current: ShimFrame | undefined = frame;
      while (current && current.frameId !== ancestor) {
        if (current.childIndex === undefined || !current.parentFrameId) return undefined;
        path.unshift(current.childIndex);
        current = byId.get(current.parentFrameId);
      }
      return current ? path : undefined;
    };
    await Promise.all(
      list.map((frame) =>
        transport.call(frame.frameId, "setFrameMap", [
          list
            .filter((other) => other !== frame)
            .flatMap((other) => {
              const path = pathFrom(frame.frameId, other);
              return path?.length ? [{ path, frameId: other.frameId }] : [];
            }),
        ]),
      ),
    );
  };

  const nodeRefToBackendId = async (frameId: string, ref: WireNodeRef) => {
    if (ref.local !== undefined) return globalId(frameId, ref.local);
    if (!ref.foreign) return undefined;
    const local = await transport.call(ref.foreign.frameId, "localIdForPath", [ref.foreign.path]);
    return local == null ? undefined : globalId(ref.foreign.frameId, local);
  };

  const describedNode = async (frameId: string, node: NonNullable<WireRemote["node"]>) => ({
    nodeType: node.nodeType,
    nodeName: node.nodeName,
    localName: node.localName,
    ...(node.attributes ? { attributes: node.attributes } : {}),
    backendNodeId: await nodeRefToBackendId(frameId, node),
  });

  const deepValue = async (frameId: string, value: unknown): Promise<unknown> => {
    const v = value as { type: string; value?: unknown; node?: WireRemote["node"] };
    if (v.type === "node" && v.node)
      return { type: "node", value: await describedNode(frameId, v.node) };
    if (v.type === "array" && Array.isArray(v.value))
      return {
        type: "array",
        value: await Promise.all(v.value.map((item) => deepValue(frameId, item))),
      };
    if (v.type === "object" && Array.isArray(v.value))
      return {
        type: "object",
        value: await Promise.all(
          (v.value as [string, unknown][]).map(async ([k, item]) => [
            k,
            await deepValue(frameId, item),
          ]),
        ),
      };
    return v;
  };

  const remoteObject = async (frameId: string, wire: WireRemote) => {
    const out: Record<string, unknown> = { type: wire.type };
    if (wire.subtype) out.subtype = wire.subtype;
    if (wire.className) out.className = wire.className;
    if (wire.description) out.description = wire.description;
    if ("value" in wire) out.value = wire.value;
    if (wire.handle) out.objectId = objectId(frameId, wire.handle);
    if (wire.deep) out.deepSerializedValue = await deepValue(frameId, wire.deep);
    return out;
  };

  const evaluationReply = async (
    frameId: string,
    reply: { result?: WireRemote; exception?: string },
  ) =>
    reply.exception !== undefined
      ? {
          result: { type: "object", subtype: "error", description: reply.exception },
          exceptionDetails: {
            exceptionId: 1,
            text: "Uncaught",
            lineNumber: 0,
            columnNumber: 0,
            exception: { type: "object", subtype: "error", description: reply.exception },
          },
        }
      : { result: await remoteObject(frameId, reply.result ?? { type: "undefined" }) };

  const evalOptions = (params: Record<string, unknown>) => {
    const ser = params.serializationOptions as
      | { serialization?: string; maxDepth?: number }
      | undefined;
    return {
      group: params.objectGroup as string | undefined,
      returnByValue: params.returnByValue === true,
      deep: ser?.serialization === "deep",
      ...(typeof ser?.maxDepth === "number" ? { maxDepth: ser.maxDepth } : {}),
      awaitPromise: params.awaitPromise === true,
    };
  };

  const nodeIdFor = (frameId: string, local: number) => {
    const key = `${frameId}:${local}`;
    let id = nodeIds.get(key);
    if (id === undefined) {
      id = nextNodeId++;
      nodeIds.set(key, id);
      nodesById.set(id, { frameId, local });
    }
    return id;
  };

  const nodeTarget = async (params: Record<string, unknown>) => {
    if (typeof params.nodeId === "number" && params.nodeId !== 0) {
      const found = nodesById.get(params.nodeId);
      if (!found) throw new Error("No node with given id found");
      return found;
    }
    if (typeof params.backendNodeId === "number") return decode(params.backendNodeId);
    if (typeof params.objectId === "string") {
      const { frameId, handle } = splitObjectId(params.objectId);
      const node = await transport.call(frameId, "describe", [handle]);
      if (node?.local === undefined) throw new Error("Node is not owned by this frame");
      return { frameId, local: node.local };
    }
    throw new Error("Either nodeId, backendNodeId or objectId must be specified");
  };

  const captureSnapshot = async (computedStyles: string[]) => {
    const all = await frames();
    const strings: string[] = [];
    const index = new Map<string, number>();
    const s = (value: string | null | undefined) => {
      if (value === null || value === undefined) return -1;
      let i = index.get(value);
      if (i === undefined) {
        i = strings.length;
        strings.push(value);
        index.set(value, i);
      }
      return i;
    };
    const settled = await Promise.allSettled(
      all.map((frame) => transport.call(frame.frameId, "snapshot", [computedStyles])),
    );
    if (settled[0]?.status === "rejected") throw settled[0].reason;
    // A child frame that cannot answer is left out like an unreachable OOPIF, with its subtree.
    const kept = new Set<string>();
    const list: ShimFrame[] = [];
    const raw: WireSnapshotDocument[] = [];
    all.forEach((frame, i) => {
      const result = settled[i]!;
      const parentKept = !frame.parentFrameId || kept.has(frame.parentFrameId);
      if (result.status !== "fulfilled" || !parentKept) return;
      kept.add(frame.frameId);
      list.push(frame);
      raw.push(result.value as WireSnapshotDocument);
    });
    const docIndex = new Map(list.map((frame, i) => [frame.frameId, i]));
    const documents = raw.map((doc: WireSnapshotDocument, i) => {
      const frame = list[i]!;
      const n = doc.nodes;
      const contentDocumentIndex = { index: [] as number[], value: [] as number[] };
      for (const [nodeIndex, childIndex] of n.frameOwners) {
        const child = list.find(
          (f) => f.parentFrameId === frame.frameId && f.childIndex === childIndex,
        );
        const target = child && docIndex.get(child.frameId);
        if (target === undefined) continue;
        contentDocumentIndex.index.push(nodeIndex);
        contentDocumentIndex.value.push(target);
      }
      const sparse = (pairs: [number, string][]) => ({
        index: pairs.map(([i]) => i),
        value: pairs.map(([, v]) => s(v)),
      });
      return {
        documentURL: s(doc.documentURL),
        title: s(doc.title),
        baseURL: s(doc.documentURL),
        frameId: s(frame.frameId),
        nodes: {
          parentIndex: n.parentIndex,
          nodeType: n.nodeType,
          nodeName: n.nodeName.map(s),
          nodeValue: n.nodeValue.map(s),
          backendNodeId: n.localId.map((local) => globalId(frame.frameId, local)),
          attributes: n.attributes.map((pairs) => pairs.map(s)),
          shadowRootType: sparse(n.shadowRootType),
          inputValue: sparse(n.inputValue),
          textValue: sparse(n.textValue),
          inputChecked: { index: n.inputChecked },
          optionSelected: { index: n.optionSelected },
          isClickable: { index: n.isClickable },
          contentDocumentIndex,
        },
        layout: {
          nodeIndex: doc.layout.nodeIndex,
          styles: doc.layout.styles.map((row) => row.map(s)),
          bounds: doc.layout.bounds,
          clientRects: doc.layout.clientRects,
          paintOrders: doc.layout.paintOrders,
          text: doc.layout.nodeIndex.map(() => -1),
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
        scrollOffsetX: doc.scrollOffsetX,
        scrollOffsetY: doc.scrollOffsetY,
        contentWidth: doc.contentWidth,
        contentHeight: doc.contentHeight,
      };
    });
    return { documents, strings };
  };

  const axTree = async (frameId: string) => {
    const nodes = await transport.call(frameId, "axTree", []);
    const id = (value: LocalId | string) =>
      typeof value === "number"
        ? String(globalId(frameId, value))
        : `${ordinalOf(frameId)}:${value}`;
    return {
      nodes: nodes.map((node: WireAxNode, i) => ({
        nodeId: id(node.id),
        ignored: node.ignored,
        ...(node.ignoredReasons
          ? {
              ignoredReasons: node.ignoredReasons.map((name) => ({
                name,
                value: { type: "boolean", value: true },
              })),
            }
          : {}),
        role: { type: node.internal ? "internalRole" : "role", value: node.role },
        ...(node.name !== undefined ? { name: { type: "computedString", value: node.name } } : {}),
        ...(node.description !== undefined
          ? { description: { type: "computedString", value: node.description } }
          : {}),
        ...(node.value !== undefined ? { value: { type: "string", value: node.value } } : {}),
        properties: node.properties.map(([name, value]) => ({
          name,
          value: {
            type:
              typeof value === "boolean"
                ? "booleanOrUndefined"
                : typeof value === "number"
                  ? "integer"
                  : "token",
            value,
          },
        })),
        ...(node.parent !== undefined ? { parentId: id(node.parent) } : {}),
        childIds: node.children.map(id),
        ...(node.backend !== undefined
          ? { backendDOMNodeId: globalId(frameId, node.backend) }
          : {}),
        ...(i === 0 ? { frameId } : {}),
      })),
    };
  };

  const frameTree = (list: ShimFrame[]) => {
    const build = (frame: ShimFrame): Record<string, unknown> => {
      const children = list.filter((f) => f.parentFrameId === frame.frameId);
      return {
        frame: {
          id: frame.frameId,
          ...(frame.parentFrameId ? { parentId: frame.parentFrameId } : {}),
          url: frame.url ?? "",
          loaderId: attachmentId,
        },
        ...(children.length ? { childFrames: children.map(build) } : {}),
      };
    };
    return { frameTree: build(list[0]!) };
  };

  const ownerOf = async (list: ShimFrame[], frameId: string) => {
    const frame = list.find((f) => f.frameId === frameId);
    if (!frame?.parentFrameId) return undefined;
    try {
      const local = await transport.call(frame.parentFrameId, "frameOwner", [
        frame.childIndex ?? -1,
        frameId,
      ]);
      return local == null ? undefined : globalId(frame.parentFrameId, local);
    } catch {
      return undefined;
    }
  };

  const dispatch = async (method: string, p: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case "Page.enable":
      case "DOM.enable":
      case "Runtime.enable":
      case "DOMSnapshot.enable":
      case "DOMSnapshot.disable":
      case "Accessibility.enable":
      case "Accessibility.disable":
        return {};
      case "Page.getFrameTree":
        return frameTree(await frames());
      case "DOM.getFrameOwner": {
        const backendNodeId = await ownerOf(await frames(), p.frameId as string);
        if (backendNodeId === undefined) throw new Error("Frame with the given id was not found.");
        return { backendNodeId };
      }
      case "DOMSnapshot.captureSnapshot": {
        const list = await frames();
        await syncFrameMaps(list);
        return captureSnapshot((p.computedStyles as string[]) ?? []);
      }
      case "Accessibility.getFullAXTree":
        return axTree((p.frameId as string | undefined) ?? (await root()));
      case "Page.createIsolatedWorld": {
        const frameId = p.frameId as string;
        const executionContextId = 1000 + ordinalOf(frameId);
        contexts.set(executionContextId, frameId);
        return { executionContextId };
      }
      case "Runtime.evaluate": {
        const expr = String(p.expression);
        // Firefox suspends requestAnimationFrame on hidden/occluded tabs even
        // after Emulation.setFocusEmulationEnabled(true) (unlike Blink's CDP
        // focus emulation). When input-readiness probes two rAF frames under
        // focus emulation, yield a frame-tick instead of stalling 4s.
        if (
          focusEmulationEnabled &&
          expr.includes("requestAnimationFrame") &&
          expr.includes("cancelAnimationFrame")
        ) {
          await new Promise((r) => setTimeout(r, 16));
          return { result: { type: "boolean", value: true } };
        }
        const frameId =
          (typeof p.contextId === "number" ? contexts.get(p.contextId) : undefined) ??
          (typeof p.frameId === "string" ? p.frameId : undefined) ??
          (await root());
        bump(stats.sources, expr);
        await syncFrameMaps(await frames());
        return evaluationReply(
          frameId,
          await transport.call(frameId, "evaluate", [expr, evalOptions(p)]),
        );
      }
      case "Runtime.callFunctionOn": {
        const owner = typeof p.objectId === "string" ? splitObjectId(p.objectId) : undefined;
        const frameId =
          owner?.frameId ??
          (typeof p.executionContextId === "number"
            ? contexts.get(p.executionContextId)
            : undefined) ??
          (await root());
        const fnSource = normalizeDirectFunctionSource(String(p.functionDeclaration));
        bump(stats.sources, fnSource);
        const args = (
          (p.arguments as { value?: unknown; objectId?: string }[] | undefined) ?? []
        ).map((arg) =>
          arg.objectId ? { handle: splitObjectId(arg.objectId).handle } : { value: arg.value },
        );
        return evaluationReply(
          frameId,
          await transport.call(frameId, "callFunctionOn", [
            owner?.handle ?? "",
            fnSource,
            args,
            evalOptions(p),
          ]),
        );
      }
      case "Runtime.releaseObject": {
        const { frameId, handle } = splitObjectId(p.objectId as string);
        await transport.call(frameId, "release", [handle]);
        return {};
      }
      case "Runtime.releaseObjectGroup": {
        await Promise.all(
          [...ordinals.keys()].map((frameId) =>
            transport
              .call(frameId, "releaseGroup", [p.objectGroup as string])
              .catch(() => undefined),
          ),
        );
        return {};
      }
      case "DOM.resolveNode": {
        const { frameId, local } = await nodeTarget(p);
        const wire = await transport.call(frameId, "resolve", [
          local,
          p.objectGroup as string | undefined,
        ]);
        if (!wire) throw new Error("No node with given id found");
        return { object: await remoteObject(frameId, wire) };
      }
      case "DOM.describeNode": {
        const { frameId, local } = await nodeTarget(p);
        const node = await transport.call(frameId, "describe", [local]);
        if (!node) throw new Error("No node with given id found");
        return { node: { ...(await describedNode(frameId, node)), nodeId: 0 } };
      }
      case "DOM.getBoxModel": {
        const { frameId, local } = await nodeTarget(p);
        const model = await transport.call(frameId, "boxModel", [local]);
        if (!model) throw new Error("Could not compute box model.");
        const [content, padding, border, margin, size] = model;
        return { model: { content, padding, border, margin, width: size![0], height: size![1] } };
      }
      case "DOM.getDocument": {
        const frameId = (p.frameId as string | undefined) ?? (await root());
        const local = await transport.call(frameId, "documentId", []);
        return {
          root: {
            nodeId: nodeIdFor(frameId, local),
            backendNodeId: globalId(frameId, local),
            nodeType: 9,
            nodeName: "#document",
          },
        };
      }
      case "DOM.querySelector":
      case "DOM.querySelectorAll": {
        const owner = nodesById.get(p.nodeId as number);
        if (!owner) return method.endsWith("All") ? { nodeIds: [] } : { nodeId: 0 };
        const found = await transport.call(owner.frameId, "query", [
          owner.local,
          String(p.selector),
          method.endsWith("All"),
        ]);
        if (Array.isArray(found))
          return { nodeIds: found.map((local) => nodeIdFor(owner.frameId, local)) };
        return { nodeId: found ? nodeIdFor(owner.frameId, found) : 0 };
      }
      case "DOM.focus": {
        const { frameId, local } = await nodeTarget(p);
        await transport.call(frameId, "focus", [local]);
        return {};
      }
      case "DOM.scrollIntoViewIfNeeded": {
        const { frameId, local } = await nodeTarget(p);
        await transport.call(frameId, "scrollIntoView", [local]);
        return {};
      }
      case "DOM.getContentQuads": {
        const { frameId, local } = await nodeTarget(p);
        return { quads: await transport.call(frameId, "contentQuads", [local]) };
      }
      case "DOM.getNodeForLocation": {
        const frameId = (typeof p.frameId === "string" ? p.frameId : undefined) ?? (await root());
        const local = await transport.call(frameId, "nodeForLocation", [
          Number(p.x) || 0,
          Number(p.y) || 0,
        ]);
        return local == null
          ? {}
          : { backendNodeId: globalId(frameId, local), frameId, nodeId: nodeIdFor(frameId, local) };
      }
      case "DOM.getOuterHTML": {
        const { frameId, local } = await nodeTarget(p);
        const outerHTML = await transport.call(frameId, "outerHTML", [local]);
        if (outerHTML == null) throw new Error("Could not read outerHTML for node");
        return { outerHTML };
      }
      case "DOM.setFileInputFiles": {
        const { frameId, local } = await nodeTarget(p);
        const files =
          (p.files as Array<{ name: string; mimeType: string; bytesBase64: string } | string>) ??
          [];
        await transport.call(frameId, "setFileInputFiles", [local, normalizeUploadFiles(files)]);
        return {};
      }
      case "Page.readBlobUrl": {
        const frameId = (typeof p.frameId === "string" ? p.frameId : undefined) ?? (await root());
        return await transport.call(frameId, "readBlobUrl", [
          String(p.url ?? ""),
          typeof p.maxBytes === "number" ? p.maxBytes : undefined,
        ]);
      }
      case "Input.dispatchMouseEvent": {
        const frameId = await root();
        if (p.type === "mouseWheel") {
          await transport.call(frameId, "wheel", [p]);
        } else {
          await transport.call(frameId, "mouse", [p]);
        }
        return {};
      }
      case "Input.dispatchDragEvent": {
        const rawData = p.data as
          | {
              items?: Array<{ mimeType: string; data: string }>;
              files?: Array<{ name: string; mimeType: string; bytesBase64: string } | string>;
            }
          | undefined;
        const normalizedEvent =
          rawData && Array.isArray(rawData.files)
            ? {
                ...p,
                data: {
                  ...rawData,
                  files: normalizeUploadFiles(rawData.files),
                },
              }
            : p;
        await transport.call(await root(), "drag", [normalizedEvent]);
        return {};
      }
      case "Input.dispatchKeyEvent": {
        const frameId = await root();
        await transport.call(frameId, "key", [p]);
        return {};
      }
      case "Input.insertText": {
        await transport.call(await root(), "insertText", [String(p.text ?? "")]);
        return {};
      }
      case "Input.cancelDragging":
        return {};
      case "Emulation.setFocusEmulationEnabled":
        focusEmulationEnabled = Boolean(p.enabled);
        return {};
      case "Page.getLayoutMetrics": {
        const frameId = (typeof p.frameId === "string" ? p.frameId : undefined) ?? (await root());
        const m = await transport.call(frameId, "layoutMetrics", []);
        const layoutViewport = {
          pageX: m.scrollX,
          pageY: m.scrollY,
          clientWidth: m.innerWidth,
          clientHeight: m.innerHeight,
        };
        const visualViewport = {
          offsetX: m.vvOffsetX,
          offsetY: m.vvOffsetY,
          pageX: m.scrollX + m.vvOffsetX,
          pageY: m.scrollY + m.vvOffsetY,
          clientWidth: m.vvWidth,
          clientHeight: m.vvHeight,
          scale: m.scale,
          zoom: 1,
        };
        const contentSize = { x: 0, y: 0, width: m.contentWidth, height: m.contentHeight };
        return {
          layoutViewport,
          visualViewport,
          contentSize,
          cssLayoutViewport: layoutViewport,
          cssVisualViewport: visualViewport,
          cssContentSize: contentSize,
        };
      }
      default:
        bump(stats.unsupported, method);
        throw new ShimUnsupportedError(method);
    }
  };

  const send = async <T>(method: string, params?: object): Promise<T> => {
    bump(stats.methods, method);
    return (await dispatch(method, (params ?? {}) as Record<string, unknown>)) as T;
  };

  const runner = createStubCdpRunner({
    send: (_tabId, method, params) => send(method, params),
    getAttachmentId: () => attachmentId,
  }) as CdpRunner & {
    sendToTarget: (target: unknown, method: string, params?: object) => Promise<unknown>;
    getFrameGraph: () => Promise<CdpFrameGraph>;
  };
  runner.sendToTarget = (_target, method, params) => send(method, params);
  runner.getFrameGraph = async (): Promise<CdpFrameGraph> => {
    const list = await frames();
    if (list.length === 0) return { rootFrameId: "0", frames: [] };
    const out: CdpFrame[] = [];
    for (const frame of list)
      out.push({
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        target: { tabId },
        url: frame.url,
        ownerBackendNodeId: await ownerOf(list, frame.frameId),
      });
    return { rootFrameId: list[0]!.frameId, frames: out };
  };
  return { runner, stats };
}

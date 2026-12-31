import { describe, expect, it, vi } from "vitest";
import {
  type FrameDocumentGraph,
  type FrameNodeHandle,
  StaleFrameHandleError,
  toFrameDocumentHandle,
} from "@/browser-driver/frame-handles";
import { projectPolygon, type Quad, unprojectPoint } from "../geometry";
import { type CdpRunner, createStubCdpRunner } from "../shared";
import { pointBelongsToTarget, pointReachesTarget } from "../target-hit";

describe("hit-test document identity", () => {
  function fixture(hitFrame: string | undefined, rootFrame: string | undefined = "root-frame") {
    const send = vi.fn(async (_tab: number, method: string) => {
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
        case "DOM.getNodeForLocation":
          return { backendNodeId: 20, frameId: hitFrame };
        case "Page.getFrameTree":
          return rootFrame ? { frameTree: { frame: { id: rootFrame } } } : {};
        case "DOM.resolveNode":
          return { object: { objectId: "node" } };
        case "Runtime.callFunctionOn":
          return { result: { value: true } };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    });
    const cdp = createStubCdpRunner({ send });
    const check = (frameId?: string) =>
      pointBelongsToTarget(
        cdp,
        {
          handle: {
            tabId: 4,
            frameId: frameId ?? "",
            loaderId: "loader-1",
            backendNodeId: 10,
          },
        },
        50,
        50,
        "hit",
      );
    return { send, check };
  }

  it("rejects a child-document hit before mixing its object with a root selector", async () => {
    const h = fixture("child-frame");
    expect(await h.check()).toBe(false);
    expect(h.send.mock.calls.map((call) => call[1])).toEqual([
      "Page.getLayoutMetrics",
      "DOM.getNodeForLocation",
      "Page.getFrameTree",
    ]);
  });

  it("checks root-document descendants after inferring a selector's document", async () => {
    const h = fixture("root-frame");
    expect(await h.check()).toBe(true);
    expect(h.send.mock.calls.filter((call) => call[1] === "DOM.resolveNode")).toHaveLength(2);
  });

  it("keeps an explicit same-process frame ref in its own document", async () => {
    const h = fixture("child-frame");
    expect(await h.check("child-frame")).toBe(true);
    expect(h.send.mock.calls.some((call) => call[1] === "Page.getFrameTree")).toBe(false);
  });

  it.each(["root", "hit"])("refuses an unavailable %s frame identity", async (missing) => {
    const h = fixture(
      missing === "hit" ? undefined : "root-frame",
      missing === "root" ? "" : "root-frame",
    );
    expect(await h.check()).toBe(false);
    expect(h.send.mock.calls.some((call) => call[1] === "DOM.resolveNode")).toBe(false);
  });

  it("propagates a failed frame lookup instead of treating it as a covered element", async () => {
    const h = fixture("child-frame");
    const original = h.send.getMockImplementation()!;
    h.send.mockImplementation((tab, method) => {
      if (method === "Page.getFrameTree") throw new Error("frame lookup failed");
      return original(tab, method);
    });
    await expect(h.check()).rejects.toThrow("frame lookup failed");
  });
});

describe("inverse input projection", () => {
  it.each<Quad>([
    [
      { x: 100, y: 50 },
      { x: 500, y: 50 },
      { x: 500, y: 350 },
      { x: 100, y: 350 },
    ],
    [
      { x: 120, y: 20 },
      { x: 500, y: 70 },
      { x: 420, y: 400 },
      { x: 50, y: 300 },
    ],
    [
      { x: 400, y: 20 },
      { x: 350, y: 300 },
      { x: 50, y: 250 },
      { x: 100, y: 0 },
    ],
  ])("round-trips an offset point through translated, rotated and perspective frames", (...quad) => {
    const edge = { sourceViewport: { width: 600, height: 400 }, destinationQuad: quad as Quad };
    const source = { x: 110, y: 280 };
    const actual = unprojectPoint(projectPolygon([source], edge)[0], edge);
    expect(actual?.x).toBeCloseTo(source.x, 8);
    expect(actual?.y).toBeCloseTo(source.y, 8);
  });

  it("rejects a singular frame projection", () => {
    expect(
      unprojectPoint(
        { x: 1, y: 1 },
        {
          sourceViewport: { width: 100, height: 100 },
          destinationQuad: Array.from({ length: 4 }, () => ({ x: 0, y: 0 })) as Quad,
        },
      ),
    ).toBeNull();
  });
});

function nestedFrames(blocked?: string) {
  const root = { tabId: 4 };
  const parent = { tabId: 4, sessionId: "parent" };
  const child = { tabId: 4, sessionId: "child" };
  const targetByFrame = new Map<string, { tabId: number; sessionId?: string }>([
    ["root-frame", root],
    ["parent-frame", parent],
    ["child-frame", child],
  ]);
  const graph: FrameDocumentGraph = {
    rootFrameId: "root-frame",
    frames: [
      {
        handle: toFrameDocumentHandle(4, { frameId: "root-frame", loaderId: "root-loader" }),
        frameId: "root-frame",
        loaderId: "root-loader",
        processKey: "root",
        isOutOfProcess: false,
      },
      {
        handle: toFrameDocumentHandle(4, { frameId: "parent-frame", loaderId: "parent-loader" }),
        frameId: "parent-frame",
        loaderId: "parent-loader",
        parentFrameId: "root-frame",
        ownerBackendNodeId: 100,
        processKey: "oopif:parent",
        isOutOfProcess: true,
      },
      {
        handle: toFrameDocumentHandle(4, { frameId: "child-frame", loaderId: "child-loader" }),
        frameId: "child-frame",
        loaderId: "child-loader",
        parentFrameId: "parent-frame",
        ownerBackendNodeId: 200,
        processKey: "oopif:child",
        isOutOfProcess: true,
      },
    ],
  };
  const hits: { target: string; x: number; y: number }[] = [];
  const released: string[] = [];
  const request = async (
    target: { tabId: number; sessionId?: string },
    method: string,
    params?: object,
  ): Promise<unknown> => {
    const key = target.sessionId ?? "root";
    const p = params as Record<string, unknown>;
    const sizes = { root: [1000, 800], parent: [400, 300], child: [200, 100] };
    const [width, height] = sizes[key as keyof typeof sizes];
    switch (method) {
      case "Page.getLayoutMetrics":
        return {
          cssLayoutViewport: { clientWidth: width, clientHeight: height, pageX: 0, pageY: 0 },
        };
      case "Runtime.evaluate":
        return { result: { value: { width, height } } };
      case "DOM.getBoxModel":
        return {
          model: {
            content:
              p.backendNodeId === 100
                ? [100, 50, 500, 50, 500, 350, 100, 350]
                : [20, 30, 220, 30, 220, 130, 20, 130],
          },
        };
      case "DOM.getNodeForLocation":
        hits.push({ target: key, x: p.x as number, y: p.y as number });
        return {
          backendNodeId: blocked === key ? 999 : { root: 100, parent: 200, child: 9 }[key],
          frameId: `${key}-frame`,
        };
      case "DOM.resolveNode":
        return { object: { objectId: `${key}:${p.backendNodeId}` } };
      case "Runtime.callFunctionOn":
        return {
          result: { value: p.objectId === (p.arguments as { objectId: string }[])[0].objectId },
        };
      case "Runtime.releaseObjectGroup":
        released.push(key);
        return {};
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  };
  const cdp: CdpRunner = createStubCdpRunner({
    send: ((_tab, method, params) => request(root, method, params)) as CdpRunner["send"],
    sendToFrame: ((handle, method, params) => {
      if (!handle.frameId) return request(root, method, params);
      const frame = graph.frames.find((entry) => entry.frameId === handle.frameId);
      if (!frame || (handle.loaderId && frame.loaderId !== handle.loaderId)) {
        throw new StaleFrameHandleError(handle);
      }
      return request(targetByFrame.get(frame.frameId) ?? root, method, params);
    }) as CdpRunner["sendToFrame"],
    hasOwnFrameTarget: (_tab, frameId) => frameId !== "root-frame",
    getFrameDocuments: async () => graph,
  });
  const handle: FrameNodeHandle = {
    tabId: 4,
    frameId: "child-frame",
    loaderId: "child-loader",
    backendNodeId: 9,
  };
  return {
    cdp,
    hits,
    released,
    target: { handle },
  };
}

describe("pointer hit through frame ancestors", () => {
  it("checks every owner and the leaf at the inverse-projected root input point", async () => {
    const h = nestedFrames();
    expect(await pointReachesTarget(h.cdp, h.target, { x: 220, y: 130 })).toBe(true);
    expect(h.hits).toEqual([
      { target: "root", x: 220, y: 130 },
      { target: "parent", x: 120, y: 80 },
      { target: "child", x: 100, y: 50 },
    ]);
    expect(h.released).toEqual(["root", "parent", "child"]);
  });

  it.each([
    "root",
    "parent",
    "child",
  ])("rejects an overlay in %s and releases handles", async (blocked) => {
    const h = nestedFrames(blocked);
    expect(await pointReachesTarget(h.cdp, h.target, { x: 220, y: 130 })).toBe(false);
    expect(h.hits.at(-1)?.target).toBe(blocked);
    expect(h.released).toEqual(h.hits.map((hit) => hit.target));
  });

  it("fails closed when a handle has an unknown frame identity", async () => {
    const h = nestedFrames();
    expect(
      await pointReachesTarget(
        h.cdp,
        { handle: { ...h.target.handle, frameId: "unknown-frame" } },
        { x: 220, y: 130 },
      ),
    ).toBe(false);
    expect(h.hits).toEqual([]);
  });

  it("fails closed when the frame loaderId belongs to a retired document", async () => {
    const h = nestedFrames();
    expect(
      await pointReachesTarget(
        h.cdp,
        { handle: { ...h.target.handle, loaderId: "retired-loader" } },
        { x: 220, y: 130 },
      ),
    ).toBe(false);
    expect(h.hits).toEqual([]);
  });

  it("inverse-projects non-root frames with distinct processKey even when isOutOfProcess is false (Firefox shim)", async () => {
    const h = nestedFrames();
    const origGetFrames = h.cdp.getFrameDocuments;
    h.cdp.getFrameDocuments = async (tabId, signal, options) => {
      const g = await origGetFrames(tabId, signal, options);
      return {
        ...g,
        frames: g.frames.map((f) => ({ ...f, isOutOfProcess: false })),
      };
    };
    expect(await pointReachesTarget(h.cdp, h.target, { x: 220, y: 130 })).toBe(true);
    expect(h.hits).toEqual([
      { target: "root", x: 220, y: 130 },
      { target: "parent", x: 120, y: 80 },
      { target: "child", x: 100, y: 50 },
    ]);
  });
});

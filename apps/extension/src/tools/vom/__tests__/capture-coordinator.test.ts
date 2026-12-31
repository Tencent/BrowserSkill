import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCESSIBILITY_CLEANUP_TIMEOUT_MS,
  CAPTURE_READ_TIMEOUT_MS,
  CdpReadGate,
  CdpReadTimeoutError,
  READ_TIMEOUT_MS,
} from "@/browser-driver/command-deadline";
import {
  createFrameDocumentInfo,
  type FrameDocumentHandle,
  type FrameDocumentInfo,
  type FrameNodeHandle,
  frameProcessBoundary,
  rootProcessBoundary,
  toRootFrameHandle,
} from "@/browser-driver/frame-handles";
import { OVERLAY_HOST_MARKER_ATTR } from "@/lib/overlay-bridge";
import { RefStore } from "@/session-manager/ref-store";
import { captureVomObservation } from "../../observation";
import { type CdpDispatchGuard, type CdpRunner, createStubCdpRunner } from "../../shared";
import {
  ACCESSIBILITY_LEASE_TTL_MS,
  AccessibilityLease,
  captureObservationFacts,
  semanticCapture,
} from "../capture-coordinator";
import { buildSemanticGraph, buildSemanticVomScene } from "../semantic-graph";
import {
  canUseSceneSnapshot,
  REQUESTED_STYLES,
  SCENE_SNAPSHOT,
  type SnapshotReply,
  VISUAL_STYLES,
} from "../snapshot";
import { deduplicateVisualCandidates } from "../visual-dedup";
import { discoverVisualCandidates } from "../visual-discovery";
import { publishObservationPage } from "../visual-observation";

interface FixtureFrameSpec {
  frameId: string;
  parentFrameId?: string;
  ownerBackendNodeId?: number;
  processKey?: string;
  url?: string;
}

function makeFrame(spec: FixtureFrameSpec): FrameDocumentInfo {
  const processKey = spec.processKey ?? "root";
  return createFrameDocumentInfo({
    tabId: 4,
    frameId: spec.frameId,
    parentFrameId: spec.parentFrameId,
    ownerBackendNodeId: spec.ownerBackendNodeId,
    url: spec.url,
    processKey,
    isOutOfProcess: processKey !== "root",
  });
}

function fixture(
  options: {
    frames?: FixtureFrameSpec[];
    canvas?: boolean;
    form?: boolean;
    after?: Record<string, { element?: number; missing?: boolean; unreadable?: boolean }>;
    fail?: string;
    missingIdentity?: boolean;
    omitDocument?: string;
    attachmentChanged?: boolean;
    overlay?: string;
  } = {},
) {
  const frames: FrameDocumentInfo[] = (
    options.frames ?? [
      { frameId: "main" },
      { frameId: "same", parentFrameId: "main", ownerBackendNodeId: 3 },
      { frameId: "nested", parentFrameId: "same", ownerBackendNodeId: 13 },
      {
        frameId: "remote",
        parentFrameId: "main",
        ownerBackendNodeId: 4,
        processKey: "oopif:remote",
      },
    ]
  ).map(makeFrame);
  const processForHandle = (handle: FrameDocumentHandle | FrameNodeHandle): string => {
    if (!handle.frameId) return "root";
    return frames.find((f) => f.frameId === handle.frameId)?.processKey ?? "root";
  };
  const elements = new Map(
    frames.map((frame, i) => [frame.frameId, frame.isOutOfProcess ? 1 : i * 10 + 1]),
  );
  const contexts = new Map(frames.map((frame, i) => [i + 1, frame.frameId]));
  const logs: Array<{
    processKey: string;
    handle: FrameDocumentHandle | FrameNodeHandle;
    method: string;
    params: Record<string, unknown>;
    guard?: CdpDispatchGuard;
  }> = [];
  let snapshots = 0;
  const targetCount = new Set(frames.map((frame) => frame.processKey)).size;
  const sendToFrame = vi.fn(
    async <T>(
      handle: FrameDocumentHandle | FrameNodeHandle,
      method: string,
      params: object = {},
      guard?: CdpDispatchGuard,
    ): Promise<T> => {
      const processKey = processForHandle(handle);
      logs.push({ processKey, handle, method, params: params as Record<string, unknown>, guard });
      const args = params as Record<string, string | number>;
      const failKey = processKey === "root" ? "main" : processKey.replace(/^oopif:/, "");
      if (options.fail === `${failKey}:${method}`) throw new Error("fixture failure");
      let result: unknown = {};
      if (method === "Page.createIsolatedWorld")
        result = {
          executionContextId: frames.findIndex((frame) => frame.frameId === args.frameId) + 1,
        };
      if (method === "Runtime.evaluate" && args.contextId) {
        const id = contexts.get(Number(args.contextId))!;
        const change = options.after?.[id];
        result =
          options.missingIdentity || change?.unreadable
            ? {}
            : {
                result: {
                  deepSerializedValue: change?.missing
                    ? { type: "null" }
                    : {
                        type: "node",
                        value: { backendNodeId: change?.element ?? elements.get(id) },
                      },
                },
              };
      }
      if (options.form && method === "Runtime.evaluate" && !args.contextId) {
        result = {
          result: {
            deepSerializedValue: {
              type: "array",
              value: frames
                .filter((frame) => frame.processKey === processKey)
                .map((frame) => ({
                  type: "array",
                  value: [
                    { type: "node", value: { backendNodeId: elements.get(frame.frameId)! + 1 } },
                    {
                      type: "string",
                      value: JSON.stringify({
                        value: `typed:${frame.frameId}`,
                        defaultValue: "",
                        placeholder: "",
                        state: "filled",
                        sensitive: false,
                      }),
                    },
                  ],
                })),
            },
          },
        };
      }
      if (method === "Page.getLayoutMetrics")
        result = {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        };
      if (method === "DOMSnapshot.captureSnapshot") {
        snapshots++;
        const requested = (params as { computedStyles: readonly string[] }).computedStyles;
        expect([REQUESTED_STYLES, SCENE_SNAPSHOT.computedStyles, VISUAL_STYLES]).toContainEqual(
          requested,
        );
        result = {
          strings: [
            "#document",
            "html",
            options.canvas ? "canvas" : options.form ? "input" : "button",
            OVERLAY_HOST_MARKER_ATTR,
            "",
            "visible",
            "1",
            "static",
            "auto",
            "block",
            "none",
            "0px",
            "normal",
            "16px",
            "rgb(0, 0, 0)",
            "rgba(0, 0, 0, 0)",
            "border-box",
          ],
          documents: frames
            .filter(
              (frame) => frame.processKey === processKey && frame.frameId !== options.omitDocument,
            )
            .map((frame) => {
              const element = elements.get(frame.frameId)!;
              const localFrames = frames.filter(
                (f) => f.processKey === processKey && f.frameId !== options.omitDocument,
              );
              const children = localFrames.filter((f) => f.parentFrameId === frame.frameId);

              return {
                scrollOffsetX: 0,
                scrollOffsetY: 0,
                frameId: frame.frameId,
                nodes: {
                  backendNodeId: [
                    element - 1,
                    element + 10000,
                    element,
                    element + 1,
                    ...children.map((f) => f.ownerBackendNodeId!),
                  ],
                  nodeName: [0, 1, 1, 2, ...children.map(() => 2)],
                  nodeType: [9, 10, 1, 1, ...children.map(() => 1)],
                  parentIndex: [-1, 0, 0, 2, ...children.map(() => 2)],
                  attributes: [
                    [],
                    [],
                    [],
                    frame.frameId === options.overlay ? [3, 4] : [],
                    ...children.map(() => []),
                  ],
                  contentDocumentIndex: {
                    index: children.map((_, i) => 4 + i),
                    value: children.map((f) => localFrames.indexOf(f)),
                  },
                },
                layout: {
                  nodeIndex: [2, 3],
                  bounds: [
                    [0, 0, 1000, 800],
                    [10, 20, 100, 40],
                  ],
                  clientRects: [
                    [0, 0, 1000, 800],
                    [0, 0, 100, 40],
                  ],
                  styles: Array.from({ length: 2 }, () =>
                    requested.map(
                      (name) =>
                        ({
                          position: 7,
                          "pointer-events": 8,
                          cursor: 8,
                          visibility: 5,
                          opacity: 6,
                          "font-size": 13,
                          color: 14,
                          "background-color": 15,
                          "background-image": 10,
                          "background-clip": 16,
                          "-webkit-background-clip": 16,
                          "overflow-x": 5,
                          "overflow-y": 5,
                          width: 8,
                          height: 8,
                          "z-index": 8,
                          display: 9,
                          transform: 10,
                          zoom: 6,
                          "clip-path": 10,
                          "mask-image": 10,
                          rotate: 10,
                          scale: 10,
                          perspective: 10,
                          clip: 8,
                          contain: 10,
                          "content-visibility": 5,
                          "container-type": 12,
                          "overflow-clip-margin": 11,
                        })[name] ?? 10,
                    ),
                  ),
                },
              };
            }),
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        const frameId = String(args.frameId);
        result = {
          nodes: [
            {
              nodeId: `${frameId}-button`,
              frameId,
              backendDOMNodeId: elements.get(frameId)! + 1,
              role: { value: "button" },
              name: { value: frameId },
            },
          ],
        };
      }
      return result as T;
    },
  );
  const cdp: CdpRunner = createStubCdpRunner({
    getAttachmentId: () =>
      options.missingIdentity
        ? undefined
        : options.attachmentChanged && snapshots === targetCount
          ? "new-attachment"
          : "attachment",
    getFrameDocuments: async () => ({ rootFrameId: frames[0].frameId, frames }),
    getMainFrameHandle: async () => frames[0].handle,
    hasOwnFrameTarget: (_tabId, frameId) =>
      frames.some((f) => f.frameId === frameId && f.isOutOfProcess),
    send: (<T = unknown>(tabId: number, method: string, params?: object, signal?: AbortSignal) =>
      sendToFrame(
        toRootFrameHandle(tabId),
        method,
        params,
        signal ? { signal } : undefined,
      ) as Promise<T>) as CdpRunner["send"],
    sendToFrame: sendToFrame as CdpRunner["sendToFrame"],
  });
  return { cdp, logs, elements, frames, processForHandle };
}

function pendingLayoutFixture(options: Parameters<typeof fixture>[0] = {}) {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "debug").mockImplementation(() => {});
  const f = fixture(options);
  const gate = new CdpReadGate();
  const original = f.cdp.sendToFrame;
  const attempted: string[] = [];
  let entered!: () => void;
  const layoutStarted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish!: (value: object) => void;
  const pending = new Promise<object>((resolve) => {
    finish = resolve;
  });
  f.cdp.sendToFrame = (handle, method, params, guard) => {
    const processKey = f.processForHandle(handle);
    attempted.push(method);
    return gate.run({ tabId: handle.tabId, processKey }, method, () => {
      if (method === "Page.getLayoutMetrics" && processKey === "root") {
        entered();
        return pending as never;
      }
      return original(handle, method, params, guard);
    });
  };
  f.cdp.send = (tabId, method, params, signal) =>
    f.cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
  return { ...f, gate, attempted, layoutStarted, finish };
}

describe("optional root layout deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    false,
    true,
  ])("retains verified DOM, AX and form data without further reads (visual=%s)", async (includeVisualFacts) => {
    const f = pendingLayoutFixture({ form: true });
    const work = captureObservationFacts(f.cdp, 4, undefined, undefined, { includeVisualFacts });
    await f.layoutStarted;
    const before = f.attempted.length;
    expect(f.logs.filter((c) => c.method === "Accessibility.getFullAXTree")).toHaveLength(4);
    expect(f.logs.filter((c) => c.method === "Page.createIsolatedWorld")).toHaveLength(4);
    expect(
      f.logs.filter((c) => c.method === "Runtime.evaluate" && !c.params.contextId),
    ).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    const facts = await work;
    expect(facts.viewport).toEqual({ width: 0, height: 0 });
    expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual([
      "main",
      "same",
      "nested",
      "remote",
    ]);
    expect(
      facts.documents.every((doc) => doc.identity && doc.domNodes.length && doc.axNodes.length),
    ).toBe(true);
    expect(
      facts.documents.every(
        (doc) =>
          !doc.geometry &&
          doc.domNodes.every((node) => node.rect === null && node.localRect === null),
      ),
    ).toBe(true);
    for (const doc of facts.documents)
      expect(
        doc.domNodes.find((node) => node.backendNodeId === f.elements.get(doc.frame.frameId)! + 1)
          ?.formValue,
      ).toBe(`typed:${doc.frame.frameId}`);
    expect(facts.issues.filter((issue) => issue.stage === "geometry")).toHaveLength(4);
    expect(f.attempted).toHaveLength(before);
    const rawCount = f.logs.length;
    await expect(f.cdp.send(4, "DOMSnapshot.captureSnapshot", {})).rejects.toThrow(
      "still pending in Chrome",
    );
    expect(f.logs).toHaveLength(rawCount);
    f.finish({ cssLayoutViewport: { clientWidth: 999, clientHeight: 888 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(facts.viewport).toEqual({ width: 0, height: 0 });
    await expect(f.cdp.send(4, "DOMSnapshot.enable", {})).resolves.toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    false,
    true,
  ])("returns the observation and skips active hover probes (visual=%s)", async (includeVisualFacts) => {
    const f = pendingLayoutFixture();
    const work = captureVomObservation(f.cdp, 4, "https://example.test", {
      conditionalSurfaceProbe: true,
      includeVisualFacts,
    });
    await f.layoutStarted;
    const before = f.attempted.length;
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    const result = await work;
    const published = result.visualOutput
      ? await publishObservationPage(new RefStore(), f.cdp, 4, { output: result.visualOutput })
      : result;
    if (!("text" in published)) throw new Error(published.message);
    expect(published.text).toContain("geometry incomplete");
    expect(published.text).toContain("main");
    expect(result.frames.map((frame) => frame.frameId)).toContain("main");
    expect(result.hoverProbe?.performed).toBe(false);
    expect(f.attempted).toHaveLength(before);
  });

  it.each([
    "abort",
    "reattach",
  ])("does not degrade %s while optional layout is pending", async (change) => {
    const f = pendingLayoutFixture();
    const controller = new AbortController();
    const work = captureObservationFacts(f.cdp, 4, controller.signal);
    const rejected = expect(work).rejects.toThrow(
      change === "abort" ? "aborted" : "document identity",
    );
    await f.layoutStarted;
    if (change === "abort") controller.abort();
    else f.cdp.getAttachmentId = () => "replacement";
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await rejected;
  });

  it("still rejects a document replaced during successful optional layout", async () => {
    const after: NonNullable<Parameters<typeof fixture>[0]>["after"] = {};
    const f = pendingLayoutFixture({ after });
    const work = captureObservationFacts(f.cdp, 4);
    const rejected = expect(work).rejects.toThrow("document identity");
    await f.layoutStarted;
    after.main = { element: 999 };
    f.finish({});
    await rejected;
  });

  it("rejects unverified root identity before starting optional layout", async () => {
    const f = pendingLayoutFixture({ after: { main: { unreadable: true } } });
    await expect(captureObservationFacts(f.cdp, 4)).rejects.toThrow("document identity");
    expect(f.attempted).not.toContain("Page.getLayoutMetrics");
  });
});

describe("captureObservationFacts", () => {
  it("requires full geometry for negative text boxes, shadow canvases and embedded documents", () => {
    const doc = {
      nodes: { nodeName: [0, 1] },
      layout: {
        bounds: [
          [0, 0, 200, 800],
          [10, 0, 20, 20],
        ],
      },
    };
    const snapshot = { strings: ["HTML", "#text"], documents: [doc] };
    expect(canUseSceneSnapshot(snapshot)).toBe(true);
    for (const tag of ["CaNvAs", "IFRAME", "frame"]) {
      expect(canUseSceneSnapshot({ ...snapshot, strings: ["HTML", tag] })).toBe(false);
    }
    expect(canUseSceneSnapshot({ ...snapshot, documents: [doc, doc] })).toBe(false);
    for (const bounds of [
      [-1000, 0, 20, 20],
      [0, -1000, 20, 20],
    ]) {
      doc.layout.bounds[1] = bounds;
      expect(canUseSceneSnapshot(snapshot)).toBe(false);
    }
  });

  it("requires a complete local frame tree and checks each child's geometry", () => {
    const page = (child?: number) => ({
      nodes: {
        nodeName: child === undefined ? [0] : [0, 1],
        contentDocumentIndex: child === undefined ? undefined : { index: [1], value: [child] },
      },
      layout: { bounds: [[0, 0, 100, 80]] },
    });
    const root = page(1);
    const nested = page(2);
    const leaf = page();
    const snapshot = {
      strings: ["HTML", "IFRAME", "CANVAS"],
      documents: [root, nested, leaf],
    };
    expect(canUseSceneSnapshot(snapshot, 3)).toBe(true);
    expect(canUseSceneSnapshot(snapshot, 2)).toBe(false);
    for (const documents of [
      [root, page(1), leaf],
      [root, page(3), leaf],
      [root, page(), page(2)],
      [root, page(), leaf],
    ]) {
      expect(canUseSceneSnapshot({ ...snapshot, documents }, 3)).toBe(false);
    }
    leaf.nodes.nodeName.push(1);
    expect(canUseSceneSnapshot(snapshot, 3)).toBe(false);
    leaf.nodes.nodeName[1] = 2;
    expect(canUseSceneSnapshot(snapshot, 3)).toBe(false);
    leaf.nodes.nodeName.pop();
    leaf.layout.bounds[0][1] = -900;
    expect(canUseSceneSnapshot(snapshot, 3)).toBe(false);
  });

  it("checks the current DOM before omitting canvas geometry and resets the hint on navigation", async () => {
    const page = { frames: [{ frameId: "main" }], canvas: false };
    const { cdp, logs } = fixture(page);
    const lease = new AccessibilityLease(4);
    const capture = () =>
      captureObservationFacts(cdp, 4, undefined, undefined, {
        accessibilityLease: lease,
        includeVisualFacts: true,
      });
    const snapshots = () => logs.filter((call) => call.method === "DOMSnapshot.captureSnapshot");
    try {
      const cold = await capture();
      const warm = await capture();
      expect(snapshots().map((call) => call.params.includeDOMRects)).toEqual([true, false]);
      expect(snapshots()[1].params.computedStyles).toEqual(SCENE_SNAPSHOT.computedStyles);
      const scene = (facts: typeof cold) =>
        buildSemanticVomScene({
          documents: semanticCapture(facts).documents,
          viewport: facts.viewport,
          rootFrameId: facts.rootFrameId,
        });
      expect(scene(warm)).toEqual(scene(cold));
      lease.markNeedsEnable();
      await capture();
      expect(snapshots().at(-1)?.params.includeDOMRects).toBe(true);
      page.canvas = true;
      logs.length = 0;
      const canvas = await capture();
      expect(snapshots().map((call) => call.params.includeDOMRects)).toEqual([false, true]);
      expect(logs.filter((call) => call.method === "Accessibility.getFullAXTree")).toHaveLength(1);
      expect((await discoverVisualCandidates(canvas)).candidates).toHaveLength(1);
      await capture();
      expect(snapshots().map((call) => call.params.includeDOMRects)).toEqual([false, true, true]);
    } finally {
      await lease.dispose();
    }
  });

  it.each([
    "root",
    "oopif:remote",
  ])("reads both leased AX trees while the %s snapshot is in flight", async (processKey) => {
    const f = fixture({
      frames: [
        { frameId: "main" },
        {
          frameId: "child",
          parentFrameId: "main",
          ownerBackendNodeId: 3,
          processKey,
        },
      ],
    });
    const lease = new AccessibilityLease(4);
    const capture = () =>
      captureObservationFacts(f.cdp, 4, undefined, undefined, { accessibilityLease: lease });
    await capture();
    f.logs.length = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = f.cdp.sendToFrame;
    f.cdp.sendToFrame = async <T>(
      handle: FrameDocumentHandle | FrameNodeHandle,
      method: string,
      params?: object,
      guard?: CdpDispatchGuard,
    ) => {
      const reply = await send<T>(handle, method, params, guard);
      if (method === "DOMSnapshot.captureSnapshot") await pending;
      return reply;
    };
    const result = capture();
    const calls = () => f.logs.filter((call) => call.method === "Accessibility.getFullAXTree");
    try {
      try {
        await vi.waitFor(() => expect(calls()).toHaveLength(2));
        expect(f.logs.some((call) => call.method === "Page.createIsolatedWorld")).toBe(false);
      } finally {
        release();
      }
      const facts = await result;
      expect(calls()).toHaveLength(2);
      expect(facts.documents.map((doc) => doc.axNodes[0].frameId)).toEqual(["main", "child"]);
    } finally {
      await result.catch(() => {});
      await lease.dispose();
    }
  });

  it.each([
    "DOMSnapshot.captureSnapshot",
    "Accessibility.getFullAXTree",
  ])("starts both root reads and drains the slower %s before any follow-up read", async (slower) => {
    const { cdp, logs } = fixture({ frames: [{ frameId: "main" }], form: true });
    const original = cdp.sendToFrame;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    cdp.sendToFrame = async <T>(
      handle: FrameDocumentHandle | FrameNodeHandle,
      method: string,
      params?: object,
      guard?: CdpDispatchGuard,
    ) => {
      const result = await original<T>(handle, method, params, guard);
      if (method === slower) await blocked;
      return result;
    };
    const capture = captureObservationFacts(cdp, 4);
    try {
      await vi.waitFor(() => {
        expect(logs.map((call) => call.method)).toContain("DOMSnapshot.captureSnapshot");
        expect(logs.map((call) => call.method)).toContain("Accessibility.getFullAXTree");
      });
      expect(
        logs.some(({ method }) =>
          [
            "Runtime.evaluate",
            "DOM.getDocument",
            "Page.createIsolatedWorld",
            "Accessibility.disable",
          ].includes(method),
        ),
      ).toBe(false);
    } finally {
      release();
    }
    const facts = await capture;
    expect(facts.documents[0].identity).toBeDefined();
    expect(facts.documents[0].axNodes).toHaveLength(1);
    expect(facts.documents[0].domNodes.some((node) => node.formValue === "typed:main")).toBe(true);
    expect(logs.filter((c) => c.method === "Accessibility.getFullAXTree")).toHaveLength(1);
  });

  it.each([
    "DOMSnapshot.captureSnapshot",
    "Accessibility.getFullAXTree",
  ])("stops after a paired root %s timeout even when the other read fails softly", async (timedOut) => {
    const { cdp, logs } = fixture({ frames: [{ frameId: "main" }], form: true });
    const original = cdp.sendToFrame;
    const attempts: string[] = [];
    cdp.sendToFrame = async (handle, method, params, guard) => {
      attempts.push(method);
      if (method === timedOut)
        throw new CdpReadTimeoutError(method, 4, CAPTURE_READ_TIMEOUT_MS, "root");
      if (method === "DOMSnapshot.captureSnapshot" || method === "Accessibility.getFullAXTree")
        throw new Error("no reply data");
      return original(handle, method, params, guard);
    };
    const lease = new AccessibilityLease(4);
    await expect(
      captureObservationFacts(cdp, 4, undefined, undefined, { accessibilityLease: lease }),
    ).rejects.toMatchObject({ name: "CdpReadTimeoutError", method: timedOut });
    await lease.release(cdp);
    expect(attempts.slice(-2)).toEqual([
      "DOMSnapshot.captureSnapshot",
      "Accessibility.getFullAXTree",
    ]);
    expect(logs.every(({ method }) => method.endsWith(".enable"))).toBe(true);
  });

  it.each([
    "DOMSnapshot.captureSnapshot",
    "Accessibility.enable",
    "Accessibility.getFullAXTree",
  ])("retains the other source without retrying a recoverable root %s failure", async (method) => {
    const { cdp, logs } = fixture({ frames: [{ frameId: "main" }], fail: "main:" + method });
    const facts = await captureObservationFacts(cdp, 4);
    const domFailed = method === "DOMSnapshot.captureSnapshot";
    expect(facts.documents[0].domNodes.length > 0).toBe(!domFailed);
    expect(facts.documents[0].axNodes.length > 0).toBe(domFailed);
    expect(logs.filter((call) => call.method === method)).toHaveLength(1);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({ stage: domFailed ? "dom" : "ax" }),
    );
  });

  it("drains a cancelled parallel read before releasing accessibility", async () => {
    const { cdp, logs } = fixture({ frames: [{ frameId: "main" }] });
    const original = cdp.sendToFrame;
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const controller = new AbortController();
    cdp.sendToFrame = async <T>(
      handle: FrameDocumentHandle | FrameNodeHandle,
      method: string,
      params?: object,
      guard?: CdpDispatchGuard,
    ) => {
      const value = await original<T>(handle, method, params, guard);
      if (method === "Accessibility.getFullAXTree") await blocked;
      if (method === "DOMSnapshot.captureSnapshot") controller.abort();
      return value;
    };
    const result = expect(captureObservationFacts(cdp, 4, controller.signal)).rejects.toMatchObject(
      { name: "AbortError" },
    );
    try {
      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
      expect(logs.at(-1)?.method).toBe("Accessibility.getFullAXTree");
    } finally {
      finish();
    }
    await result;
    expect(logs.at(-1)?.method).toBe("Accessibility.disable");
  });

  it("isolates an ancestor session timeout encountered while projecting a nested OOPIF", async () => {
    const f = fixture({
      frames: [
        { frameId: "main" },
        {
          frameId: "outer",
          parentFrameId: "main",
          ownerBackendNodeId: 4,
          processKey: "oopif:outer",
        },
        {
          frameId: "inner",
          parentFrameId: "outer",
          ownerBackendNodeId: 2,
          processKey: "oopif:inner",
        },
      ],
    });
    const original = f.cdp.sendToFrame;
    f.cdp.sendToFrame = async (handle, method, params, guard) => {
      if (f.processForHandle(handle) === "oopif:outer" && method === "DOM.getBoxModel")
        throw new CdpReadTimeoutError(method, 4, CAPTURE_READ_TIMEOUT_MS, "oopif:outer");
      return original(handle, method, params, guard);
    };
    f.cdp.send = (tabId, method, params, signal) =>
      f.cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    const facts = await captureObservationFacts(f.cdp, 4);
    expect(facts.documents.map((document) => document.frame.frameId)).toEqual(["main"]);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({
        tabId: 4,
        processKey: "oopif:outer",
        reason: "capture-unavailable",
      }),
    );
  });
  it.each([
    "DOMSnapshot.captureSnapshot",
    "Accessibility.getFullAXTree",
  ])("keeps healthy documents after a child %s timeout without fallback reads", async (method) => {
    const f = fixture();
    const original = f.cdp.sendToFrame;
    const attempted: string[] = [];
    f.cdp.sendToFrame = async (handle, name, params, guard) => {
      if (f.processForHandle(handle) === "oopif:remote") {
        attempted.push(name);
        if (name === method)
          throw new CdpReadTimeoutError(name, 4, CAPTURE_READ_TIMEOUT_MS, "oopif:remote");
      }
      return original(handle, name, params, guard);
    };
    f.cdp.send = (tabId, name, params, signal) =>
      f.cdp.sendToFrame(toRootFrameHandle(tabId), name, params, signal ? { signal } : undefined);
    const facts = await captureObservationFacts(f.cdp, 4);
    expect(facts.documents.map((document) => document.frame.frameId)).toEqual([
      "main",
      "same",
      "nested",
    ]);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({
        tabId: 4,
        processKey: "oopif:remote",
        reason: "capture-unavailable",
      }),
    );
    expect(attempted.at(-1)).toBe(method);
    expect(attempted).not.toContain("DOM.getDocument");
  });

  it("reports omitted frame-tree subtrees without recapturing them", async () => {
    const f = fixture();
    const graph = await f.cdp.getFrameDocuments(4);
    const remote = graph.frames.find((frame) => frame.frameId === "remote")!;
    f.cdp.getFrameDocuments = async () => ({
      ...graph,
      frames: graph.frames.filter((frame) => frame !== remote),
      unavailableFrames: [
        {
          frameId: remote.frameId,
          parentFrameId: remote.parentFrameId,
          url: remote.url,
          processKey: remote.processKey,
          isOutOfProcess: remote.isOutOfProcess,
        },
      ],
    });
    const facts = await captureObservationFacts(f.cdp, 4);
    expect(facts.documents.some((document) => document.frame.frameId === "remote")).toBe(false);
    expect(facts.issues).toContainEqual({
      tabId: remote.handle.tabId,
      processKey: remote.processKey,
      frameId: "remote",
      stage: "dom",
      reason: "capture-unavailable",
    });
    expect(f.logs.some((call) => call.processKey === "oopif:remote")).toBe(false);
  });
  it("normalizes snapshot-owned root scroll instead of mixing in stale CSS scroll", async () => {
    const { cdp } = fixture({ frames: [{ frameId: "main" }] });
    const original = cdp.sendToFrame;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      if (method === "Page.getLayoutMetrics")
        return {
          visualViewport: { clientWidth: 2000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800, pageX: 999, pageY: 999 },
        } as never;
      const reply = await original(handle, method, params, guard);
      if (method === "DOMSnapshot.captureSnapshot") {
        const doc = (reply as SnapshotReply).documents![0];
        doc.scrollOffsetX = 40;
        doc.scrollOffsetY = 200;
        doc.layout!.bounds![1] = [200, 800, 240, 80];
      }
      return reply as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.documents[0].domNodes.find((node) => node.backendNodeId === 2)).toMatchObject({
      localRect: { x: 80, y: 300, w: 120, h: 40 },
      rect: { x: 80, y: 300, w: 120, h: 40 },
      rendered: true,
    });
    expect(facts.issues).toEqual([]);
  });

  it("collects each target once and scopes equal backend IDs", async () => {
    const { cdp, logs } = fixture();
    const facts = await captureObservationFacts(cdp, 4);
    expect(logs.filter((call) => call.method === "DOMSnapshot.captureSnapshot")).toHaveLength(2);
    expect(logs.filter((call) => call.method === "Accessibility.enable")).toHaveLength(2);
    expect(logs.filter((call) => call.method === "Accessibility.getFullAXTree")).toHaveLength(4);
    expect(facts.documents.every((doc) => doc.identity)).toBe(true);
    expect(logs.filter((call) => call.method === "DOM.describeNode")).toHaveLength(0);
    expect(logs.filter((call) => call.method === "Page.createIsolatedWorld")).toHaveLength(8);
    const main = facts.documents.find((doc) => doc.frame.frameId === "main")!;
    const remote = facts.documents.find((doc) => doc.frame.frameId === "remote")!;
    expect(main.index.nodes.get(2)).not.toBe(remote.index.nodes.get(2));
    expect(main.index.nodes.get(2)?.parentBackendNodeId).toBe(1);
    expect(main.index.nodes.get(10001)?.nodeType).toBe(10);
    expect(remote.axNodes[0].frameId).toBe("remote");
    expect(main.index.nodes.get(2)).toBe(main.domNodes.find((node) => node.backendNodeId === 2));
    expect(facts.finishedAt).toBeGreaterThanOrEqual(facts.startedAt);
  });

  it.each([
    { element: 99 },
    { missing: true },
  ])("isolates changed child identity %j and dependent descendants", async (change) => {
    const { cdp } = fixture({ after: { same: change } });
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual(["main", "remote"]);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({ frameId: "same", reason: "document-changed" }),
    );
  });

  it.each([
    { after: { main: { element: 99 } } },
    { attachmentChanged: true },
  ])("rejects a root replacement or reattachment %j", async (options) => {
    await expect(captureObservationFacts(fixture(options).cdp, 4)).rejects.toThrow(
      "document identity",
    );
  });

  it.each([
    "main",
    "same",
  ])("does not publish a previously identified %s document after identity reads fail", async (frameId) => {
    const { cdp } = fixture({ after: { [frameId]: { unreadable: true } } });
    if (frameId === "main")
      await expect(captureObservationFacts(cdp, 4)).rejects.toThrow("document identity");
    else {
      const facts = await captureObservationFacts(cdp, 4);
      expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual(["main", "remote"]);
      expect(facts.issues).toContainEqual(
        expect.objectContaining({ frameId, reason: "identity-unavailable" }),
      );
    }
  });

  it("validates newly discovered snapshot documents without a pre-snapshot identity read", async () => {
    const { cdp, logs } = fixture();
    const graph = await cdp.getFrameDocuments(4);
    cdp.getFrameDocuments = async () => ({ ...graph, frames: graph.frames.slice(0, 1) });
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual(["main", "same", "nested"]);
    expect(
      logs.filter((c) => c.method === "Accessibility.getFullAXTree").map((c) => c.params.frameId),
    ).toEqual(["main", "same", "nested"]);
    expect(facts.documents.every((doc) => doc.identity)).toBe(true);
    expect(logs.filter((call) => call.method === "Page.createIsolatedWorld")).toHaveLength(6);
    expect(logs.findIndex((call) => call.method === "Page.createIsolatedWorld")).toBeGreaterThan(
      logs.findIndex((call) => call.method === "Accessibility.getFullAXTree"),
    );
  });

  it("rejects a snapshot root that no longer matches the current frame root", async () => {
    const f = fixture();
    const { cdp } = f;
    const original = cdp.sendToFrame;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      const result = await original(handle, method, params, guard);
      if (method === "DOMSnapshot.captureSnapshot" && f.processForHandle(handle) === "root") {
        const snapshot = result as {
          documents: { frameId: string; nodes: { backendNodeId: number[] } }[];
        };
        snapshot.documents[0].nodes.backendNodeId[2] = 999;
      }
      return result as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await expect(captureObservationFacts(cdp, 4)).rejects.toThrow("document identity");
  });

  it("starts after-identity reads only after every target finishes and propagates cancellation during identity cleanup", async () => {
    const f = fixture();
    const { cdp, logs } = f;
    const controller = new AbortController();
    const original = cdp.sendToFrame;
    let identityCleanup = 0;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      if (method === "Page.createIsolatedWorld") {
        expect(logs.filter((call) => call.method === "Accessibility.getFullAXTree")).toHaveLength(
          4,
        );
      }
      const result = await original(handle, method, params, guard);
      if (
        method === "Runtime.releaseObjectGroup" &&
        String((params as { objectGroup?: string })?.objectGroup).startsWith(
          "bsk-document-identity-",
        ) &&
        f.processForHandle(handle) === "oopif:remote"
      ) {
        if (++identityCleanup === 1) controller.abort();
      }
      return result as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await expect(captureObservationFacts(cdp, 4, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(identityCleanup).toBe(1);
  });

  it.each([
    1, 10, 100,
  ])("bounds identity reads for %i same-target documents after snapshot and AX collection", async (count) => {
    const frames: FixtureFrameSpec[] = Array.from({ length: count }, (_, i) => ({
      frameId: `frame-${i}`,
      ...(i ? { parentFrameId: "frame-0", ownerBackendNodeId: 90000 + i } : {}),
    }));
    const { cdp, logs } = fixture({ frames });
    const original = cdp.sendToFrame;
    let active = 0;
    let peak = 0;
    let released = 0;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      if (method === "Page.createIsolatedWorld") {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        expect(active).toBe(0);
        expect(released).toBe(0);
      }
      if (method === "Page.createIsolatedWorld") {
        expect(logs.filter((call) => call.method === "Accessibility.getFullAXTree")).toHaveLength(
          count,
        );
      }
      const result = await original(handle, method, params, guard);
      if (
        method === "Runtime.releaseObjectGroup" &&
        String((params as { objectGroup?: string })?.objectGroup).startsWith(
          "bsk-document-identity-",
        )
      ) {
        active--;
        released++;
      }
      return result as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.documents.every((doc) => doc.identity)).toBe(true);
    expect(peak).toBe(Math.min(count, 4));
    expect(active).toBe(0);
    expect(released).toBe(count * 2);
    for (const method of [
      "Page.createIsolatedWorld",
      "Runtime.evaluate",
      "Runtime.releaseObjectGroup",
    ])
      expect(logs.filter((call) => call.method === method)).toHaveLength(count * 2);
    expect(logs.filter((call) => call.method === "DOMSnapshot.captureSnapshot")).toHaveLength(1);
    expect(logs.filter((call) => call.method === "Page.getFrameTree")).toHaveLength(0);
  });

  it("joins identity cleanup on cancellation without starting queued frames", async () => {
    const frames: FixtureFrameSpec[] = Array.from({ length: 5 }, (_, i) => ({
      frameId: `frame-${i}`,
      ...(i ? { parentFrameId: "frame-0", ownerBackendNodeId: 90000 + i } : {}),
    }));
    const { cdp, logs } = fixture({ frames });
    const original = cdp.sendToFrame;
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const blocked = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let held = 0;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      const result = await original(handle, method, params, guard);
      if (
        method === "Runtime.releaseObjectGroup" &&
        String((params as { objectGroup?: string })?.objectGroup).startsWith(
          "bsk-document-identity-",
        )
      ) {
        if (++held === 4) ready();
        await gate;
      }
      return result as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    let settled = false;
    const pending = captureObservationFacts(cdp, 4, controller.signal).finally(() => {
      settled = true;
    });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await blocked;
    controller.abort();
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await rejected;
    expect(held).toBe(4);
    expect(logs.filter((call) => call.method === "Page.createIsolatedWorld")).toHaveLength(4);
  });

  it.each([
    [{ after: { same: { element: 99 } } }, "omitted", false],
    [{ after: { same: { unreadable: true } } }, "omitted", false],
    [{ missingIdentity: true }, "document identity unverified", true],
    [{}, "", true],
  ] as const)("publishes identity integrity without silently losing content %j", async (options, notice, retained) => {
    const { cdp } = fixture(options);
    const result = await captureVomObservation(cdp, 4, "https://example.com");
    expect(result.frames.some((frame) => frame.frameId === "same")).toBe(retained);
    if (notice) expect(result.text).toContain(notice);
    else expect(result.text).not.toContain("identity");
    if (!retained) expect(result.text).not.toContain("document identity unverified");
  });

  it("does not retry failed or missing documents and retains valid AX-only semantics", async () => {
    const { cdp, logs } = fixture({
      fail: "remote:DOMSnapshot.captureSnapshot",
      omitDocument: "same",
    });
    const facts = await captureObservationFacts(cdp, 4);
    const remote = facts.documents.find((doc) => doc.frame.frameId === "remote")!;
    expect(remote.domNodes).toHaveLength(0);
    expect(remote.axNodes).toHaveLength(1);
    expect(logs.filter((call) => call.method === "DOMSnapshot.captureSnapshot")).toHaveLength(2);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({ frameId: "same", stage: "dom", reason: "capture-unavailable" }),
    );
    expect(facts.issues).toContainEqual(
      expect.objectContaining({
        tabId: 4,
        processKey: "oopif:remote",
        stage: "dom",
      }),
    );
  });

  it("keeps missing identity explicit without manufacturing a verified document", async () => {
    const facts = await captureObservationFacts(fixture({ missingIdentity: true }).cdp, 4);
    expect(facts.documents.every((doc) => !doc.identity)).toBe(true);
    expect(facts.issues.filter((issue) => issue.reason === "identity-unverified")).toHaveLength(4);
  });

  it("excludes overlay AX in its own document without excluding equal IDs elsewhere", async () => {
    const facts = await captureObservationFacts(fixture({ overlay: "remote" }).cdp, 4);
    const { documents } = semanticCapture(facts);
    const graph = buildSemanticGraph({
      documents,
      viewport: facts.viewport,
      rootFrameId: facts.rootFrameId,
    });
    expect(
      [...graph.nodes.values()].find(
        (node) => node.frameId === "remote" && node.backendNodeId === 2,
      )?.excluded,
    ).toBe(true);
    expect(
      [...graph.nodes.values()].find((node) => node.frameId === "main" && node.backendNodeId === 2)
        ?.excluded,
    ).toBe(false);
  });

  it.each([
    "cancel",
    "worker-abort",
  ] as const)("joins target cleanup and stops claiming targets after %s", async (mode) => {
    const frames: FixtureFrameSpec[] = Array.from({ length: 5 }, (_, i) => ({
      frameId: `f${i}`,
      ...(i ? { processKey: `oopif:s${i}` } : {}),
    }));
    const f = fixture({ frames });
    const { cdp } = f;
    const original = cdp.sendToFrame;
    const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    const calls: Array<{ target: string; method: string }> = [];
    let release: (() => void) | undefined;
    let released = false;
    const sendToFrame: CdpRunner["sendToFrame"] = async <T>(
      handle: FrameDocumentHandle | FrameNodeHandle,
      method: string,
      params?: object,
      guard?: CdpDispatchGuard,
    ) => {
      const processKey = f.processForHandle(handle);
      const shortKey = processKey === "root" ? "main" : processKey.replace(/^oopif:/, "");
      calls.push({ target: shortKey, method });
      if (method === "DOMSnapshot.captureSnapshot" && processKey !== "root") {
        await new Promise<void>((resolve, reject) => pending.set(shortKey, { resolve, reject }));
      }
      if (method === "Runtime.releaseObjectGroup") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        released = true;
      }
      const result = await original<T>(handle, method, params, guard);
      if (method === "DOMSnapshot.captureSnapshot" && processKey === "root")
        (result as { strings: string[] }).strings[2] = "input";
      return result;
    };
    cdp.sendToFrame = sendToFrame;
    cdp.send = (tabId, method, params, signal) =>
      sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    const controller = new AbortController();
    let settled = false;
    const capture = captureObservationFacts(cdp, 4, controller.signal);
    const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
    void capture.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => {
      expect(pending.size).toBe(3);
      expect(release).toBeDefined();
    });
    if (mode === "cancel") controller.abort();
    pending
      .get("s1")!
      .reject(
        mode === "cancel"
          ? new Error("transport closed")
          : new DOMException("target aborted", "AbortError"),
      );
    pending.get("s2")!.resolve();
    pending.get("s3")!.resolve();
    await vi.waitFor(() => {
      if (mode === "worker-abort")
        expect(
          calls.some((call) => call.target === "s3" && call.method === "Accessibility.enable"),
        ).toBe(true);
      else
        expect(
          calls.some(
            (call) => call.target === "s3" && call.method === "DOMSnapshot.captureSnapshot",
          ),
        ).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(released).toBe(false);
    expect(calls.some((call) => call.target === "s4")).toBe(false);
    if (mode === "cancel")
      expect(
        calls.some(
          (call) => call.method === "Accessibility.enable" || call.method === "DOM.getDocument",
        ),
      ).toBe(false);
    release!();
    await rejected;
    expect(released).toBe(true);
    expect(calls.some((call) => call.target === "s4")).toBe(false);
  });

  it("bounds collection across many targets and stops scheduling after cancellation", async () => {
    const frames: FixtureFrameSpec[] = Array.from({ length: 12 }, (_, i) => ({
      frameId: `f${i}`,
      ...(i ? { processKey: `oopif:s${i}` } : {}),
    }));
    const { cdp } = fixture({ frames });
    let active = 0,
      peak = 0;
    const original = cdp.sendToFrame;
    const sendToFrame: CdpRunner["sendToFrame"] = async (handle, method, params, guard) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await original(handle, method, params, guard);
      } finally {
        active--;
      }
    };
    cdp.sendToFrame = sendToFrame;
    cdp.send = (tabId, method, params, signal) =>
      sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await captureObservationFacts(cdp, 4);
    // This fixture has no frame edges, so no concurrent owner requests.
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    const controller = new AbortController();
    controller.abort();
    await expect(captureObservationFacts(cdp, 4, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(active).toBe(0);
  });
});

function childSnapshot(frameId: string, backendNodeId: number) {
  const strings = [frameId, "body", "button", "static", "auto", "pointer"];
  return {
    strings,
    documents: [
      {
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        frameId,
        nodes: {
          parentIndex: [-1, 0],
          nodeName: [1, 2],
          backendNodeId: [backendNodeId - 1, backendNodeId],
          attributes: [[], []],
        },
        layout: {
          nodeIndex: [0, 1],
          styles: [
            [3, 4, 4],
            [3, 4, 5],
          ],
          bounds: [
            [0, 0, 300, 200],
            [10, 20, 100, 40],
          ],
          paintOrders: [0, 1],
        },
      },
    ],
  };
}

describe("OOPIF capture", () => {
  it("captures and positions multiple OOPIF documents missing from the root snapshot", async () => {
    const rootSend = vi.fn(async (_tabId: number, method: string, params?: object) => {
      if (
        method === "Accessibility.enable" ||
        method === "DOMSnapshot.enable" ||
        method === "Accessibility.disable"
      )
        return {};
      if (method === "DOMSnapshot.captureSnapshot") return childSnapshot("main", 1);
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "DOM.getBoxModel") {
        const backendNodeId = (params as { backendNodeId?: number })?.backendNodeId;
        const x = backendNodeId === 10 ? 50 : 500;
        return { model: { content: [x, 100, x + 300, 100, x + 300, 300, x, 300] } };
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { width: 300, height: 200 } } };
      if (method === "Runtime.releaseObjectGroup" || method === "Runtime.releaseObject") return {};
      if (method === "DOM.resolveNode") return { object: { objectId: "iframe-owner" } };
      if (method === "Runtime.callFunctionOn")
        return { result: { value: { width: 300, height: 200 } } };
      throw new Error(`unexpected root ${method}`);
    });
    const sendToFrame = vi.fn(
      async (handle: FrameDocumentHandle | FrameNodeHandle, method: string, params?: object) => {
        if (!handle.frameId || handle.frameId === "main")
          return rootSend(handle.tabId, method, params);
        if (method === "Runtime.evaluate")
          return { result: { value: { width: 300, height: 200 } } };
        if (method === "Runtime.releaseObjectGroup" || method === "Accessibility.disable")
          return {};
        if (method === "Page.getLayoutMetrics") {
          return {
            visualViewport: { clientWidth: 1000 },
            cssVisualViewport: { clientWidth: 1000, scale: 1 },
            cssLayoutViewport: { clientWidth: 300, clientHeight: 200, pageX: 0, pageY: 0 },
          };
        }
        if (method === "DOMSnapshot.enable" || method === "Accessibility.enable") return {};
        if (method === "DOMSnapshot.captureSnapshot") {
          return handle.frameId === "left"
            ? childSnapshot("left", 101)
            : childSnapshot("right", 201);
        }
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        throw new Error(`unexpected ${method}`);
      },
    );
    const cdp: CdpRunner = createStubCdpRunner({
      send: rootSend as CdpRunner["send"],
      sendToFrame: sendToFrame as unknown as CdpRunner["sendToFrame"],
      hasOwnFrameTarget: (_tabId, frameId) => frameId === "left" || frameId === "right",
      getFrameDocuments: vi.fn(async () => ({
        rootFrameId: "main",
        frames: [
          makeFrame({ frameId: "main" }),
          makeFrame({
            frameId: "left",
            parentFrameId: "main",
            ownerBackendNodeId: 10,
            processKey: "oopif:left",
          }),
          makeFrame({
            frameId: "right",
            parentFrameId: "main",
            ownerBackendNodeId: 20,
            processKey: "oopif:right",
          }),
        ],
      })),
    });

    const { documents: trees } = semanticCapture(await captureObservationFacts(cdp, 4));

    expect(trees.map((tree) => tree.frameId)).toEqual(["main", "left", "right"]);
    expect(
      trees
        .find((doc) => doc.frameId === "left")
        ?.domNodes?.find((node) => node.backendNodeId === 101)?.rect,
    ).toEqual({ x: 60, y: 120, w: 100, h: 40 });
    expect(
      trees
        .find((doc) => doc.frameId === "right")
        ?.domNodes?.find((node) => node.backendNodeId === 201)?.rect,
    ).toEqual({ x: 510, y: 120, w: 100, h: 40 });
    expect(
      new Map(
        trees
          .filter((doc) => doc.ownerBackendNodeId !== undefined)
          .map((doc) => [doc.frameId, doc.ownerBackendNodeId]),
      ),
    ).toEqual(
      new Map([
        ["left", 10],
        ["right", 20],
      ]),
    );
    expect(
      new Map(
        trees.filter((doc) => doc.parentFrameId).map((doc) => [doc.frameId, doc.parentFrameId]),
      ),
    ).toEqual(
      new Map([
        ["left", "main"],
        ["right", "main"],
      ]),
    );
  });

  it("retains nested owner failures when merging a captured OOPIF", async () => {
    const child = childSnapshot("child", 101);
    const nested = childSnapshot("nested", 201);
    const document = child.documents[0];
    const snapshot = {
      strings: child.strings,
      documents: [
        {
          ...document,
          nodes: { ...document.nodes, contentDocumentIndex: { index: [1], value: [1] } },
        },
        nested.documents[0],
      ],
    };
    const reply = async (target: unknown, method: string) => {
      const isRoot =
        typeof target === "number" ||
        !(target as FrameDocumentHandle).frameId ||
        (target as FrameDocumentHandle).frameId === "main";
      if (method === "Page.getLayoutMetrics")
        return {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 300, clientHeight: 200 },
        };
      if (method === "DOMSnapshot.captureSnapshot")
        return isRoot ? childSnapshot("main", 11) : snapshot;
      if (method === "DOM.getBoxModel")
        return { model: { content: [50, 100, 350, 100, 350, 300, 50, 300] } };
      if (method === "DOM.resolveNode" && !isRoot) throw new Error("nested owner replaced");
      if (method === "DOM.resolveNode") return { object: { objectId: "root-owner" } };
      if (method === "Runtime.callFunctionOn")
        return { result: { value: { width: 300, height: 200 } } };
      return {};
    };
    const cdp: CdpRunner = createStubCdpRunner({
      send: vi.fn(reply) as CdpRunner["send"],
      sendToFrame: vi.fn(reply) as unknown as CdpRunner["sendToFrame"],
      hasOwnFrameTarget: (_tabId, frameId) => frameId === "child" || frameId === "nested",
      getFrameDocuments: vi.fn(async () => ({
        rootFrameId: "main",
        frames: [
          makeFrame({ frameId: "main" }),
          makeFrame({
            frameId: "nested",
            parentFrameId: "child",
            ownerBackendNodeId: 101,
            processKey: "oopif:child",
          }),
          makeFrame({
            frameId: "child",
            parentFrameId: "main",
            ownerBackendNodeId: 10,
            processKey: "oopif:child",
          }),
        ],
      })),
    });
    const captured = await captureObservationFacts(cdp, 4);
    expect(
      captured.issues
        .filter((issue) => issue.projectionIssue)
        .map((issue) => issue.projectionIssue),
    ).toEqual([
      {
        status: "unavailable",
        source: {
          process: frameProcessBoundary(
            makeFrame({
              frameId: "child",
              parentFrameId: "main",
              ownerBackendNodeId: 10,
              processKey: "oopif:child",
            }),
          ),
          frameId: "nested",
        },
        ownerBackendNodeId: 101,
      },
    ]);
    expect(
      captured.documents.find((doc) => doc.frame.frameId === "nested")?.domNodes[1],
    ).toMatchObject({
      rect: null,
      localRect: { x: 10, y: 20, w: 100, h: 40 },
    });
  });

  it("keeps OOPIF semantics when viewport projection is unavailable", async () => {
    const rootSend = vi.fn(async (_tabId: number, method: string) => {
      if (
        method === "Accessibility.enable" ||
        method === "DOMSnapshot.enable" ||
        method === "Accessibility.disable" ||
        method === "Runtime.releaseObjectGroup"
      )
        return {};
      if (method === "DOMSnapshot.captureSnapshot") return childSnapshot("main", 1);
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "DOM.getBoxModel") throw new Error("owner geometry unavailable");
      if (method === "Runtime.evaluate") return {};
      if (method === "Page.getLayoutMetrics") {
        return {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        };
      }
      throw new Error(`unexpected root ${method}`);
    });
    const cdp: CdpRunner = createStubCdpRunner({
      send: rootSend as CdpRunner["send"],
      sendToFrame: vi.fn(async (handle: FrameDocumentHandle | FrameNodeHandle, method: string) => {
        if (!handle.frameId || handle.frameId === "main") return rootSend(handle.tabId, method);
        if (method === "Page.getLayoutMetrics") throw new Error("viewport unavailable");
        if (
          method === "DOMSnapshot.enable" ||
          method === "Accessibility.enable" ||
          method === "Accessibility.disable" ||
          method === "Runtime.releaseObjectGroup" ||
          method === "Runtime.evaluate"
        )
          return {};
        if (method === "DOMSnapshot.captureSnapshot") return childSnapshot("child", 101);
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "button",
                backendDOMNodeId: 101,
                role: { type: "role", value: "button" },
                name: { type: "computedString", value: "Continue" },
              },
            ],
          };
        }
        throw new Error(`unexpected ${method}`);
      }) as unknown as CdpRunner["sendToFrame"],
      hasOwnFrameTarget: (_tabId, frameId) => frameId === "child",
      getFrameDocuments: vi.fn(async () => ({
        rootFrameId: "main",
        frames: [
          makeFrame({ frameId: "main" }),
          makeFrame({
            frameId: "child",
            parentFrameId: "main",
            ownerBackendNodeId: 10,
            processKey: "oopif:child",
          }),
        ],
      })),
    });

    const { documents } = semanticCapture(await captureObservationFacts(cdp, 4));
    const childDocument = documents.find((document) => document.frameId === "child");

    expect(childDocument?.axNodes).toEqual([
      expect.objectContaining({ backendDOMNodeId: 101, frameId: "child" }),
    ]);
    expect(childDocument?.domNodes.find((node) => node.backendNodeId === 101)).toEqual(
      expect.objectContaining({ rect: null, localRect: null, rendered: true }),
    );
  });
});

// Six sibling frames and one nested frame exercise scheduling through the real capture entry.
function siblingCaptureFixture(
  beforeReply: (method: string, params: Record<string, unknown>) => Promise<void> = async () => {},
) {
  const document = (id: number, owners: number[], childIndexes: number[]) => ({
    scrollOffsetX: 0,
    scrollOffsetY: 0,
    frameId: `frame-${id}`,
    nodes: {
      parentIndex: [-1, ...owners.map(() => 0)],
      nodeName: [0, ...owners.map(() => 1)],
      backendNodeId: [1000 + id, ...owners],
      attributes: [[], ...owners.map(() => [])],
      contentDocumentIndex: { index: owners.map((_, i) => i + 1), value: childIndexes },
    },
    layout: {
      nodeIndex: [0, ...owners.map((_, i) => i + 1)],
      bounds: [[0, 0, 200, 100], ...owners.map(() => [0, 0, 200, 100])],
    },
  });
  const snapshot = {
    strings: ["body", "iframe"],
    documents: [
      document(0, [100, 101, 102, 103, 104, 105], [1, 2, 3, 4, 5, 6]),
      document(1, [200], [7]),
      ...Array.from({ length: 6 }, (_, i) => document(i + 2, [], [])),
    ],
  };
  let active = 0;
  let peak = 0;
  const send = vi.fn(async (_tabId: number, method: string, params: object = {}) => {
    const args = params as Record<string, unknown>;
    active++;
    peak = Math.max(peak, active);
    try {
      await beforeReply(method, args);
      if (method === "DOMSnapshot.captureSnapshot") return snapshot;
      if (method === "Page.getLayoutMetrics")
        return {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000, scale: 1 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        };
      if (method === "DOM.getBoxModel")
        return { model: { content: [0, 0, 200, 0, 200, 100, 0, 100] } };
      if (method === "DOM.resolveNode") return { object: { objectId: String(args.backendNodeId) } };
      if (method === "Runtime.callFunctionOn")
        return { result: { value: { width: 200, height: 100 } } };
      return {};
    } finally {
      active--;
    }
  });
  const cdp = createStubCdpRunner({ send: send as CdpRunner["send"] });
  return {
    snapshot,
    cdp,
    send,
    peak: () => peak,
    active: () => active,
    measured: () =>
      send.mock.calls
        .filter(([, method]) => method === "DOM.getBoxModel")
        .map(([, , params]) => (params as { backendNodeId: number }).backendNodeId),
  };
}

describe("snapshot document provenance", () => {
  it.each([
    "new-child",
    "new-root",
    "stale-owner",
  ])("retains current snapshot evidence with %s graph data", async (mode) => {
    const f = siblingCaptureFixture();
    const cdp: CdpRunner = {
      ...f.cdp,
      getFrameDocuments: async () => ({
        rootFrameId: mode === "new-root" ? "old-root" : "frame-0",
        frames: [
          makeFrame({ frameId: mode === "new-root" ? "old-root" : "frame-0" }),
          ...(mode === "stale-owner"
            ? [
                makeFrame({
                  frameId: "frame-1",
                  parentFrameId: "frame-0",
                  ownerBackendNodeId: 999,
                }),
              ]
            : []),
        ],
      }),
    };
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.rootFrameId).toBe("frame-0");
    expect(facts.documents.find((doc) => doc.frame.frameId === "frame-1")).toMatchObject({
      frame: { ownerBackendNodeId: 100 },
      domNodes: [
        expect.objectContaining({ rect: { x: 0, y: 0, w: 200, h: 100 } }),
        expect.anything(),
      ],
    });
    expect(
      facts.documents.find((doc) => doc.frame.frameId === "frame-7")?.domNodes[0].rect,
    ).not.toBeNull();
    expect(f.measured()).not.toContain(999);
    expect(
      f.send.mock.calls.filter(([, method]) => method === "DOMSnapshot.captureSnapshot"),
    ).toHaveLength(1);
    expect(
      f.send.mock.calls.some(
        ([, method, params]) =>
          method === "Accessibility.getFullAXTree" &&
          (params as { frameId?: string }).frameId === "frame-7",
      ),
    ).toBe(true);
  });

  it("uses snapshot URLs before graph URLs and limits the caller URL to the root", async () => {
    const f = siblingCaptureFixture();
    f.snapshot.strings.push("https://current.test/page", "https://child.test/page");
    Object.assign(f.snapshot.documents[0], { documentURL: 2 });
    Object.assign(f.snapshot.documents[1], { documentURL: 3 });
    const facts = await captureObservationFacts(
      {
        ...f.cdp,
        getFrameDocuments: async () => ({
          rootFrameId: "frame-0",
          frames: [makeFrame({ frameId: "frame-0", url: "https://old.test/" })],
        }),
      },
      4,
      undefined,
      "https://caller.test/",
    );
    expect(facts.documents.find((doc) => doc.frame.frameId === "frame-0")?.frame.url).toBe(
      "https://current.test/page",
    );
    expect(facts.documents.find((doc) => doc.frame.frameId === "frame-1")?.frame.url).toBe(
      "https://child.test/page",
    );
    expect(
      facts.documents.find((doc) => doc.frame.frameId === "frame-2")?.frame.url,
    ).toBeUndefined();
  });

  it("accepts a migrated snapshot claim without merging AX from the old target", async () => {
    const f = siblingCaptureFixture();
    const cdp: CdpRunner = {
      ...f.cdp,
      hasOwnFrameTarget: (_tabId, frameId) => frameId === "frame-1",
      getFrameDocuments: async () => ({
        rootFrameId: "frame-0",
        frames: [
          makeFrame({ frameId: "frame-0" }),
          makeFrame({
            frameId: "frame-1",
            parentFrameId: "frame-0",
            ownerBackendNodeId: 100,
            processKey: "oopif:old",
          }),
        ],
      }),
      sendToFrame: async <T>(
        handle: FrameDocumentHandle | FrameNodeHandle,
        method: string,
        params?: object,
        guard?: CdpDispatchGuard,
      ): Promise<T> => {
        if (!handle.frameId || handle.frameId !== "frame-1")
          return f.cdp.send<T>(handle.tabId, method, params, guard?.signal);
        return (
          method === "Accessibility.getFullAXTree"
            ? { nodes: [{ nodeId: "stale", role: { value: "button" }, name: { value: "stale" } }] }
            : {}
        ) as T;
      },
    };
    const facts = await captureObservationFacts(cdp, 4);
    const current = facts.documents.find((doc) => doc.frame.frameId === "frame-1");
    expect(current?.frame.processKey).toBe("root");
    expect(current?.domNodes.length).toBeGreaterThan(0);
    expect(current?.axNodes).toEqual([]);
  });

  it.each([
    0, 1,
  ])("rejects duplicate snapshot frame identity at document %i without overwriting", async (index) => {
    const f = siblingCaptureFixture();
    f.snapshot.documents.push(f.snapshot.documents[index]);
    if (index === 0) {
      await expect(captureObservationFacts(f.cdp, 4)).rejects.toThrow(
        "root document ownership is ambiguous",
      );
    } else {
      const facts = await captureObservationFacts(f.cdp, 4);
      expect(facts.documents.map((doc) => doc.frame.frameId)).not.toContain("frame-1");
      expect(facts.documents.map((doc) => doc.frame.frameId)).not.toContain("frame-7");
      expect(
        facts.documents.find((doc) => doc.frame.frameId === "frame-2")?.domNodes.length,
      ).toBeGreaterThan(0);
    }
  });

  it("retains the caller URL in the root AX-only fallback", async () => {
    const cdp: CdpRunner = createStubCdpRunner({
      getFrameDocuments: async () => {
        throw new Error("no graph");
      },
      send: async <T>(_tabId: number, method: string): Promise<T> => {
        if (method === "DOMSnapshot.captureSnapshot") throw new Error("no snapshot");
        return (
          method === "Accessibility.getFullAXTree"
            ? { nodes: [{ nodeId: "root", role: { value: "RootWebArea" } }] }
            : {}
        ) as T;
      },
    });
    const facts = await captureObservationFacts(cdp, 4, undefined, "https://page.test/");
    expect(facts.documents[0].frame.url).toBe("https://page.test/");
    expect(facts.documents[0].axNodes).toHaveLength(1);
  });

  it("retains disconnected document data without inventing top-level geometry", async () => {
    const f = siblingCaptureFixture();
    f.snapshot.documents[0].nodes.contentDocumentIndex = { index: [], value: [] };
    const facts = await captureObservationFacts(f.cdp, 4);
    expect(
      facts.documents.find((doc) => doc.frame.frameId === "frame-1")?.domNodes[0],
    ).toMatchObject({ rect: null, localRect: { x: 0, y: 0, w: 200, h: 100 } });
    expect(f.measured()).toEqual([]);
    expect(facts.issues).toContainEqual(
      expect.objectContaining({ frameId: "frame-1", stage: "ownership" }),
    );
  });

  it.each([
    false,
    true,
  ])("isolates competing target claims independent of batch order %s", async (reverse) => {
    const f = siblingCaptureFixture();
    const remote = makeFrame({
      frameId: "frame-1",
      parentFrameId: "frame-0",
      ownerBackendNodeId: 100,
      processKey: "oopif:remote",
    });
    const main = makeFrame({ frameId: "frame-0" });
    const cdp: CdpRunner = {
      ...f.cdp,
      hasOwnFrameTarget: (_tabId, frameId) => frameId === "frame-1",
      getFrameDocuments: async () => ({
        rootFrameId: "frame-0",
        frames: reverse ? [remote, main] : [main, remote],
      }),
      sendToFrame: async <T>(
        handle: FrameDocumentHandle | FrameNodeHandle,
        method: string,
        params?: object,
        guard?: CdpDispatchGuard,
      ): Promise<T> => {
        if (!handle.frameId || handle.frameId !== "frame-1")
          return f.cdp.send<T>(handle.tabId, method, params, guard?.signal);
        return (
          method === "DOMSnapshot.captureSnapshot"
            ? { ...f.snapshot, documents: [f.snapshot.documents[1]] }
            : method === "Page.getLayoutMetrics"
              ? {
                  visualViewport: { clientWidth: 1000 },
                  cssVisualViewport: { clientWidth: 1000, scale: 1 },
                  cssLayoutViewport: { clientWidth: 200, clientHeight: 100 },
                }
              : {}
        ) as T;
      },
    };
    const facts = await captureObservationFacts(cdp, 4);
    expect(facts.documents.map((doc) => doc.frame.frameId)).not.toContain("frame-1");
    expect(facts.documents.map((doc) => doc.frame.frameId)).not.toContain("frame-7");
    expect(
      facts.documents.find((doc) => doc.frame.frameId === "frame-2")?.domNodes[0].rect,
    ).not.toBeNull();
    expect(facts.issues).toContainEqual(
      expect.objectContaining({ frameId: "frame-1", stage: "ownership" }),
    );
  });
});

describe("sibling frame measurement scheduling", () => {
  it("batches same-target owner sizes without changing projected results", async () => {
    const fixture = siblingCaptureFixture();
    const original = fixture.cdp.send;
    const methods: string[] = [];
    fixture.cdp.send = async (tabId, method, params) => {
      methods.push(method);
      if (method === "Runtime.evaluate")
        return {
          result: {
            deepSerializedValue: {
              type: "array",
              value: [100, 101, 102, 103, 104, 105, 200].map((backendNodeId) => ({
                type: "array",
                value: [
                  { type: "node", value: { backendNodeId } },
                  { type: "string", value: JSON.stringify({ width: 200, height: 100 }) },
                ],
              })),
            },
          },
        } as never;
      return original(tabId, method, params);
    };
    fixture.cdp.sendToFrame = (handle, method, params, guard) =>
      fixture.cdp.send(handle.tabId, method, params, guard?.signal);
    const captured = await captureObservationFacts(fixture.cdp, 4);
    expect(captured.issues.filter((issue) => issue.stage === "geometry")).toEqual([]);
    expect(captured.documents.map((doc) => doc.frame.frameId)).toEqual(
      Array.from({ length: 8 }, (_, i) => `frame-${i}`),
    );
    expect(
      captured.documents.find((doc) => doc.frame.frameId === "frame-7")?.domNodes[0].rect,
    ).toEqual({ x: 0, y: 0, w: 200, h: 100 });
    expect(methods.filter((method) => method === "DOM.getBoxModel")).toHaveLength(7);
    expect(methods.filter((method) => method === "Runtime.evaluate")).toHaveLength(1);
    expect(methods.filter((method) => method === "Runtime.releaseObjectGroup")).toHaveLength(1);
    expect(methods).not.toContain("DOM.resolveNode");
    expect(methods).not.toContain("Runtime.callFunctionOn");
  });

  it("bounds concurrent reads, fills free slots and preserves breadth-first output despite reordered replies", async () => {
    const pending = new Map<number, () => void>();
    const fixture = siblingCaptureFixture(async (method, params) => {
      if (method === "DOM.getBoxModel" && Number(params.backendNodeId) < 200)
        await new Promise<void>((resolve) => pending.set(Number(params.backendNodeId), resolve));
    });
    const capture = captureObservationFacts(fixture.cdp, 4);
    await vi.waitFor(() => expect(pending.size).toBe(4));
    expect(fixture.measured()).toEqual([100, 101, 102, 103]);
    pending.get(103)!();
    await vi.waitFor(() => expect(pending.has(104)).toBe(true));
    pending.get(104)!();
    await vi.waitFor(() => expect(pending.has(105)).toBe(true));
    expect(fixture.measured()).not.toContain(200);
    for (const id of [105, 102, 101, 100]) pending.get(id)!();
    const captured = await capture;
    expect(
      captured.issues
        .filter((issue) => issue.stage === "geometry")
        .map((issue) => issue.projectionIssue),
    ).toEqual([]);
    expect(fixture.peak()).toBe(4);
    expect(fixture.active()).toBe(0);
    expect(fixture.measured()).toEqual([100, 101, 102, 103, 104, 105, 200]);
    expect(captured.documents.map((doc) => doc.frame.frameId)).toEqual(
      Array.from({ length: 8 }, (_, i) => `frame-${i}`),
    );
    expect(
      captured.documents.find((doc) => doc.frame.frameId === "frame-7")?.domNodes[0].rect,
    ).toEqual({ x: 0, y: 0, w: 200, h: 100 });
    for (const method of [
      "DOM.getBoxModel",
      "DOM.resolveNode",
      "Runtime.callFunctionOn",
      "Runtime.releaseObject",
    ])
      expect(fixture.send.mock.calls.filter(([, name]) => name === method)).toHaveLength(7);
  });

  it("does not measure descendants of a failed owner and retains sibling geometry and local nodes", async () => {
    const fixture = siblingCaptureFixture(async (method, params) => {
      if (method === "DOM.resolveNode" && params.backendNodeId === 100)
        throw new Error("owner replaced");
    });
    const captured = await captureObservationFacts(fixture.cdp, 4);
    expect(
      captured.issues
        .filter((issue) => issue.stage === "geometry")
        .map((issue) => issue.projectionIssue),
    ).toEqual([
      {
        status: "unavailable",
        source: { process: rootProcessBoundary(4), frameId: "frame-1" },
        ownerBackendNodeId: 100,
      },
      {
        status: "blocked",
        source: { process: rootProcessBoundary(4), frameId: "frame-7" },
        cause: captured.issues.find(
          (issue) => issue.frameId === "frame-1" && issue.stage === "geometry",
        )?.projectionIssue,
      },
    ]);
    expect(fixture.measured()).not.toContain(200);
    expect(
      captured.documents.find((doc) => doc.frame.frameId === "frame-7")?.domNodes[0],
    ).toMatchObject({
      tag: "body",
      rect: null,
      localRect: { x: 0, y: 0, w: 200, h: 100 },
    });
    expect(
      captured.documents.find((doc) => doc.frame.frameId === "frame-2")?.domNodes[0].rect,
    ).toEqual({ x: 0, y: 0, w: 200, h: 100 });
    expect(captured.documents.map((doc) => doc.frame.frameId)).toEqual(
      Array.from({ length: 8 }, (_, i) => `frame-${i}`),
    );
  });

  it("stops scheduling on cancellation and waits for resolved objects to be released", async () => {
    const controller = new AbortController();
    const resolutions = new Map<string, () => void>();
    const releases = new Map<string, () => void>();
    const fixture = siblingCaptureFixture(async (method, params) => {
      if (method === "DOM.resolveNode")
        await new Promise<void>((resolve) =>
          resolutions.set(String(params.backendNodeId), resolve),
        );
      if (method === "Runtime.releaseObject")
        await new Promise<void>((resolve) => releases.set(String(params.objectId), resolve));
    });
    let settled = false;
    const capture = captureObservationFacts(fixture.cdp, 4, controller.signal);
    const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
    void capture.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(resolutions.size).toBe(4));
    controller.abort();
    for (const resolve of resolutions.values()) resolve();
    await vi.waitFor(() => expect(releases.size).toBe(4));
    expect(settled).toBe(false);
    expect(fixture.measured()).toEqual([100, 101, 102, 103]);
    for (const release of releases.values()) release();
    await rejected;
    expect(fixture.active()).toBe(0);
    expect(fixture.send.mock.calls.some(([, method]) => method === "Runtime.callFunctionOn")).toBe(
      false,
    );
  });
});

describe("AX frame scheduling", () => {
  it.each([
    false,
    true,
  ])("shares four workers across frames and drains cancellation=%s", async (cancel) => {
    const f = siblingCaptureFixture();
    const original = f.cdp.send;
    const pending = new Map<string, () => void>();
    let active = 0,
      peak = 0;
    f.cdp.send = async (tabId, method, params) => {
      if (method !== "Accessibility.getFullAXTree") return original(tabId, method, params);
      const frameId = (params as { frameId: string }).frameId;
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>((resolve) => pending.set(frameId, resolve));
        if (frameId === "frame-2") throw new Error("one AX frame unavailable");
        return { nodes: [{ nodeId: frameId, frameId }] } as never;
      } finally {
        active--;
      }
    };
    f.cdp.sendToFrame = (handle, method, params, guard) =>
      f.cdp.send(handle.tabId, method, params, guard?.signal);
    const controller = new AbortController();
    let settled = false;
    const capture = captureObservationFacts(f.cdp, 4, controller.signal);
    const outcome = capture.then(
      (facts) => ({ facts, error: undefined }),
      (error) => ({ facts: undefined, error }),
    );
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(pending.size).toBe(4));
    if (cancel) {
      controller.abort();
      pending.get("frame-3")!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(pending.size).toBe(4);
      for (const release of pending.values()) release();
      expect((await outcome).error).toMatchObject({ name: "AbortError" });
    } else {
      for (let i = 3; i < 7; i++) {
        pending.get(`frame-${i}`)!();
        await vi.waitFor(() => expect(pending.has(`frame-${i + 1}`)).toBe(true));
      }
      for (const release of pending.values()) release();
      const { facts, error } = await outcome;
      expect(error).toBeUndefined();
      expect(facts?.documents.map((doc) => doc.frame.frameId)).toEqual(
        Array.from({ length: 8 }, (_, i) => `frame-${i}`),
      );
      expect(facts?.documents.find((doc) => doc.frame.frameId === "frame-2")?.axNodes).toEqual([]);
      expect(facts?.issues).toContainEqual(
        expect.objectContaining({ stage: "ax", frameId: "frame-2" }),
      );
      expect(facts?.documents.find((doc) => doc.frame.frameId === "frame-7")?.axNodes).toHaveLength(
        1,
      );
    }
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });
});

describe("Accessibility domain lifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function pendingCleanup(processKey = "root") {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture();
    const gate = new CdpReadGate();
    const original = f.cdp.sendToFrame;
    const handle =
      processKey === "root"
        ? f.frames[0].handle
        : f.frames.find((frame) => frame.processKey === processKey)!.handle;
    const attempted: string[] = [];
    let enter!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let finish!: (value: object) => void;
    const pending = new Promise<object>((resolve) => {
      finish = resolve;
    });
    f.cdp.sendToFrame = (targetHandle, method, params, guard) => {
      if (guard?.attachmentId !== undefined && guard.attachmentId !== f.cdp.getAttachmentId(4))
        return Promise.reject(new Error("Debugger attachment changed before dispatch"));
      const targetProcessKey = f.processForHandle(targetHandle);
      attempted.push(method);
      return gate.run({ tabId: targetHandle.tabId, processKey: targetProcessKey }, method, () => {
        if (method === "Accessibility.disable" && targetProcessKey === processKey) {
          f.logs.push({
            processKey: targetProcessKey,
            handle: targetHandle,
            method,
            params: (params ?? {}) as Record<string, unknown>,
            guard,
          });
          enter();
          return pending as never;
        }
        return original(targetHandle, method, params, guard);
      });
    };
    f.cdp.send = (tabId, method, params, signal) =>
      f.cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    return { ...f, gate, handle, processKey, attempted, started, finish };
  }

  describe.each(["root", "oopif:remote"])("pending cleanup (process=%s)", (processKey) => {
    it("retains every captured document and releases only after Chrome replies", async () => {
      const f = pendingCleanup(processKey);
      const work = captureObservationFacts(f.cdp, 4);
      await f.started;
      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_CLEANUP_TIMEOUT_MS);
      const facts = await work;
      expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual([
        "main",
        "same",
        "nested",
        "remote",
      ]);
      const firstCleanup = f.attempted.indexOf("Accessibility.disable");
      expect(
        f.attempted.slice(firstCleanup).every((method) => method === "Accessibility.disable"),
      ).toBe(true);
      await expect(f.cdp.sendToFrame(f.handle, "Runtime.evaluate")).rejects.toMatchObject({
        phase: "blocked",
      });
      f.finish({});
      await vi.advanceTimersByTimeAsync(0);
      await expect(f.cdp.sendToFrame(f.handle, "Runtime.evaluate")).resolves.toEqual({});
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      false,
      true,
    ])("finishes hover reads before cleanup times out (visual=%s)", async (includeVisualFacts) => {
      const f = pendingCleanup(processKey);
      const outcome = captureVomObservation(f.cdp, 4, "https://example.test", {
        conditionalSurfaceProbe: true,
        includeVisualFacts,
      }).then(
        (result) => ({ result }),
        (error) => ({ error }),
      );
      await f.started;
      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_CLEANUP_TIMEOUT_MS);
      expect(await outcome).toMatchObject({
        result: {
          frames: ["main", "same", "nested", "remote"].map((frameId) => ({ frameId })),
          hoverProbe: { performed: true },
        },
      });
      const firstCleanup = f.attempted.indexOf("Accessibility.disable");
      expect(
        f.attempted.slice(firstCleanup).every((method) => method === "Accessibility.disable"),
      ).toBe(true);
      expect(
        f.logs.some(
          (call) => call.method === "Runtime.evaluate" && call.params.returnByValue === true,
        ),
      ).toBe(true);
      f.finish({});
    });

    it("rejects cancellation during cleanup within its deadline", async () => {
      const f = pendingCleanup(processKey);
      const controller = new AbortController();
      const work = captureVomObservation(f.cdp, 4, "https://example.test", {
        conditionalSurfaceProbe: true,
        signal: controller.signal,
      });
      const rejected = expect(work).rejects.toMatchObject({ name: "AbortError" });
      await f.started;
      controller.abort();
      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_CLEANUP_TIMEOUT_MS);
      await rejected;
      f.finish({});
    });

    it("keeps a replacement gate closed when the old cleanup replies late", async () => {
      const f = pendingCleanup(processKey);
      const work = captureObservationFacts(f.cdp, 4);
      await f.started;
      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_CLEANUP_TIMEOUT_MS);
      await work;
      f.gate.reset(4);
      const replacement = f.gate.run(
        { tabId: 4, processKey: f.processKey },
        "Accessibility.disable",
        () => new Promise<never>(() => {}),
      );
      const rejected = expect(replacement).rejects.toMatchObject({ phase: "deadline" });
      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_CLEANUP_TIMEOUT_MS);
      await rejected;
      f.finish({});
      await vi.advanceTimersByTimeAsync(0);
      await expect(f.cdp.sendToFrame(f.handle, "Runtime.evaluate")).rejects.toMatchObject({
        phase: "blocked",
      });
    });
  });

  const axCalls = (logs: ReturnType<typeof fixture>["logs"], processKey = "root") =>
    logs
      .filter((call) => call.processKey === processKey && call.method.startsWith("Accessibility."))
      .map((call) => call.method);

  it("disables AX on each target once its trees are read", async () => {
    const { cdp, logs } = fixture();
    await captureObservationFacts(cdp, 4);
    expect(axCalls(logs)).toEqual([
      "Accessibility.enable",
      "Accessibility.getFullAXTree",
      "Accessibility.getFullAXTree",
      "Accessibility.getFullAXTree",
      "Accessibility.disable",
    ]);
    expect(axCalls(logs, "oopif:remote")).toEqual([
      "Accessibility.enable",
      "Accessibility.getFullAXTree",
      "Accessibility.disable",
    ]);
    // Cleanup follows the final identity check after geometry collection.
    expect(logs.findIndex((call) => call.method === "Accessibility.disable")).toBeGreaterThan(
      logs.findLastIndex((call) => call.method === "Page.createIsolatedWorld"),
    );
  });

  it("sends the cleanup only on the attachment that enabled AX", async () => {
    const { cdp, logs } = fixture();
    await captureObservationFacts(cdp, 4);
    const disables = logs.filter((call) => call.method === "Accessibility.disable");
    expect(disables).toHaveLength(2);
    expect(disables.map((call) => call.processKey).sort()).toEqual(["oopif:remote", "root"]);
    for (const disable of disables) {
      expect(disable.guard).toMatchObject({
        attachmentId: "attachment",
        allowReattach: false,
        ignoreFrameNavigation: true,
      });
    }
  });

  it("leaves a replaced attachment alone", async () => {
    const { cdp, logs } = fixture();
    const original = cdp.sendToFrame;
    let attachment = "attachment";
    cdp.getAttachmentId = () => attachment;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      const reply = await original(handle, method, params, guard);
      if (method === "Accessibility.getFullAXTree") attachment = "replacement";
      return reply as never;
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await expect(captureObservationFacts(cdp, 4)).rejects.toThrow("document identity");
    expect(logs.some((call) => call.method === "Accessibility.disable")).toBe(false);
  });

  it("sends nothing behind an AX read still pending past its deadline", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture();
      const gate = new CdpReadGate();
      const original = f.cdp.sendToFrame;
      f.cdp.sendToFrame = (handle, method, params, guard) => {
        const processKey = f.processForHandle(handle);
        return gate.run({ tabId: handle.tabId, processKey }, method, () => {
          if (processKey !== "oopif:remote" || method !== "Accessibility.getFullAXTree")
            return original(handle, method, params, guard);
          f.logs.push({
            processKey,
            handle,
            method,
            params: (params ?? {}) as Record<string, unknown>,
            guard,
          });
          return new Promise<never>(() => {});
        });
      };
      f.cdp.send = (tabId, method, params, signal) =>
        f.cdp.sendToFrame(
          toRootFrameHandle(tabId),
          method,
          params,
          signal ? { signal } : undefined,
        );
      const work = captureObservationFacts(f.cdp, 4);
      await vi.advanceTimersByTimeAsync(CAPTURE_READ_TIMEOUT_MS);
      const facts = await work;
      expect(facts.documents.map((doc) => doc.frame.frameId)).toEqual(["main", "same", "nested"]);
      expect(axCalls(f.logs).at(-1)).toBe("Accessibility.disable");
      expect(axCalls(f.logs, "oopif:remote")).toEqual([
        "Accessibility.enable",
        "Accessibility.getFullAXTree",
      ]);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("releases AX when the capture is cancelled during AX reads", async () => {
    const { cdp, logs } = fixture();
    const controller = new AbortController();
    const original = cdp.sendToFrame;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      if (method === "Accessibility.getFullAXTree") controller.abort();
      return original(handle, method, params, guard);
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await expect(captureObservationFacts(cdp, 4, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(axCalls(logs).at(-1)).toBe("Accessibility.disable");
    expect(axCalls(logs, "oopif:remote").at(-1)).toBe("Accessibility.disable");
  });

  it("releases AX when observation is cancelled during hover reads", async () => {
    const { cdp, logs } = fixture();
    const controller = new AbortController();
    const original = cdp.sendToFrame;
    cdp.sendToFrame = async (handle, method, params, guard) => {
      if (method === "Runtime.evaluate" && (params as { returnByValue?: boolean }).returnByValue)
        controller.abort();
      return original(handle, method, params, guard);
    };
    cdp.send = (tabId, method, params, signal) =>
      cdp.sendToFrame(toRootFrameHandle(tabId), method, params, signal ? { signal } : undefined);
    await expect(
      captureVomObservation(cdp, 4, "https://example.test", {
        conditionalSurfaceProbe: true,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(axCalls(logs).at(-1)).toBe("Accessibility.disable");
    expect(axCalls(logs, "oopif:remote").at(-1)).toBe("Accessibility.disable");
  });

  it("releases AX without replacing an observation consumer's failure", async () => {
    const { cdp, logs } = fixture();
    const error = new Error("scene consumer failed");
    await expect(
      captureVomObservation(cdp, 4, "https://example.test", {
        onScene: () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(axCalls(logs).at(-1)).toBe("Accessibility.disable");
    expect(axCalls(logs, "oopif:remote").at(-1)).toBe("Accessibility.disable");
  });

  it("reuses AX across back-to-back leased captures and disables after sliding idle TTL", async () => {
    vi.useFakeTimers();
    try {
      const { cdp, logs } = fixture();
      const lease = new AccessibilityLease(4);
      const disableCalls = () => logs.filter((call) => call.method === "Accessibility.disable");

      await captureObservationFacts(cdp, 4, undefined, undefined, { accessibilityLease: lease });
      expect(disableCalls()).toHaveLength(0);
      expect(axCalls(logs).filter((m) => m === "Accessibility.enable")).toHaveLength(1);
      expect(
        axCalls(logs, "oopif:remote").filter((m) => m === "Accessibility.enable"),
      ).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_LEASE_TTL_MS - 1_000);
      expect(disableCalls()).toHaveLength(0);

      // A second capture resets the sliding TTL without re-enabling or disabling AX.
      await captureObservationFacts(cdp, 4, undefined, undefined, { accessibilityLease: lease });
      expect(axCalls(logs).filter((m) => m === "Accessibility.enable")).toHaveLength(1);
      expect(
        axCalls(logs, "oopif:remote").filter((m) => m === "Accessibility.enable"),
      ).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(disableCalls()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_LEASE_TTL_MS - 2_000);
      expect(disableCalls()).toHaveLength(2);
      expect(
        disableCalls()
          .map((c) => c.processKey)
          .sort(),
      ).toEqual(["oopif:remote", "root"]);
      for (const disable of disableCalls()) {
        expect(disable.guard).toMatchObject({
          attachmentId: "attachment",
          allowReattach: false,
          ignoreFrameNavigation: true,
        });
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-enables AX after markNeedsEnable and cleans up immediately on release", async () => {
    vi.useFakeTimers();
    try {
      const { cdp, logs } = fixture();
      const lease = new AccessibilityLease(4);

      await captureObservationFacts(cdp, 4, undefined, undefined, { accessibilityLease: lease });
      expect(axCalls(logs).filter((m) => m === "Accessibility.enable")).toHaveLength(1);
      expect(axCalls(logs).filter((m) => m === "Accessibility.disable")).toHaveLength(0);

      // Unleased capture on the same tab/attachment does not disable AX underneath an active lease.
      await captureObservationFacts(cdp, 4);
      expect(axCalls(logs).filter((m) => m === "Accessibility.disable")).toHaveLength(0);

      // Navigation / invalidation requires re-sending Accessibility.enable on the next capture.
      lease.markNeedsEnable();
      await captureObservationFacts(cdp, 4, undefined, undefined, { accessibilityLease: lease });
      expect(axCalls(logs).filter((m) => m === "Accessibility.enable")).toHaveLength(3);
      expect(axCalls(logs).filter((m) => m === "Accessibility.disable")).toHaveLength(0);

      await lease.release();
      expect(axCalls(logs).at(-1)).toBe("Accessibility.disable");
      expect(axCalls(logs, "oopif:remote").at(-1)).toBe("Accessibility.disable");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts timed-out targets from an active lease so idle expiry never queues behind a stuck gate", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture();
      const gate = new CdpReadGate();
      const original = f.cdp.sendToFrame;
      let hangRemote = false;
      f.cdp.sendToFrame = (handle, method, params, guard) => {
        const processKey = f.processForHandle(handle);
        return gate.run({ tabId: handle.tabId, processKey }, method, () => {
          if (
            hangRemote &&
            processKey === "oopif:remote" &&
            method === "Accessibility.getFullAXTree"
          ) {
            f.logs.push({
              processKey,
              handle,
              method,
              params: (params ?? {}) as Record<string, unknown>,
              guard,
            });
            return new Promise<never>(() => {});
          }
          return original(handle, method, params, guard);
        });
      };
      f.cdp.send = (tabId, method, params, signal) =>
        f.cdp.sendToFrame(
          toRootFrameHandle(tabId),
          method,
          params,
          signal ? { signal } : undefined,
        );

      const lease = new AccessibilityLease(4);
      await captureObservationFacts(f.cdp, 4, undefined, undefined, { accessibilityLease: lease });

      hangRemote = true;
      const work = captureObservationFacts(f.cdp, 4, undefined, undefined, {
        accessibilityLease: lease,
      });
      await vi.advanceTimersByTimeAsync(CAPTURE_READ_TIMEOUT_MS);
      await work;

      await vi.advanceTimersByTimeAsync(ACCESSIBILITY_LEASE_TTL_MS);
      expect(axCalls(f.logs).at(-1)).toBe("Accessibility.disable");
      expect(axCalls(f.logs, "oopif:remote")).toEqual([
        "Accessibility.enable",
        "Accessibility.getFullAXTree",
        "Accessibility.getFullAXTree",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});

describe("visual facts integration", () => {
  it("defaults to base facts across targets and shares semantic behavior with visual capture", async () => {
    const base = fixture({ canvas: true });
    const visual = fixture({ canvas: true });
    const baseFacts = await captureObservationFacts(base.cdp, 4);
    const visualFacts = await captureObservationFacts(visual.cdp, 4, undefined, undefined, {
      includeVisualFacts: true,
    });
    expect(baseFacts.visualFactsCollected).toBe(false);
    expect(visualFacts.visualFactsCollected).toBe(true);
    expect(baseFacts.documents).toHaveLength(4);
    expect(visualFacts.documents).toHaveLength(4);
    for (const doc of baseFacts.documents) {
      expect(doc.geometry).toBeUndefined();
      expect(doc.index.ancestryComplete).toBeUndefined();
      for (const node of doc.index.nodes.values()) {
        expect(node.parentMissing).toBeUndefined();
        expect(node.layout?.clientRect).toBeUndefined();
        if (node.layout) expect(Object.keys(node.layout.styles)).toEqual([...REQUESTED_STYLES]);
      }
    }
    // This fixture has no child frame projection measurements. Enabling visual
    // collection must preserve that missing evidence, not invent geometry.
    expect(
      visualFacts.documents.find((doc) => doc.frame.frameId === "main")?.geometry,
    ).toBeDefined();
    expect(visualFacts.documents.filter((doc) => doc.geometry)).toHaveLength(1);
    for (const doc of visualFacts.documents) {
      expect(doc.index.ancestryComplete).toBeDefined();
      for (const node of doc.index.nodes.values())
        if (node.layout) {
          expect(Object.keys(node.layout.styles)).toEqual([...VISUAL_STYLES]);
          expect(Object.keys(node.layout.styles).some((key) => key.includes("radius"))).toBe(false);
        }
    }
    for (const [capture, expected] of [
      [base, REQUESTED_STYLES],
      [visual, VISUAL_STYLES],
    ] as const) {
      const calls = capture.logs.filter((c) => c.method === "DOMSnapshot.captureSnapshot");
      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call.params.computedStyles).toEqual(expected);
    }
    expect(base.logs.map((c) => [c.processKey, c.method])).toEqual(
      visual.logs.map((c) => [c.processKey, c.method]),
    );
    const scene = (input: typeof baseFacts) =>
      buildSemanticVomScene({
        documents: semanticCapture(input).documents,
        viewport: input.viewport,
        rootFrameId: input.rootFrameId,
        excludedBackendNodeIds: semanticCapture(input).captured.excludedBackendNodeIds,
      });
    expect(scene(baseFacts)).toEqual(scene(visualFacts));
    const before = base.logs.length;
    expect(await discoverVisualCandidates(baseFacts)).toMatchObject({
      complete: false,
      candidates: [],
      issues: [{ reason: "visual-facts-not-collected" }],
    });
    expect(base.logs).toHaveLength(before);
  });

  it("passes actual snapshot styles, client units, projection and identity to pure discovery without additional CDP", async () => {
    const { cdp, logs } = fixture({
      canvas: true,
      frames: [{ frameId: "main" }],
    });
    const facts = await captureObservationFacts(cdp, 4, undefined, undefined, {
      includeVisualFacts: true,
    });
    const before = logs.length;
    const result = await discoverVisualCandidates(facts);
    expect(logs).toHaveLength(before);
    expect(logs.filter((call) => call.method === "DOMSnapshot.captureSnapshot")).toHaveLength(1);
    expect(result.complete).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      document: { frameId: "main", documentElementBackendNodeId: 1 },
      region: { crop: { x: 10, y: 20, width: 100, height: 40 } },
    });
    const deduplicated = await deduplicateVisualCandidates(result);
    expect(deduplicated.candidates).toEqual(result.candidates);
    expect(deduplicated.candidates[0]).toBe(result.candidates[0]);
    expect(deduplicated).toMatchObject({
      candidateCount: 1,
      deduplicatedCount: 0,
      dedupDegraded: false,
    });
    expect(logs).toHaveLength(before);
    expect(facts.documents[0].index.nodes.get(2)?.layout?.clientRect).toEqual([0, 0, 100, 40]);
    expect(facts.documents[0].geometry?.pageScale).toBe(1);
    const baseline = fixture({ frames: [{ frameId: "main" }] });
    await captureObservationFacts(baseline.cdp, 4);
    expect(logs.map((call) => call.method)).toEqual(baseline.logs.map((call) => call.method));
  });

  it("forwards childReadTimeoutMs and hiddenGapUrls to cdp.getFrameDocuments when supplied and omits them when unset", async () => {
    const withOption = fixture({ frames: [{ frameId: "main" }] });
    const spyWithOption = vi.spyOn(withOption.cdp, "getFrameDocuments");
    const hiddenGapUrls = new Set(["https://tracker.example/beacon"]);
    await captureObservationFacts(withOption.cdp, 4, undefined, undefined, {
      childReadTimeoutMs: 2_000,
      hiddenGapUrls,
    });
    expect(spyWithOption).toHaveBeenCalledWith(4, undefined, {
      skipQuietWaitWhenIdle: "single-frame",
      childReadTimeoutMs: 2_000,
      hiddenGapUrls,
    });

    const withoutOption = fixture({ frames: [{ frameId: "main" }] });
    const spyWithoutOption = vi.spyOn(withoutOption.cdp, "getFrameDocuments");
    await captureObservationFacts(withoutOption.cdp, 4);
    expect(spyWithoutOption).toHaveBeenCalledWith(4, undefined, {
      skipQuietWaitWhenIdle: "single-frame",
    });
  });
});

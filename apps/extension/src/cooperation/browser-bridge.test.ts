import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import {
  attachCooperation,
  COOPERATION_SUBFRAME_DEBOUNCE_MS,
  collectCooperationFrames,
  EARLY_HIDDEN_PROBE_MS,
  FRAME_REPLY_TIMEOUT_MS,
} from "./browser-bridge";
import { FrameCollectionError, FrameUnresponsiveError } from "./frame-error";
import { describeFrameOwners, type FrameOwner } from "./hidden-frames";
import {
  COOPERATION_ARM,
  COOPERATION_ARM_FRAME,
  COOPERATION_DISABLE,
  COOPERATION_OWNERS,
  COOPERATION_READ,
  COOPERATION_RESUME,
  COOPERATION_SUBFRAME_READY,
  type FrameRepairs,
  type FrameState,
  type HiddenFrames,
} from "./types";

const frame = (human = 0): FrameState => ({
  document: "document-a",
  revision: human,
  structure: 0,
  human,
  busy: false,
  editing: false,
  lastInput: 0,
  fields: [],
  events: [],
});
const main = {
  frameId: 0,
  documentId: "chrome-document-a",
  url: "https://page.test/",
  documentLifecycle: "active",
  errorOccurred: false,
};
function bridge(sendMessage: ReturnType<typeof vi.fn>, frames = [main]) {
  vi.useFakeTimers();
  const executeScript = vi.fn().mockResolvedValue([]);
  vi.stubGlobal("chrome", {
    webNavigation: { getAllFrames: async () => frames },
    tabs: { sendMessage },
    scripting: { executeScript },
  });
  return executeScript;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries an empty collection reply on the same document and retains intervening human input", async () => {
  const send = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(frame(1));
  bridge(send);
  const input = { type: "pointerdown" as const, timestamp: 123, x: 4, y: 5 };
  const result = collectCooperationFrames(7, COOPERATION_ARM, "lease", input);
  await vi.advanceTimersByTimeAsync(25);
  expect((await result).frames.get(0)?.human).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
  for (const call of send.mock.calls)
    expect(call).toEqual([
      7,
      { kind: COOPERATION_ARM, input, lease: "lease" },
      { documentId: "chrome-document-a" },
    ]);
});

it("does not retry a successful state read", async () => {
  const send = vi.fn().mockResolvedValue(frame());
  bridge(send);
  expect((await collectCooperationFrames(7, COOPERATION_READ, "lease")).frames.size).toBe(1);
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  undefined,
  {},
])("never treats a missing or malformed frame as covered: %j", async (value) => {
  const send = vi.fn().mockResolvedValue(value);
  bridge(send);
  const result = expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toThrow(
    "Interaction collection is unavailable",
  );
  await vi.advanceTimersByTimeAsync(25);
  await result;
  expect(send).toHaveBeenCalledTimes(value === undefined ? 2 : 1);
});

it("keeps the collection deadline when a retry never responds", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementation(() => new Promise(() => {}));
  bridge(send);
  const result = expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toThrow(
    "A page frame is not responding",
  );
  await vi.advanceTimersByTimeAsync(FRAME_REPLY_TIMEOUT_MS);
  await result;
  expect(send).toHaveBeenCalledTimes(2);
});

it("does not repeat an explicit hand-back", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  bridge(send);
  await expect(collectCooperationFrames(7, COOPERATION_RESUME, "lease")).rejects.toThrow(
    "no reply",
  );
  expect(send).toHaveBeenCalledOnce();
});

it("cannot arm a late retry after the collection deadline", async () => {
  let reply!: (value: undefined) => void;
  const send = vi.fn().mockImplementation(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  bridge(send);
  const result = expect(collectCooperationFrames(7, COOPERATION_ARM, "lease")).rejects.toThrow(
    "A page frame is not responding",
  );
  await vi.advanceTimersByTimeAsync(FRAME_REPLY_TIMEOUT_MS);
  await result;
  reply(undefined);
  await vi.advanceTimersByTimeAsync(25);
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  COOPERATION_READ,
  COOPERATION_RESUME,
  COOPERATION_DISABLE,
])("skips only failed child frames and inactive documents for %s", async (kind) => {
  const send = vi.fn().mockResolvedValue(frame());
  const execute = bridge(send, [
    main,
    { ...main, frameId: 2, documentId: "failed", errorOccurred: true },
    ...["prerender", "cached", "pending_deletion"].map((documentLifecycle, i) => ({
      ...main,
      frameId: i + 3,
      documentId: documentLifecycle,
      documentLifecycle,
    })),
  ]);
  const result = await collectCooperationFrames(7, kind, "lease");
  expect([...result.frames.keys()]).toEqual([0]);
  expect(result.gaps).toEqual([
    { frame_id: 2, url: main.url, reason: "load_error" },
    ...[3, 4, 5].map((frame_id) => ({ frame_id, url: main.url, reason: "inactive_document" })),
  ]);
  expect(send).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

const foreignExtensionFrame = {
  ...main,
  frameId: 2,
  parentFrameId: 0,
  documentId: "foreign-extension-iframe",
  url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/handler.html",
};

/** Answers owner probes with the given frame-owner facts and reads with a state. */
function ownerAwareSend(owners: unknown) {
  return vi.fn(
    async (_tabId: number, message: { kind: string }, _target?: { documentId?: string }) =>
      message.kind === COOPERATION_OWNERS ? owners : frame(),
  );
}

const hiddenOwner = [{ hidden: true, url: null, declaredSrc: null }];

it("skips a hidden child frame that hosts another extension's page", async () => {
  const send = ownerAwareSend(hiddenOwner);
  const execute = bridge(send, [main, foreignExtensionFrame]);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease");

  expect([...result.frames.keys()]).toEqual([0]);
  expect(result.gaps).toEqual([]);
  const reads = send.mock.calls.filter(([, message]) => message.kind === COOPERATION_READ);
  expect(reads).toHaveLength(1);
  expect(reads[0]?.[2]).toEqual({ documentId: "chrome-document-a" });
  expect(execute).not.toHaveBeenCalled();
});

it("does not reach documents nested inside an unreachable extension frame", async () => {
  const send = ownerAwareSend(hiddenOwner);
  const nested = {
    ...main,
    frameId: 3,
    parentFrameId: 2,
    documentId: "nested-extension-document",
    url: "about:blank",
  };
  bridge(send, [main, foreignExtensionFrame, nested]);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease");

  expect([...result.frames.keys()]).toEqual([0]);
  const reached = send.mock.calls.map((call) => call[2]?.documentId);
  expect(reached).not.toContain("nested-extension-document");
  expect(reached).not.toContain("foreign-extension-iframe");
});

it("still fails, naming the frame, when an extension frame is displayed", async () => {
  const send = ownerAwareSend([{ hidden: false, url: null, declaredSrc: null }]);
  bridge(send, [main, foreignExtensionFrame]);

  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toMatchObject({
    reason: "frame_unobservable",
    frames: [{ frame_id: 2, url: "chrome-extension:" }],
  });
});

it("releases without proving extension frames hidden", async () => {
  const send = ownerAwareSend([{ hidden: false, url: null, declaredSrc: null }]);
  bridge(send, [main, foreignExtensionFrame]);

  await expect(collectCooperationFrames(7, COOPERATION_DISABLE, "lease")).resolves.toBeTruthy();
  expect(send.mock.calls.some(([, message]) => message.kind === COOPERATION_OWNERS)).toBe(false);
});

it.each([
  "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html",
  "moz-extension://11111111-2222-3333-4444-555555555555/page.html",
])("does not exempt a top document that is itself an extension page: %s", async (url) => {
  const send = vi
    .fn()
    .mockRejectedValue(new Error("Cannot access a chrome-extension:// URL of different extension"));
  bridge(send, [{ ...main, url }]);
  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toThrow(
    "Cannot access a chrome-extension:// URL of different extension",
  );
  expect(send).toHaveBeenCalledOnce();
});

it("rejects a failed main page before messaging any frames", async () => {
  const send = vi.fn();
  const execute = bridge(send, [{ ...main, errorOccurred: true }]);
  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toMatchObject({
    reason: "page_load_failed",
    frames: [{ frame_id: 0, url: main.url }],
  });
  expect(send).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

const missingReceiver = () =>
  new Error("Could not establish connection. Receiving end does not exist.");

it("repairs a missing listener on the same document and lease", async () => {
  const send = vi.fn().mockRejectedValueOnce(missingReceiver()).mockResolvedValue(frame(1));
  const execute = bridge(send);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease");
  expect(result.frames.get(0)?.human).toBe(1);
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    target: { tabId: 7, documentIds: [main.documentId] },
    files: ["content-scripts/cooperation.js"],
    injectImmediately: true,
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it("reports every unreachable active frame and never repeats a failed document repair", async () => {
  const send = vi.fn().mockRejectedValue(missingReceiver());
  const execute = bridge(send, [main, { ...main, frameId: 3, documentId: "child" }]);
  const repairs: FrameRepairs = new Map();
  for (let i = 0; i < 2; i++) {
    const error = await collectCooperationFrames(
      7,
      COOPERATION_READ,
      "lease",
      undefined,
      repairs,
    ).catch((error) => error as FrameCollectionError);
    expect(error).toBeInstanceOf(FrameCollectionError);
    expect((error as FrameCollectionError).toRpcError()).toMatchObject({
      code: "permission_denied",
      data: {
        reason: "frame_unobservable",
        effect_state: "none",
        frames: [
          { frame_id: 0, url: main.url },
          { frame_id: 3, url: main.url },
        ],
      },
    });
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

it("prunes repair attempts for documents that left the tab", async () => {
  const send = vi.fn().mockRejectedValue(missingReceiver());
  const frames = [main, { ...main, frameId: 3, documentId: "child" }];
  const execute = bridge(send, frames);
  const repairs: FrameRepairs = new Map();
  const collect = () => collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, repairs);
  await expect(collect()).rejects.toMatchObject({ reason: "frame_unobservable" });
  expect([...repairs.keys()]).toEqual([main.documentId, "child"]);
  frames.pop();
  await expect(collect()).rejects.toMatchObject({ reason: "frame_unobservable" });
  expect([...repairs.keys()]).toEqual([main.documentId]);
  expect(execute).toHaveBeenCalledTimes(2);
  frames.length = 0;
  await expect(collect()).rejects.toThrow("No observable document");
  expect(repairs.size).toBe(0);
});

it.each([
  "gap",
  "unobservable",
  "main",
])("omits URL credentials, query and fragment from %s diagnostics", async (kind) => {
  const url = "https://user:password@pay.test/checkout?token=secret#callback-token";
  const target = {
    ...main,
    frameId: kind === "main" ? 0 : 3,
    documentId: "sensitive",
    url,
    errorOccurred: kind !== "unobservable",
  };
  const send = vi.fn().mockImplementation(async (_tab, _message, { documentId }) => {
    if (documentId === "sensitive") throw missingReceiver();
    return frame();
  });
  bridge(send, kind === "main" ? [target] : [main, target]);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease").then(
    (collection) => collection.gaps,
    (error: FrameCollectionError) => error.toRpcError(),
  );
  const diagnostic = JSON.stringify(result);
  expect(diagnostic).toContain("https://pay.test/checkout");
  expect(diagnostic).not.toMatch(/user|password|token|secret|callback|\?|#/);
});

it("shares an in-flight repair across concurrent reads", async () => {
  let repaired = false;
  let finish!: () => void;
  const send = vi.fn(async () => {
    if (!repaired) throw missingReceiver();
    return frame();
  });
  const execute = bridge(send);
  execute.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          repaired = true;
          resolve();
        };
      }),
  );
  const repairs: FrameRepairs = new Map();
  const pending = [1, 2].map(() =>
    collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, repairs),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(execute).toHaveBeenCalledOnce();
  finish();
  expect((await Promise.all(pending)).every((result) => result.frames.has(0))).toBe(true);
});

it.each([
  ["data:text/html,<input value=secret>", "data:"],
  ["blob:https://page.test/private-content", "blob:"],
  ["https://bad host/private-content", "[unavailable]"],
])("limits opaque or malformed URL diagnostics without failing collection: %s", async (url, expected) => {
  const send = vi.fn().mockResolvedValue(frame());
  bridge(send, [main, { ...main, frameId: 3, documentId: "child", errorOccurred: true, url }]);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease");
  expect(result.frames.has(0)).toBe(true);
  expect(result.gaps).toEqual([{ frame_id: 3, url: expected, reason: "load_error" }]);
});

it("evicts rejected executeScript repairs so transient failures can recover, and never installs collectors during release", async () => {
  const send = vi.fn().mockRejectedValue(missingReceiver());
  const execute = bridge(send);
  execute.mockRejectedValueOnce(new Error("Transient injection failure")).mockResolvedValueOnce([]);
  const repairs: FrameRepairs = new Map();

  // First read hits transient executeScript rejection -> fails with frame_unobservable and evicts cache.
  await expect(
    collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, repairs),
  ).rejects.toMatchObject({
    reason: "frame_unobservable",
  });
  expect(repairs.size).toBe(0);

  // Release never calls executeScript even when the frame has no cached repair.
  await expect(
    collectCooperationFrames(7, COOPERATION_DISABLE, "lease", undefined, repairs),
  ).rejects.toMatchObject({
    reason: "frame_unobservable",
  });
  expect(execute).toHaveBeenCalledTimes(1);

  // Next read retries executeScript and succeeds once the frame becomes scriptable.
  send.mockRejectedValueOnce(missingReceiver()).mockResolvedValueOnce(frame(2));
  const recovered = await collectCooperationFrames(
    7,
    COOPERATION_READ,
    "lease",
    undefined,
    repairs,
  );
  expect(recovered.frames.get(0)?.human).toBe(2);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(repairs.has(main.documentId)).toBe(true);
});

it.each([
  "Frame was removed",
  "The message port closed before a response was received.",
])("does not inject for unrelated messaging errors: %s", async (message) => {
  const send = vi.fn().mockRejectedValue(new Error(message));
  const execute = bridge(send);
  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toThrow(message);
  expect(execute).not.toHaveBeenCalled();
});

it("cannot arm a repaired collector after the deadline", async () => {
  let finish!: () => void;
  const send = vi.fn().mockRejectedValue(missingReceiver());
  const execute = bridge(send);
  execute.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const result = expect(collectCooperationFrames(7, COOPERATION_ARM, "lease")).rejects.toThrow(
    "not responding",
  );
  await vi.advanceTimersByTimeAsync(FRAME_REPLY_TIMEOUT_MS);
  await result;
  finish();
  await vi.advanceTimersByTimeAsync(25);
  expect(send).toHaveBeenCalledOnce();
});

it("invalidates control for a root navigation but not for a subframe navigation", () => {
  type NavigateListener = (
    details: chrome.webNavigation.WebNavigationParentedCallbackDetails,
  ) => void;
  let navigate!: NavigateListener;
  vi.stubGlobal("chrome", {
    runtime: { id: "test", onMessage: { addListener: vi.fn() } },
    webNavigation: {
      onBeforeNavigate: {
        addListener: vi.fn((listener: NavigateListener) => {
          navigate = listener;
        }),
      },
    },
    tabs: { onRemoved: { addListener: vi.fn() }, onDetached: { addListener: vi.fn() } },
  });
  const controller = attachCooperation({} as SessionManager, () => {});
  const invalidate = vi.spyOn(controller, "invalidate");
  const details = {
    tabId: 7,
    documentLifecycle: "active" as const,
    frameType: "sub_frame" as const,
    processId: 1,
    timeStamp: Date.now(),
  };
  // A child frame navigation start must not discard the observed root page.
  navigate({
    ...details,
    frameId: 8,
    parentFrameId: 0,
    url: "https://page.test/frame",
  });
  expect(invalidate).not.toHaveBeenCalled();
  navigate({
    ...details,
    frameId: 0,
    parentFrameId: -1,
    frameType: "outermost_frame",
    url: "https://page.test/",
  });
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(7);
});

it("recollects a proven child document replacement once and retains new human input", async () => {
  const child = { ...main, frameId: 2, documentId: "old-child" };
  const send = vi.fn(async (_tab, _message, target) => {
    if (target.documentId === "old-child")
      throw new FrameCollectionError("frame_unobservable", [{ frame_id: 2, url: main.url }]);
    return frame(target.documentId === "new-child" ? 1 : 0);
  });
  bridge(send, [main, child]);
  vi.mocked(chrome.webNavigation).getAllFrames = vi
    .fn()
    .mockResolvedValueOnce([main, child])
    .mockResolvedValue([main, { ...child, documentId: "new-child" }]);
  const result = await collectCooperationFrames(7, COOPERATION_READ, "lease");
  expect(result.frames.get(2)?.human).toBe(1);
  expect(send.mock.calls.filter((call) => call[2].documentId === "old-child")).toHaveLength(1);
  expect(send.mock.calls.filter((call) => call[2].documentId === "new-child")).toHaveLength(1);
});

it("bounds replacement collection and does not conceal an active unobservable frame", async () => {
  const child = { ...main, frameId: 2, documentId: "child" };
  const send = vi.fn(async (_tab, _message, target) => {
    if (target.documentId !== main.documentId)
      throw new FrameCollectionError("frame_unobservable", [{ frame_id: 2, url: main.url }]);
    return frame();
  });
  bridge(send, [main, child]);
  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toMatchObject({
    reason: "frame_unobservable",
  });
  expect(send).toHaveBeenCalledTimes(2);
  send.mockClear();
  vi.mocked(chrome.webNavigation).getAllFrames = vi
    .fn()
    .mockResolvedValueOnce([main, child])
    .mockResolvedValueOnce([main, { ...child, documentId: "new" }])
    .mockResolvedValue([main, { ...child, documentId: "newer" }]);
  await expect(collectCooperationFrames(7, COOPERATION_READ, "lease")).rejects.toMatchObject({
    reason: "frame_unobservable",
  });
  expect(send).toHaveBeenCalledTimes(4);
});

// Frames that do not answer (#614): name them, and let only provably hidden
// child documents stay uncollected.
const child = (frameId: number, documentId: string, url: string, parentFrameId = 0) => ({
  ...main,
  frameId,
  parentFrameId,
  documentId,
  url,
});
type Target = { documentId: string };
function page(owners: Record<string, unknown>, silent: (documentId: string) => boolean) {
  return vi.fn(async (_tab: number, message: { kind: string }, target: Target) => {
    if (message.kind === COOPERATION_OWNERS) return owners[target.documentId];
    if (silent(target.documentId)) return new Promise(() => {});
    return frame();
  });
}
const ownerQueries = (send: ReturnType<typeof page>) =>
  send.mock.calls
    .filter(([, message]) => message.kind === COOPERATION_OWNERS)
    .map(([, , target]) => target.documentId);
const settle = async <T>(work: Promise<T>) => {
  const outcome = work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(FRAME_REPLY_TIMEOUT_MS);
  return outcome as Promise<{ value?: T; error?: unknown }>;
};

it("names a displayed child frame that does not answer and keeps it retryable", async () => {
  const silent = child(2, "silent", "https://page.test/widget?token=secret#private");
  const send = page({ [main.documentId]: [{ hidden: false, url: null }] }, (id) => id === "silent");
  bridge(send, [main, silent]);
  const { error } = await settle(collectCooperationFrames(7, COOPERATION_READ, "lease"));
  expect(error).toBeInstanceOf(FrameUnresponsiveError);
  expect(error).not.toBeInstanceOf(FrameCollectionError);
  expect(error).toMatchObject({
    message: "A page frame is not responding: 2 (https://page.test/widget)",
    frames: [{ frame_id: 2, url: "https://page.test/widget" }],
  });
  expect(ownerQueries(send)).toEqual([main.documentId]);
});

it("records a hidden child that does not answer as a gap and does not wait for it again", async () => {
  const silent = child(2, "silent", "https://page.test/sandbox");
  const send = page({ [main.documentId]: [{ hidden: true, url: null }] }, (id) => id === "silent");
  bridge(send, [main, silent]);
  const hidden: HiddenFrames = new Set();
  const gap = { frame_id: 2, url: silent.url, reason: "hidden_frame" };
  const { value: first } = await settle(
    collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, new Map(), hidden),
  );
  expect([...first!.frames.keys()]).toEqual([0]);
  expect(first!.gaps).toEqual([gap]);
  expect([...hidden]).toEqual(["silent"]);
  // Fake timers stay still: a collection that awaited the silent frame would never settle.
  const input = { type: "pointerdown" as const, x: 4, y: 5 };
  const second = await collectCooperationFrames(
    7,
    COOPERATION_ARM,
    "lease",
    input,
    new Map(),
    hidden,
  );
  expect(second.gaps).toEqual([gap]);
  expect(send.mock.calls.filter(([, , target]) => target.documentId === "silent")).toHaveLength(1);
  expect(ownerQueries(send)).toEqual([main.documentId, main.documentId]);
});

it("collects a remembered hidden frame again once its element is displayed", async () => {
  const silent = child(2, "silent", "https://page.test/sandbox");
  const owners: Record<string, FrameOwner[]> = { [main.documentId]: [{ hidden: true, url: null }] };
  let answering = false;
  const send = page(owners, (id) => id === "silent" && !answering);
  bridge(send, [main, silent]);
  const hidden: HiddenFrames = new Set();
  await settle(
    collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, new Map(), hidden),
  );
  owners[main.documentId] = [{ hidden: false, url: null }];
  const { error } = await settle(
    collectCooperationFrames(7, COOPERATION_READ, "lease", undefined, new Map(), hidden),
  );
  expect(error).toBeInstanceOf(FrameUnresponsiveError);
  expect(hidden.size).toBe(0);
  answering = true;
  const shown = await collectCooperationFrames(
    7,
    COOPERATION_READ,
    "lease",
    undefined,
    new Map(),
    hidden,
  );
  expect([...shown.frames.keys()]).toEqual([0, 2]);
  expect(shown.gaps).toEqual([]);
});

it.each([
  [
    "an identified displayed same-origin sibling",
    ["https://page.test/a", "https://page.test/b"],
    [
      { hidden: true, url: "https://page.test/a" },
      { hidden: false, url: "https://page.test/b" },
    ],
    true,
  ],
  [
    "a displayed cross-origin sibling",
    ["https://page.test/a", "https://ads.test/b"],
    [
      { hidden: true, url: null },
      { hidden: false, url: null },
    ],
    false,
  ],
  [
    "a displayed sibling with the same URL",
    ["https://page.test/a", "https://page.test/a"],
    [
      { hidden: true, url: "https://page.test/a" },
      { hidden: false, url: "https://page.test/a" },
    ],
    false,
  ],
  [
    "a displayed element for no known document",
    ["https://page.test/a", "https://page.test/b"],
    [
      { hidden: true, url: "https://page.test/a" },
      { hidden: false, url: "https://page.test/c" },
    ],
    false,
  ],
  [
    "an element count that differs from the frame inventory",
    ["https://page.test/a", "https://page.test/b"],
    [{ hidden: true, url: null }],
    false,
  ],
  [
    "an unreadable parent reply",
    ["https://page.test/a", "https://page.test/b"],
    { hidden: true },
    false,
  ],
])("decides a silent child with %s", async (_case, [silentUrl, otherUrl], facts, concealed) => {
  const silent = child(2, "silent", silentUrl);
  const send = page({ [main.documentId]: facts }, (id) => id === "silent");
  bridge(send, [main, silent, child(3, "other", otherUrl)]);
  const { value, error } = await settle(collectCooperationFrames(7, COOPERATION_READ, "lease"));
  if (concealed) {
    expect([...value!.frames.keys()]).toEqual([0, 3]);
    expect(value!.gaps).toEqual([{ frame_id: 2, url: silentUrl, reason: "hidden_frame" }]);
  } else expect(error).toBeInstanceOf(FrameUnresponsiveError);
});

it("does not conceal a frame when the inventory changes while its parent is read", async () => {
  const silent = child(2, "silent", "https://page.test/sandbox");
  const send = page({ [main.documentId]: [{ hidden: true, url: null }] }, (id) => id === "silent");
  bridge(send, [main, silent]);
  vi.mocked(chrome.webNavigation).getAllFrames = vi
    .fn()
    .mockResolvedValueOnce([main, silent])
    .mockResolvedValueOnce([main, silent])
    .mockResolvedValue([main, { ...silent, url: "https://page.test/moved" }]);
  const { error } = await settle(collectCooperationFrames(7, COOPERATION_READ, "lease"));
  expect(error).toBeInstanceOf(FrameUnresponsiveError);
  expect(ownerQueries(send)).toEqual([main.documentId]);
});

it("treats silent frames nested in a hidden frame as hidden without asking the silent parent", async () => {
  const outer = child(2, "outer", "https://page.test/outer");
  const inner = child(3, "inner", "https://page.test/inner", 2);
  const send = page(
    { [main.documentId]: [{ hidden: true, url: null }] },
    (id) => id !== main.documentId,
  );
  bridge(send, [main, outer, inner]);
  const { value } = await settle(collectCooperationFrames(7, COOPERATION_READ, "lease"));
  expect(value!.gaps.map((gap) => [gap.frame_id, gap.reason])).toEqual([
    [2, "hidden_frame"],
    [3, "hidden_frame"],
  ]);
  expect(ownerQueries(send)).toEqual([main.documentId]);
});

it("records a hidden child that cannot host a collector as a gap", async () => {
  const blocked = child(2, "blocked", "https://page.test/blocked");
  const send = vi.fn(async (_tab: number, message: { kind: string }, target: Target) => {
    if (message.kind === COOPERATION_OWNERS) return [{ hidden: true, url: null }];
    if (target.documentId === "blocked") throw missingReceiver();
    return frame();
  });
  bridge(send, [main, blocked]).mockRejectedValue(new Error("Cannot access contents of the page"));
  expect((await collectCooperationFrames(7, COOPERATION_READ, "lease")).gaps).toEqual([
    { frame_id: 2, url: blocked.url, reason: "hidden_frame" },
  ]);
});

it("never conceals a silent main page and does not ask during release", async () => {
  const silent = child(2, "silent", "https://page.test/sandbox");
  const send = page({ [main.documentId]: [{ hidden: true, url: null }] }, () => true);
  bridge(send, [main, silent]);
  const { error } = await settle(collectCooperationFrames(7, COOPERATION_READ, "lease"));
  expect(error).toMatchObject({
    frames: [
      { frame_id: 0, url: main.url },
      { frame_id: 2, url: silent.url },
    ],
  });
  send.mockClear();
  const released = await settle(
    collectCooperationFrames(
      7,
      COOPERATION_DISABLE,
      "lease",
      undefined,
      new Map(),
      new Set(["silent"]),
    ),
  );
  expect(released.error).toBeInstanceOf(FrameUnresponsiveError);
  expect(ownerQueries(send)).toEqual([]);
});

it("arms controlled frames on webNavigation.onCommitted and coalesces subframe bursts with a 50ms debounce", async () => {
  vi.useFakeTimers();
  const committedListeners = new Set<
    (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void
  >();
  const messageListeners = new Set<
    (message: unknown, sender: chrome.runtime.MessageSender) => void
  >();
  const frames = [main];
  const sendMessage = vi.fn(async (_tab: number, message: { kind: string }) => {
    if (message.kind === COOPERATION_ARM_FRAME) return { ok: true };
    return frame();
  });
  const executeScript = vi.fn().mockResolvedValue([]);
  vi.stubGlobal("chrome", {
    runtime: {
      id: "test",
      onMessage: {
        addListener: (listener: (message: unknown, sender: chrome.runtime.MessageSender) => void) =>
          messageListeners.add(listener),
        removeListener: (
          listener: (message: unknown, sender: chrome.runtime.MessageSender) => void,
        ) => messageListeners.delete(listener),
      },
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => [...frames]),
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: {
        addListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.add(listener),
        removeListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.delete(listener),
      },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({ id, windowId: 10, url: main.url })),
      sendMessage,
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetached: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript },
  });

  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [7] }),
      ensureActiveTab: async () => 7,
      remove: async () => {},
    },
  });
  await manager.start("s-1");

  const controller = attachCooperation(
    manager,
    () => {},
    () => {},
  );
  controller.startSession("s-1");

  // Uncontrolled tab 99 must be ignored completely.
  for (const listener of committedListeners) {
    listener({
      tabId: 99,
      frameId: 0,
      documentId: "uncontrolled-doc",
    } as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
  }
  expect(sendMessage).not.toHaveBeenCalled();

  // Burst of 4 child frames committing on controlled tab 7:
  for (let i = 1; i <= 4; i++) {
    const docId = `child-doc-${i}`;
    frames.push({ ...main, frameId: i, documentId: docId });
    for (const listener of committedListeners) {
      listener({
        tabId: 7,
        frameId: i,
        documentId: docId,
      } as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
    }
  }

  // Immediate targeted COOPERATION_ARM_FRAME per committed child document, but 0 full-tab getAllFrames scans before 50ms!
  expect(
    sendMessage.mock.calls.filter((call) => call[1]?.kind === COOPERATION_ARM_FRAME),
  ).toHaveLength(4);
  expect(chrome.webNavigation.getAllFrames).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(COOPERATION_SUBFRAME_DEBOUNCE_MS);
  expect(chrome.webNavigation.getAllFrames).toHaveBeenCalledExactlyOnceWith({ tabId: 7 });
  expect(executeScript).not.toHaveBeenCalled();
});

it("injects cooperation.js into dynamic subframes on COOPERATION_SUBFRAME_READY even when another frame script returns undefined and onCommitted resets the 50ms debounce", async () => {
  vi.useFakeTimers();
  const committedListeners = new Set<
    (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void
  >();
  const messageListeners = new Set<
    (message: unknown, sender: chrome.runtime.MessageSender) => void
  >();
  const removedListeners = new Set<(tabId: number) => void>();

  const blankChild = {
    ...main,
    frameId: 2,
    parentFrameId: 0,
    documentId: "blank-with-record-frame",
    url: "about:blank",
  };
  const committedChild = {
    ...main,
    frameId: 3,
    parentFrameId: 0,
    documentId: "committed-child",
    url: "https://page.test/child",
  };
  const frames = [main, blankChild];
  const cooperationInjectedDocs = new Set([main.documentId, committedChild.documentId]);

  const sendMessage = vi.fn(
    async (_tab: number, message: { kind: string }, target?: { documentId?: string }) => {
      const docId = target?.documentId;
      // Simulate `record-frame.js` already active in `blank-with-record-frame`:
      // its `chrome.runtime.onMessage` listener returns `false`, so `sendMessage`
      // resolves to `undefined` instead of rejecting with "Receiving end does not exist"
      // until `cooperation.js` is explicitly injected into that documentId.
      if (docId && !cooperationInjectedDocs.has(docId)) {
        return undefined;
      }
      if (message.kind === COOPERATION_ARM_FRAME) return { ok: true };
      return { ...frame(), document: `uuid-${docId ?? "main"}` };
    },
  );
  const executeScript = vi.fn(
    async (injection: { target: { tabId: number; documentIds?: string[] }; files?: string[] }) => {
      if (injection.files?.includes("content-scripts/cooperation.js")) {
        for (const docId of injection.target.documentIds ?? []) {
          cooperationInjectedDocs.add(docId);
        }
      }
      return [];
    },
  );

  vi.stubGlobal("chrome", {
    runtime: {
      id: "test",
      onMessage: {
        addListener: (listener: (message: unknown, sender: chrome.runtime.MessageSender) => void) =>
          messageListeners.add(listener),
        removeListener: (
          listener: (message: unknown, sender: chrome.runtime.MessageSender) => void,
        ) => messageListeners.delete(listener),
      },
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => [...frames]),
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: {
        addListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.add(listener),
        removeListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.delete(listener),
      },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({ id, windowId: 10, url: main.url })),
      sendMessage,
      onRemoved: {
        addListener: (listener: (tabId: number) => void) => removedListeners.add(listener),
        removeListener: (listener: (tabId: number) => void) => removedListeners.delete(listener),
      },
      onDetached: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript },
  });

  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [7] }),
      ensureActiveTab: async () => 7,
      remove: async () => {},
    },
  });
  await manager.start("s-1");

  const controller = attachCooperation(
    manager,
    () => {},
    () => {},
  );
  controller.startSession("s-1");

  // t = 0ms: dynamic empty `about:blank` iframe notifies COOPERATION_SUBFRAME_READY.
  for (const listener of messageListeners) {
    listener({ kind: COOPERATION_SUBFRAME_READY }, {
      id: "test",
      tab: { id: 7 },
    } as chrome.runtime.MessageSender);
  }

  // t = 20ms: a sibling navigated iframe commits, resetting the 50ms debounce timer via `scheduleObserveTab(7)`.
  // `clearObserveTimer(7)` MUST NOT lose `subframeNeedsInject` for tab 7!
  await vi.advanceTimersByTimeAsync(20);
  frames.push(committedChild);
  for (const listener of committedListeners) {
    listener({
      tabId: 7,
      frameId: committedChild.frameId,
      documentId: committedChild.documentId,
    } as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
  }

  // t = 55ms (35ms after reset): debounce has not fired yet.
  await vi.advanceTimersByTimeAsync(35);
  expect(executeScript).not.toHaveBeenCalled();

  // t = 70ms (50ms after reset): `injectCooperationAllFrames(7)` runs BEFORE `controller.observeTab(7)`,
  // injecting `cooperation.js` ONLY into `blank-with-record-frame` so `COOPERATION_READ` succeeds across all 3 frames!
  await vi.advanceTimersByTimeAsync(15);
  expect(executeScript).toHaveBeenCalledExactlyOnceWith({
    target: { tabId: 7, documentIds: ["blank-with-record-frame"] },
    files: ["content-scripts/cooperation.js"],
    injectImmediately: true,
  });
  expect(controller.view(7)?.mode).toBe("syncing");
  expect(controller.controlGuard("s-1", 7)).not.toThrow();

  // Closing the tab before the 50ms timer expires clears `subframeNeedsInject` cleanly.
  executeScript.mockClear();
  cooperationInjectedDocs.delete("blank-with-record-frame");
  for (const listener of messageListeners) {
    listener({ kind: COOPERATION_SUBFRAME_READY }, {
      id: "test",
      tab: { id: 7 },
    } as chrome.runtime.MessageSender);
  }
  for (const listener of removedListeners) {
    listener(7);
  }
  await vi.advanceTimersByTimeAsync(COOPERATION_SUBFRAME_DEBOUNCE_MS);
  expect(executeScript).not.toHaveBeenCalled();
});

it("forwards the active tab lease on COOPERATION_ARM_FRAME and disarms an in-flight arm that races release", async () => {
  vi.useFakeTimers();
  const committedListeners = new Set<
    (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void
  >();
  let resolveInFlightArm!: (value: { ok: true }) => void;
  let holdNextArm = false;
  const sendMessage = vi.fn(async (_tab: number, message: { kind: string; lease?: string }) => {
    if (message.kind === COOPERATION_ARM_FRAME) {
      if (holdNextArm) {
        holdNextArm = false;
        return new Promise<{ ok: true }>((resolve) => {
          resolveInFlightArm = resolve;
        });
      }
      return { ok: true };
    }
    return frame();
  });
  vi.stubGlobal("chrome", {
    runtime: {
      id: "test",
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => [main]),
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: {
        addListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.add(listener),
        removeListener: (
          listener: (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void,
        ) => committedListeners.delete(listener),
      },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({ id, windowId: 10, url: main.url })),
      sendMessage,
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetached: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn().mockResolvedValue([]) },
  });

  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [7] }),
      ensureActiveTab: async () => 7,
      remove: async () => {},
    },
  });
  await manager.start("s-1");
  const controller = attachCooperation(
    manager,
    () => {},
    () => {},
  );
  controller.startSession("s-1");

  // Initial observation establishes the tab's active lease.
  await controller.observeTab(7);
  const readCall = sendMessage.mock.calls.find(([, msg]) => msg.kind === COOPERATION_READ);
  const activeLease = readCall?.[1].lease;
  expect(activeLease).toEqual(expect.any(String));

  // Subsequent onCommitted forwards that active lease in COOPERATION_ARM_FRAME.
  sendMessage.mockClear();
  holdNextArm = true;
  for (const listener of committedListeners) {
    listener({
      tabId: 7,
      frameId: 2,
      documentId: "racing-child",
    } as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
  }
  expect(sendMessage).toHaveBeenCalledWith(
    7,
    { kind: COOPERATION_ARM_FRAME, lease: activeLease },
    { documentId: "racing-child" },
  );

  // Release the tab while the arm RPC is still in flight; once it resolves, bridge must disarm it.
  controller.releaseTab(7);
  resolveInFlightArm({ ok: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenCalledWith(
    7,
    { kind: COOPERATION_DISABLE, lease: activeLease },
    { documentId: "racing-child" },
  );
});

it("carries the active lease into injectCooperationAllFrames and never rearms a tab released mid-injection", async () => {
  vi.useFakeTimers();
  const messageListeners: Array<
    (message: unknown, sender: chrome.runtime.MessageSender) => unknown
  > = [];
  let resolveInject!: () => void;
  let injectedDynamicFrame = false;
  const sendMessage = vi.fn(
    async (
      _tabId: number,
      message: { kind?: string; lease?: string },
      target?: { documentId?: string },
    ) => {
      if (message.kind === COOPERATION_ARM_FRAME) {
        if (target?.documentId === "dyn-iframe" && !injectedDynamicFrame) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        return { ok: true };
      }
      if (message.kind === COOPERATION_READ) {
        return {
          revision: 1,
          typing: false,
          focused: false,
          dirty: false,
          focusMoved: false,
          edits: 0,
          scrolls: 0,
          selection: 0,
          interaction: 0,
          structure: 0,
        };
      }
      return { ok: true };
    },
  );
  const executeScript = vi.fn(
    () =>
      new Promise<unknown[]>((resolve) => {
        resolveInject = () => {
          injectedDynamicFrame = true;
          resolve([]);
        };
      }),
  );

  vi.stubGlobal("chrome", {
    runtime: {
      id: "ext",
      onMessage: {
        addListener: (fn: (message: unknown, sender: chrome.runtime.MessageSender) => unknown) => {
          messageListeners.push(fn);
        },
        removeListener: vi.fn(),
      },
    },
    webNavigation: {
      getAllFrames: vi.fn().mockResolvedValue([
        { frameId: 0, parentFrameId: -1, documentId: "root-doc", url: "https://example.com" },
        { frameId: 2, parentFrameId: 0, documentId: "dyn-iframe", url: "https://child.example" },
      ]),
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      get: vi.fn().mockResolvedValue({ id: 7, windowId: 10, active: true }),
      sendMessage,
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetached: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript },
  });

  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [7] }),
      ensureActiveTab: async () => 7,
      remove: async () => {},
    },
  });
  await manager.start("s-1");
  const controller = attachCooperation(
    manager,
    () => {},
    () => {},
  );
  controller.startSession("s-1");

  await controller.observeTab(7);
  const activeLease = sendMessage.mock.calls.find(([, msg]) => msg.kind === COOPERATION_READ)?.[1]
    .lease;
  expect(activeLease).toEqual(expect.any(String));

  sendMessage.mockClear();
  executeScript.mockClear();

  // Dynamic iframe notifies readiness -> debounced injectCooperationAllFrames starts.
  for (const listener of messageListeners) {
    listener({ kind: COOPERATION_SUBFRAME_READY }, {
      id: "ext",
      tab: { id: 7 },
    } as chrome.runtime.MessageSender);
  }
  await vi.advanceTimersByTimeAsync(50);

  expect(sendMessage).toHaveBeenCalledWith(
    7,
    { kind: COOPERATION_ARM_FRAME, lease: activeLease },
    { documentId: "dyn-iframe" },
  );
  expect(executeScript).toHaveBeenCalledTimes(1);

  // Release tab BEFORE executeScript finishes.
  sendMessage.mockClear();
  controller.releaseTab(7);
  await Promise.resolve();
  resolveInject();
  await vi.advanceTimersByTimeAsync(0);

  // Must NOT send a post-injection COOPERATION_ARM_FRAME after release.
  expect(
    sendMessage.mock.calls.filter(([, msg]) => msg.kind === COOPERATION_ARM_FRAME),
  ).toHaveLength(0);
});

it("retires silent hidden child iframes at EARLY_HIDDEN_PROBE_MS when replyTimeoutMs exceeds FRAME_REPLY_TIMEOUT_MS", async () => {
  const silent = child(2, "silent", "https://page.test/hidden-slow");
  const send = page({ [main.documentId]: [{ hidden: true, url: null }] }, (id) => id === "silent");
  bridge(send, [main, silent]);
  const hidden: HiddenFrames = new Set();
  const pending = collectCooperationFrames(
    7,
    COOPERATION_READ,
    "lease",
    undefined,
    new Map(),
    hidden,
    false,
    8_000,
  );
  await vi.advanceTimersByTimeAsync(EARLY_HIDDEN_PROBE_MS);
  const result = await pending;
  expect([...result.frames.keys()]).toEqual([0]);
  expect(result.gaps).toEqual([{ frame_id: 2, url: silent.url, reason: "hidden_frame" }]);
});

it("describeFrameOwners walks nested shadow DOMs without losing hidden/shown iframe metadata", () => {
  document.body.innerHTML = `<iframe id="shown" style="width:100px;height:50px"></iframe><div id="host"></div>`;
  const shown = document.querySelector<HTMLIFrameElement>("#shown")!;
  shown.getClientRects = () => [{ width: 100, height: 50 }] as unknown as DOMRectList;
  shown.getBoundingClientRect = () =>
    ({ width: 100, height: 50, left: 0, top: 0, right: 100, bottom: 50 }) as DOMRect;
  const host = document.querySelector<HTMLDivElement>("#host")!;
  const sr = host.attachShadow({ mode: "open" });
  sr.innerHTML = `<iframe id="hidden-nested" style="display:none" src="https://child.test/embed"></iframe>`;
  const nested = sr.querySelector<HTMLIFrameElement>("#hidden-nested")!;
  nested.getClientRects = () => [] as unknown as DOMRectList;
  nested.getBoundingClientRect = () =>
    ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }) as DOMRect;

  const owners = describeFrameOwners(document, (el) => el.shadowRoot, { includeDeclaredSrc: true });
  expect(owners).toHaveLength(2);
  expect(owners[0]?.hidden).toBe(false);
  expect(owners[1]).toMatchObject({ hidden: true, declaredSrc: "https://child.test/embed" });
});

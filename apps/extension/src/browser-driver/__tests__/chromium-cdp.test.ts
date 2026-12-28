import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedRunner } from "@/cooperation/action-guard";
import { SessionManager } from "@/session-manager/manager";
import { RefStore } from "@/session-manager/ref-store";
import { prepareBackgroundExecution } from "@/tools/background-execution";
import { handleNavigate } from "@/tools/navigation";
import { type ChromeTabsApi, sessionCdpRunner } from "@/tools/shared";
import { handleWaitForNavigation } from "@/tools/waits";
import {
  type CdpDebuggee,
  type CdpDebuggerApi,
  ChromiumCdp,
  DEBUGGER_ATTACH_FENCE_WAIT_MS,
  DEBUGGER_ATTACH_TIMEOUT_MS,
  DEFAULT_IDLE_DETACH_MS,
} from "../chromium-cdp";
import { CdpReadTimeoutError, READ_TIMEOUT_MS } from "../command-deadline";
import { StaleFrameHandleError, toRootFrameHandle } from "../frame-handles";

function fakeChromeEvent<TArgs extends unknown[]>() {
  const listeners = new Set<(...args: TArgs) => void>();
  return {
    listeners,
    addListener: vi.fn((cb: (...args: TArgs) => void) => listeners.add(cb)),
    removeListener: vi.fn((cb: (...args: TArgs) => void) => listeners.delete(cb)),
    fire: (...args: TArgs) => {
      for (const cb of listeners) cb(...args);
    },
  };
}

function fakeApi() {
  const onEvent = fakeChromeEvent<[CdpDebuggee, string, unknown]>();
  const onDetach = fakeChromeEvent<[chrome.debugger.Debuggee, string]>();
  const api: CdpDebuggerApi = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({ ok: true })),
    // biome-ignore lint/suspicious/noExplicitAny: minimal chrome.events.Event shim
    onEvent: onEvent as any,
    // biome-ignore lint/suspicious/noExplicitAny: minimal chrome.events.Event shim
    onDetach: onDetach as any,
  };
  return { api, onEvent, onDetach };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ChromiumCdp", () => {
  it.each([
    "abort",
    "replacement",
  ] as const)("does not downgrade %s during an OOPIF tree read to a missing child", async (ending) => {
    const { api, onEvent } = fakeApi();
    let finishChild!: (value: object) => void;
    let childStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      childStarted = resolve;
    });
    const childReply = new Promise<object>((resolve) => {
      finishChild = resolve;
    });
    vi.mocked(api.sendCommand).mockImplementation(async (target, method) => {
      if (method === "Page.getFrameTree") {
        if (target.sessionId === "child-session") {
          childStarted();
          return childReply;
        }
        return {
          frameTree: {
            frame: { id: "main" },
            childFrames: [{ frame: { id: "child", parentId: "main" } }],
          },
        };
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const signal = new AbortController();
    try {
      await cdp.ensureAttached(4);
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "child-session",
        targetInfo: { type: "iframe", targetId: "child" },
      });
      const graph = cdp.getFrameDocuments(4, signal.signal);
      await started;
      if (ending === "abort") signal.abort();
      else {
        await cdp.detach(4);
        await cdp.ensureAttached(4);
      }
      const callsBeforeReply = vi.mocked(api.sendCommand).mock.calls.length;
      finishChild({ frameTree: { frame: { id: "child" } } });
      await expect(graph).rejects.toMatchObject({
        name: ending === "abort" ? "AbortError" : "CdpAttachmentChangedError",
      });
      expect(api.sendCommand).toHaveBeenCalledTimes(callsBeforeReply);
      expect(api.attach).toHaveBeenCalledTimes(ending === "abort" ? 1 : 2);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("isolates a known child tree timeout and keeps it gated until recovery", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onEvent } = fakeApi();
    let finish!: (value: object) => void;
    let childReads = 0;
    vi.mocked(api.sendCommand).mockImplementation(async (target, method) => {
      if (method === "Page.getFrameTree") {
        if (target.sessionId === "child-session") {
          childReads++;
          if (childReads === 1)
            return new Promise((resolve) => {
              finish = resolve;
            });
          return { frameTree: { frame: { id: "child" } } };
        }
        return {
          frameTree: {
            frame: { id: "main" },
            childFrames: [
              { frame: { id: "child", parentId: "main" } },
              { frame: { id: "healthy", parentId: "main" } },
            ],
          },
        };
      }
      if (method === "DOM.getFrameOwner") return { backendNodeId: 100 };
      return {};
    });
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(4);
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "child-session",
        targetInfo: { type: "iframe", targetId: "child" },
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const capture = cdp.getFrameDocuments(4);
        await vi.advanceTimersByTimeAsync(11_000);
        const graph = await capture;
        expect(graph.frames.map((frame) => frame.frameId)).toEqual(["main", "healthy"]);
        expect(graph.unavailableFrames).toEqual([
          {
            frameId: "child",
            parentFrameId: "main",
            processKey: "oopif:child",
            isOutOfProcess: true,
          },
        ]);
        expect(childReads).toBe(1);
      }
      finish({ frameTree: { frame: { id: "child" } } });
      await vi.advanceTimersByTimeAsync(0);
      const recovered = cdp.getFrameDocuments(4);
      await vi.advanceTimersByTimeAsync(100);
      expect((await recovered).frames.find((frame) => frame.frameId === "child")).toMatchObject({
        frameId: "child",
        processKey: "oopif:child",
        isOutOfProcess: true,
      });
      expect(childReads).toBe(2);
    } finally {
      cdp.dispose();
    }
  });
  it("configures frame auto-attach once per debugger session and reapplies after detach", async () => {
    const { api, onDetach } = fakeApi();
    vi.mocked(api.sendCommand).mockResolvedValue({ frameTree: { frame: { id: "main" } } });
    const cdp = new ChromiumCdp(api);
    const calls = () =>
      vi.mocked(api.sendCommand).mock.calls.filter((c) => c[1] === "Target.setAutoAttach");
    await cdp.ensureAttached(4);
    await Promise.all([cdp.getFrameDocuments(4), cdp.getFrameDocuments(4)]);
    await cdp.getFrameDocuments(4);
    expect(calls()).toHaveLength(1);
    onDetach.fire({ tabId: 4 }, "canceled_by_user");
    await cdp.getFrameDocuments(4);
    expect(calls()).toHaveLength(2);
    await cdp.detachAll();
    await cdp.getFrameDocuments(4);
    expect(calls()).toHaveLength(3);
    cdp.dispose();
  });

  it("retries frame discovery after a failed configuration", async () => {
    const { api } = fakeApi();
    let attempts = 0;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Target.setAutoAttach" && ++attempts === 1) throw new Error("transient");
      return { frameTree: { frame: { id: "main" } } };
    });
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(4);
    await cdp.getFrameDocuments(4);
    await cdp.getFrameDocuments(4);
    expect(attempts).toBe(2);
    cdp.dispose();
  });

  it("retains a timed-out child configuration until its late reply, without resending it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onEvent } = fakeApi();
    let childConfigurations = 0;
    let finish!: (value: object) => void;
    vi.mocked(api.sendCommand).mockImplementation(
      async (target: chrome.debugger.Debuggee & { sessionId?: string }, method: string) => {
        if (method === "Target.setAutoAttach" && target.sessionId === "child") {
          childConfigurations += 1;
          if (childConfigurations === 1)
            return new Promise((resolve) => {
              finish = resolve;
            });
          return {};
        }
        if (method === "DOM.getFrameOwner") return { backendNodeId: 200 };
        if (method !== "Page.getFrameTree") return {};
        if (target.sessionId === "child")
          return { frameTree: { frame: { id: "child", url: "https://child.test" } } };
        return {
          frameTree: {
            frame: { id: "main", url: "https://app.test" },
            childFrames: [{ frame: { id: "child", parentId: "main", url: "https://child.test" } }],
          },
        };
      },
    );
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(4);
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "child",
        targetInfo: { type: "iframe", targetId: "child" },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(childConfigurations).toBe(1);
      const graph = cdp.getFrameDocuments(4);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await graph).unavailableFrames?.map((frame) => frame.frameId)).toEqual(["child"]);
      expect(childConfigurations).toBe(1);
      finish({});
      await vi.advanceTimersByTimeAsync(0);
      const recovered = cdp.getFrameDocuments(4);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await recovered).frames.find((frame) => frame.frameId === "child")).toMatchObject({
        frameId: "child",
        processKey: "oopif:child",
        isOutOfProcess: true,
      });
      expect(childConfigurations).toBe(1);
    } finally {
      cdp.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["Target.setAutoAttach", undefined],
    ["Page.getFrameTree", "child"],
    ["DOM.getFrameOwner", undefined],
  ])("propagates a %s read timeout instead of returning a partial frame graph", async (stuckMethod, stuckSession) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onEvent } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(
      async (target: chrome.debugger.Debuggee & { sessionId?: string }, method: string) => {
        if (method === stuckMethod && target.sessionId === stuckSession)
          return new Promise(() => {});
        if (method === "DOM.getFrameOwner") return { backendNodeId: 200 };
        if (method !== "Page.getFrameTree") return {};
        if (target.sessionId === "child")
          return { frameTree: { frame: { id: "child", url: "https://child.test" } } };
        return {
          frameTree: {
            frame: { id: "main", url: "https://app.test" },
            childFrames: [{ frame: { id: "child", parentId: "main", url: "https://child.test" } }],
          },
        };
      },
    );
    const cdp = new ChromiumCdp(api);
    try {
      if (stuckMethod !== "Target.setAutoAttach") {
        await cdp.ensureAttached(4);
        onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", { sessionId: "child" });
      }
      const graph = cdp.getFrameDocuments(4);
      const rejected = expect(graph).rejects.toThrow(`${stuckMethod} timed out`);
      // Root initialization must not resend the configuration after its deadline.
      await vi.advanceTimersByTimeAsync(22_000);
      await rejected;
      if (stuckMethod === "Target.setAutoAttach")
        expect(
          vi.mocked(api.sendCommand).mock.calls.filter((call) => call[1] === stuckMethod),
        ).toHaveLength(1);
    } finally {
      cdp.dispose();
      vi.useRealTimers();
    }
  });

  it("refuses further reads while a timed-out read is still running, until it settles", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onEvent } = fakeApi();
    let finish!: (value: unknown) => void;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "DOMSnapshot.captureSnapshot")
        return new Promise((resolve) => {
          finish = resolve;
        });
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const reads = () =>
      vi.mocked(api.sendCommand).mock.calls.filter((c) => c[1] === "DOMSnapshot.captureSnapshot");
    try {
      await cdp.ensureAttached(4);
      const first = expect(cdp.send(4, "DOMSnapshot.captureSnapshot")).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(20_000);
      await first;
      await expect(cdp.send(4, "Accessibility.getFullAXTree")).rejects.toThrow(
        "still pending in Chrome",
      );
      await expect(cdp.send(4, "Runtime.evaluate", { expression: "1" })).rejects.toThrow(
        "still pending in Chrome",
      );
      // Navigation is allowed, but its event must not release a pending read.
      await cdp.send(4, "Page.navigate", { url: "https://example.test/next" });
      onEvent.fire({ tabId: 4 }, "Page.frameNavigated", { frame: { id: "main" } });
      await expect(cdp.send(4, "Page.getLayoutMetrics")).rejects.toThrow("still pending in Chrome");
      await expect(cdp.send(5, "Accessibility.getFullAXTree")).resolves.toEqual({});
      expect(reads()).toHaveLength(1);
      finish({ documents: [] });
      await vi.advanceTimersByTimeAsync(0);
      await expect(cdp.send(4, "Accessibility.getFullAXTree")).resolves.toEqual({});
    } finally {
      cdp.dispose();
      vi.useRealTimers();
    }
  });

  it("clears the stuck-read fence when the tab detaches", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onDetach } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) =>
      method === "DOMSnapshot.captureSnapshot" ? new Promise(() => {}) : {},
    );
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(4);
      const first = expect(cdp.send(4, "DOMSnapshot.captureSnapshot")).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(20_000);
      await first;
      onDetach.fire({ tabId: 4 }, "canceled_by_user");
      await expect(cdp.send(4, "Accessibility.getFullAXTree")).resolves.toEqual({});
    } finally {
      cdp.dispose();
      vi.useRealTimers();
    }
  });

  it("changes attachment identity only across real debugger attachments", async () => {
    const { api, onEvent, onDetach } = fakeApi();
    const cdp = new ChromiumCdp(api);
    expect(cdp.getAttachmentId(4)).toBeUndefined();
    await cdp.ensureAttached(4);
    const first = cdp.getAttachmentId(4);
    expect(first).toBeTruthy();
    await cdp.ensureAttached(4);
    onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", { sessionId: "child" });
    expect(cdp.getAttachmentId(4)).toBe(first);
    onDetach.fire({ tabId: 4 }, "target_closed");
    expect(cdp.getAttachmentId(4)).toBeUndefined();
    await cdp.ensureAttached(4);
    expect(cdp.getAttachmentId(4)).not.toBe(first);
    await cdp.detach(4);
    expect(cdp.getAttachmentId(4)).toBeUndefined();
  });

  it("discovers multiple iframe targets and recursively routes nested OOPIF commands", async () => {
    const { api, onEvent } = fakeApi();
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (
        target: chrome.debugger.Debuggee & { sessionId?: string },
        method: string,
        params?: { frameId?: string },
      ) => {
        if (method === "DOM.getFrameOwner") {
          return { backendNodeId: params?.frameId === "nested" ? 300 : 200 };
        }
        if (method !== "Page.getFrameTree") return {};
        if (target.sessionId === "right-session") {
          return {
            frameTree: {
              frame: { id: "right", url: "https://right.test" },
              childFrames: [
                { frame: { id: "nested", parentId: "right", url: "https://nested.test" } },
              ],
            },
          };
        }
        if (target.sessionId === "nested-session") {
          return { frameTree: { frame: { id: "nested", url: "https://nested.test" } } };
        }
        return {
          frameTree: {
            frame: { id: "main", url: "https://app.test" },
            childFrames: [
              { frame: { id: "left", parentId: "main", url: "https://left.test" } },
              {
                frame: { id: "right", parentId: "main", url: "https://right.test" },
                childFrames: [
                  { frame: { id: "nested", parentId: "right", url: "https://nested.test" } },
                ],
              },
            ],
          },
        };
      },
    );
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(4);
    onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", { sessionId: "right-session" });
    onEvent.fire({ tabId: 4 } as chrome.debugger.Debuggee, "Target.attachedToTarget", {
      sessionId: "nested-session",
    });

    const graph = await cdp.getFrameDocuments(4);

    expect(graph.frames).toHaveLength(4);
    expect(graph.frames.find((frame) => frame.frameId === "left")).toMatchObject({
      processKey: "root",
      isOutOfProcess: false,
    });
    expect(graph.frames.find((frame) => frame.frameId === "right")).toMatchObject({
      processKey: "oopif:right",
      isOutOfProcess: true,
    });
    expect(graph.frames.find((frame) => frame.frameId === "nested")).toMatchObject({
      processKey: "oopif:nested",
      isOutOfProcess: true,
    });
    expect(graph.frames.find((frame) => frame.frameId === "right")?.ownerBackendNodeId).toBe(200);
    expect(graph.frames.find((frame) => frame.frameId === "nested")?.ownerBackendNodeId).toBe(300);
    expect(api.sendCommand).toHaveBeenCalledWith(
      { tabId: 4, sessionId: "right-session" },
      "DOM.getFrameOwner",
      { frameId: "nested" },
    );
    expect(api.sendCommand).toHaveBeenCalledWith(
      { tabId: 4, sessionId: "nested-session" },
      "Target.setAutoAttach",
      expect.objectContaining({ flatten: true }),
    );
  });

  it("waits for recursively attached iframe targets without a depth limit", async () => {
    const { api, onEvent } = fakeApi();
    const depth = 6;
    const scheduled = new Set<string>();
    const nestedTree = (index: number): Record<string, unknown> => ({
      frame: {
        id: index === 0 ? "main" : `frame-${index}`,
        ...(index > 0 ? { parentId: index === 1 ? "main" : `frame-${index - 1}` } : {}),
      },
      ...(index < depth ? { childFrames: [nestedTree(index + 1)] } : {}),
    });
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (target: CdpDebuggee, method: string, params?: { frameId?: string }) => {
        if (method === "Target.setAutoAttach") {
          const parentIndex = target.sessionId
            ? Number(target.sessionId.replace("session-", ""))
            : 0;
          const nextIndex = parentIndex + 1;
          const key = `${target.sessionId ?? "root"}:${nextIndex}`;
          if (nextIndex <= depth && !scheduled.has(key)) {
            scheduled.add(key);
            setTimeout(() => {
              onEvent.fire(
                { tabId: 4, ...(target.sessionId ? { sessionId: target.sessionId } : {}) },
                "Target.attachedToTarget",
                {
                  sessionId: `session-${nextIndex}`,
                  targetInfo: { type: "iframe" },
                },
              );
            }, 5);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          if (!target.sessionId) return { frameTree: nestedTree(0) };
          const index = Number(target.sessionId.replace("session-", ""));
          return { frameTree: nestedTree(index) };
        }
        if (method === "DOM.getFrameOwner") {
          return { backendNodeId: Number(params?.frameId?.replace("frame-", "")) + 100 };
        }
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);

    const graph = await cdp.getFrameDocuments(4);

    expect(graph.frames).toHaveLength(depth + 1);
    for (let index = 1; index <= depth; index += 1) {
      expect(graph.frames.find((frame) => frame.frameId === `frame-${index}`)).toMatchObject({
        processKey: `oopif:frame-${index}`,
        isOutOfProcess: true,
      });
    }
  });

  it("coalesces concurrent attach calls for the same tab", async () => {
    const { api } = fakeApi();
    let releaseAttach!: () => void;
    const attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    (api.attach as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => attachGate);
    const cdp = new ChromiumCdp(api);

    const first = cdp.ensureAttached(7);
    const second = cdp.ensureAttached(7);
    await Promise.resolve();
    expect(api.attach).toHaveBeenCalledTimes(1);

    releaseAttach();
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(cdp.isAttached(7)).toBe(true);
  });

  it("attaches lazily on first send if not attached yet", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    const out = await cdp.send<{ ok: boolean }>(9, "DOM.getDocument");
    expect(out).toEqual({ ok: true });
    expect(api.attach).toHaveBeenCalledTimes(1);
    expect(api.sendCommand).toHaveBeenCalledWith({ tabId: 9 }, "DOM.getDocument", {});
  });

  it("propagates attach failures as thrown Error", async () => {
    const { api } = fakeApi();
    (api.attach as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Another debugger is already attached"),
    );
    const cdp = new ChromiumCdp(api);
    await expect(cdp.ensureAttached(5)).rejects.toThrow(/already attached/);
    expect(cdp.isAttached(5)).toBe(false);
  });

  it("rolls back the raw attach when a domain enable fails so the tab is not left stuck", async () => {
    const { api } = fakeApi();
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "Page.enable") throw new Error("Page.enable rejected");
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);

    // Raw attach succeeds, but Page.enable fails. Without the rollback
    // the debugger would stay attached while `attachedTabs` omits the id,
    // leaving the tab stuck on "Another debugger is already attached" for
    // every later call until the extension is reloaded.
    await expect(cdp.ensureAttached(42)).rejects.toThrow(/Page\.enable rejected/);
    expect(cdp.isAttached(42)).toBe(false);
    expect(api.detach).toHaveBeenCalledWith({ tabId: 42 });

    // The rollback detached, so a fresh attach can succeed afterwards.
    (api.sendCommand as ReturnType<typeof vi.fn>).mockResolvedValue({});
    await expect(cdp.ensureAttached(42)).resolves.toBeUndefined();
    expect(cdp.isAttached(42)).toBe(true);
  });

  it("send() rejects on chrome.runtime.lastError-style failures", async () => {
    const { api } = fakeApi();
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "DOM.getDocument") {
          throw "frame got detached";
        }
        return { ok: true };
      },
    );
    const cdp = new ChromiumCdp(api);
    await expect(cdp.send(1, "DOM.getDocument")).rejects.toThrow("frame got detached");
  });

  it("auto-clears the attached cache on detach event", async () => {
    const { api, onDetach } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(11);
    expect(cdp.isAttached(11)).toBe(true);
    onDetach.fire({ tabId: 11 }, "target_closed");
    expect(cdp.isAttached(11)).toBe(false);
  });

  it("detach() is idempotent and never throws", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.detach(99); // not attached
    expect(api.detach).not.toHaveBeenCalled();
    await cdp.ensureAttached(7);
    (api.detach as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("tab closed"));
    await expect(cdp.detach(7)).resolves.toBeUndefined();
    expect(cdp.isAttached(7)).toBe(false);
  });

  it.each([
    false,
    true,
  ])("waits for detach before reconnecting a returned tab (detach rejects: %s)", async (rejectDetach) => {
    const { api } = fakeApi();
    const attached = new Set<number>();
    let finishDetach!: () => void;
    vi.mocked(api.attach).mockImplementation(async ({ tabId }) => {
      if (attached.has(tabId!)) throw new Error("Another debugger is already attached");
      attached.add(tabId!);
    });
    vi.mocked(api.detach).mockImplementation(async ({ tabId }) => {
      attached.delete(tabId!);
    });
    vi.mocked(api.detach).mockImplementationOnce(
      ({ tabId }) =>
        new Promise<void>((resolve, reject) => {
          finishDetach = () => {
            attached.delete(tabId!);
            if (rejectDetach) reject(new Error("tab already detached"));
            else resolve();
          };
        }),
    );
    const cdp = new ChromiumCdp(api);
    cdp.trackSessionTab("aa11", 7);
    await cdp.ensureAttached(7);
    const returning = cdp.releaseSessionTab("aa11", 7);
    await vi.waitFor(() => expect(api.detach).toHaveBeenCalledOnce());
    let duplicateDetachFinished = false;
    const duplicateDetach = cdp.detach(7).then(() => {
      duplicateDetachFinished = true;
    });

    cdp.trackSessionTab("bb22", 7);
    // Register rejection handlers immediately; the pre-fix driver rejects
    // both commands while the browser still has the previous attachment.
    const pending = Promise.allSettled([
      cdp.send(7, "Runtime.evaluate", { expression: "document.title" }),
      cdp.send(7, "DOM.getDocument"),
    ]);
    await cdp.send(8, "DOM.getDocument");
    const finishedEarly = duplicateDetachFinished;
    finishDetach();
    await Promise.all([returning, duplicateDetach]);

    expect(await pending).toEqual([
      { status: "fulfilled", value: { ok: true } },
      { status: "fulfilled", value: { ok: true } },
    ]);
    expect(finishedEarly).toBe(false);
    expect(vi.mocked(api.attach).mock.calls.filter(([target]) => target.tabId === 7)).toHaveLength(
      2,
    );
    expect(cdp.isAttached(7)).toBe(true);
    expect(cdp.isAttached(8)).toBe(true);
    await cdp.detachSession("bb22");
    expect(api.detach).toHaveBeenCalledTimes(2);
    expect(cdp.isAttached(7)).toBe(false);
    expect(attached.has(7)).toBe(false);
    expect(cdp.isAttached(8)).toBe(true);
  });

  it("detachAll() iterates every cached tab", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    await cdp.ensureAttached(2);
    await cdp.detachAll();
    expect(api.detach).toHaveBeenCalledTimes(2);
    expect(cdp.isAttached(1)).toBe(false);
    expect(cdp.isAttached(2)).toBe(false);
  });

  it("attach enables Page domain on first send", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.send(9, "DOM.getDocument");
    expect(api.sendCommand).toHaveBeenCalledWith({ tabId: 9 }, "Page.enable", {});
  });

  it("attaches without enabling Runtime or Log", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(12);
    await cdp.send(12, "DOM.getDocument");
    await cdp.send(12, "Runtime.evaluate", { expression: "document.title" });
    const methods = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.map(
      ([, method]) => method,
    );
    expect(methods).not.toContain("Runtime.enable");
    expect(methods).not.toContain("Log.enable");
  });

  it("enables console domains on first console capture and only once", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureConsoleCapture(12);
    await cdp.ensureConsoleCapture(12);
    const methods = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.map(
      ([, method]) => method,
    );
    expect(methods.filter((method) => method === "Runtime.enable")).toHaveLength(1);
    expect(methods.filter((method) => method === "Log.enable")).toHaveLength(1);
    expect(methods.indexOf("Runtime.enable")).toBeGreaterThan(methods.indexOf("Page.enable"));
  });

  it("buffers replayed console messages before the first capture resolves", async () => {
    const { api, onEvent } = fakeApi();
    let replay: (() => void) | undefined;
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "Runtime.enable")
          replay = () =>
            onEvent.fire({ tabId: 12 }, "Runtime.consoleAPICalled", {
              type: "log",
              args: [{ type: "string", value: "before capture" }],
            });
        // Chrome may deliver replayed events after the enable reply.
        if (method === "Runtime.evaluate") replay?.();
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);
    await cdp.ensureConsoleCapture(12);
    const result = cdp.consoleEntriesSince(12, undefined, 10, 1000, false);
    expect(result.entries.map((entry) => entry.text)).toEqual(["before capture"]);
  });

  it("surfaces Runtime.enable failures and retries on the next capture", async () => {
    const { api } = fakeApi();
    let runtimeFails = true;
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "Runtime.enable" && runtimeFails) throw new Error("restricted");
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);
    await expect(cdp.ensureConsoleCapture(12)).rejects.toThrow("restricted");
    runtimeFails = false;
    await expect(cdp.ensureConsoleCapture(12)).resolves.toBeUndefined();
    const enables = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, method]) => method === "Runtime.enable",
    );
    expect(enables).toHaveLength(2);
  });

  it("keeps console capture usable when only Log.enable fails, retrying it later", async () => {
    const { api } = fakeApi();
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "Log.enable") throw new Error("restricted");
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);
    await expect(cdp.ensureConsoleCapture(12)).resolves.toBeUndefined();
    await expect(cdp.ensureConsoleCapture(12)).resolves.toBeUndefined();
    const logEnables = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, method]) => method === "Log.enable",
    );
    expect(logEnables).toHaveLength(2);
  });

  it("re-enables console domains after the debugger reattaches", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureConsoleCapture(12);
    await cdp.detach(12);
    await cdp.ensureConsoleCapture(12);
    const enables = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, method]) => method === "Runtime.enable",
    );
    expect(enables).toHaveLength(2);
  });

  it("does not mark a replacement attachment when an old replay finishes late", async () => {
    const { api } = fakeApi();
    let finishReplay!: (value: object) => void;
    let replayStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      replayStarted = resolve;
    });
    let firstReplay = true;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Runtime.evaluate" && firstReplay) {
        firstReplay = false;
        replayStarted();
        return new Promise<object>((resolve) => {
          finishReplay = resolve;
        });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const first = cdp.ensureConsoleCapture(12);
    await started;
    await cdp.detach(12);
    await cdp.ensureAttached(12);
    const rejected = expect(first).rejects.toThrow("attachment changed");
    finishReplay({});
    await rejected;
    await cdp.ensureConsoleCapture(12);
    expect(
      vi.mocked(api.sendCommand).mock.calls.filter(([, method]) => method === "Runtime.enable"),
    ).toHaveLength(2);
    cdp.dispose();
  });

  it("does not send later console setup commands to a replacement attachment", async () => {
    const { api } = fakeApi();
    let finishRuntime!: (value: object) => void;
    let runtimeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      runtimeStarted = resolve;
    });
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Runtime.enable") {
        runtimeStarted();
        return new Promise<object>((resolve) => {
          finishRuntime = resolve;
        });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const first = cdp.ensureConsoleCapture(12);
    await started;
    await cdp.detach(12);
    await cdp.ensureAttached(12);
    const rejected = expect(first).rejects.toThrow("attachment changed");
    finishRuntime({});
    await rejected;
    expect(vi.mocked(api.sendCommand).mock.calls.map(([, method]) => method)).not.toContain(
      "Log.enable",
    );
    cdp.dispose();
  });

  it("bounds a stuck replay and gates later reads until Chrome settles it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api } = fakeApi();
    let finishReplay!: (value: object) => void;
    let firstReplay = true;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Runtime.evaluate" && firstReplay) {
        firstReplay = false;
        return new Promise<object>((resolve) => {
          finishReplay = resolve;
        });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const first = expect(cdp.ensureConsoleCapture(12)).rejects.toMatchObject({
      name: "CdpReadTimeoutError",
      method: "Runtime.evaluate",
      phase: "deadline",
    });
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await first;
    await expect(cdp.ensureConsoleCapture(12)).rejects.toBeInstanceOf(CdpReadTimeoutError);
    finishReplay({});
    await vi.advanceTimersByTimeAsync(0);
    await expect(cdp.ensureConsoleCapture(12)).resolves.toBeUndefined();
    cdp.dispose();
  });

  it.each([
    "Runtime.enable",
    "Log.enable",
    "Runtime.evaluate",
  ])("cancels a pending %s without sending retries until Chrome settles it", async (pendingMethod) => {
    const { api } = fakeApi();
    let finishReplay!: (value: object) => void;
    let replayStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      replayStarted = resolve;
    });
    let firstReplay = true;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === pendingMethod && firstReplay) {
        firstReplay = false;
        replayStarted();
        return new Promise<object>((resolve) => {
          finishReplay = resolve;
        });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    const abort = new AbortController();
    const first = cdp.ensureConsoleCapture(12, abort.signal);
    await started;
    const rejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    abort.abort();
    await rejected;
    await expect(cdp.ensureConsoleCapture(12)).rejects.toMatchObject({
      name: "CdpReadTimeoutError",
      phase: "blocked",
    });
    expect(
      vi.mocked(api.sendCommand).mock.calls.filter(([, method]) => method === "Runtime.enable"),
    ).toHaveLength(1);
    finishReplay({});
    await vi.waitFor(() => expect(cdp.ensureConsoleCapture(12)).resolves.toBeUndefined());
    cdp.dispose();
  });

  it("retries and surfaces Network.enable failures for explicit capture", async () => {
    const { api } = fakeApi();
    (api.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (_target, method: string) => {
        if (method === "Network.enable") throw new Error("network restricted");
        return {};
      },
    );
    const cdp = new ChromiumCdp(api);

    await expect(cdp.ensureAttached(13)).resolves.toBeUndefined();
    await expect(cdp.ensureNetworkCapture(13)).rejects.toThrow("network restricted");

    const enableCalls = (api.sendCommand as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, method]) => method === "Network.enable",
    );
    expect(enableCalls).toHaveLength(2);
  });

  it.each([
    "alert",
    "confirm",
    "prompt",
    "beforeunload",
  ])("holds %s until an explicit agent decision", async (type) => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(3);
    vi.mocked(api.sendCommand).mockClear();
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type,
      message: "Decide",
      defaultPrompt: "anonymous",
      hasBrowserHandler: true,
    });
    const dialog = cdp.pendingDialogs(3)[0];
    expect(dialog).toMatchObject({ type, message: "Decide", default_prompt: "anonymous" });
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(cdp.dialogsSince(3, 0)).toEqual([]);
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.handleJavaScriptDialog")
        onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", { result: false });
    });
    expect(await cdp.resolveDialog(dialog.id, false)).toMatchObject({
      type,
      handled: "dismissed",
      has_browser_handler: true,
    });
    expect(cdp.pendingDialogs(3)).toEqual([]);
    expect(cdp.dialogsSince(3, 0)).toHaveLength(1);
    await expect(cdp.resolveDialog(dialog.id, true)).rejects.toThrow("no longer pending");
  });

  it.each(["Agent input", ""])("supplies the agent's exact prompt text: %j", async (text) => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(3);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Name",
      defaultPrompt: "anonymous",
    });
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method, params) => {
      if (method === "Page.handleJavaScriptDialog")
        onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", {
          result: (params as { accept: boolean }).accept,
        });
    });
    await cdp.resolveDialog(cdp.pendingDialogs(3)[0].id, true, text);
    expect(api.sendCommand).toHaveBeenLastCalledWith({ tabId: 3 }, "Page.handleJavaScriptDialog", {
      accept: true,
      promptText: text,
    });
  });

  it("rechecks decision authority after asynchronous eligibility and keeps a refused dialog pending", async () => {
    const { api, onEvent } = fakeApi();
    let allowed = true;
    const canControlDialog = vi.fn(async () => true);
    const cdp = new ChromiumCdp(api, { canControlDialog });
    await cdp.ensureAttached(3);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Decide",
    });
    await vi.waitFor(() => expect(cdp.pendingDialogs(3)).toHaveLength(1));
    const id = cdp.pendingDialogs(3)[0].id;
    canControlDialog.mockImplementationOnce(async () => {
      allowed = false;
      return true;
    });
    vi.mocked(api.sendCommand).mockClear();
    await expect(
      cdp.resolveDialog(id, true, undefined, {
        onDispatch: () => {
          if (!allowed) throw new Error("Control revoked");
        },
      }),
    ).rejects.toThrow("Control revoked");
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(cdp.pendingDialogs(3)[0].id).toBe(id);
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.handleJavaScriptDialog")
        onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", { result: false });
    });
    expect(await cdp.resolveDialog(id, false)).toMatchObject({ handled: "dismissed" });
    cdp.dispose();
  });

  it("clears pending dialog identities on detach and never attaches for a stale decision", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(11);
    onEvent.fire({ tabId: 11 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Old",
    });
    const id = cdp.pendingDialogs(11)[0].id;
    await cdp.detach(11);
    vi.mocked(api.sendCommand).mockClear();
    await expect(cdp.resolveDialog(id, true)).rejects.toThrow("no longer pending");
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(cdp.pendingDialogs(11)).toEqual([]);
    expect(cdp.dialogCursor(11)).toBe(0);
  });

  it("rejects simultaneous decisions after an asynchronous scope check", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api, { canControlDialog: async () => true });
    await cdp.ensureAttached(3);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Decide",
    });
    await Promise.resolve();
    vi.mocked(api.sendCommand).mockClear();
    const id = cdp.pendingDialogs(3)[0].id;
    const first = cdp.resolveDialog(id, true);
    const second = cdp.resolveDialog(id, false);
    await expect(second).rejects.toThrow("already in progress");
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", { result: false });
    expect(await first).toMatchObject({ handled: "dismissed" });
    expect(api.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps the browser's prompt default when the agent omits text, including a bounded status preview", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(3);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Name",
      defaultPrompt: "x".repeat(10000),
    });
    expect(cdp.pendingDialogs(3)[0].default_prompt?.length).toBeLessThan(10000);
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.handleJavaScriptDialog")
        onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", { result: true });
    });
    await cdp.resolveDialog(cdp.pendingDialogs(3)[0].id, true);
    expect(api.sendCommand).toHaveBeenLastCalledWith({ tabId: 3 }, "Page.handleJavaScriptDialog", {
      accept: true,
      promptText: "x".repeat(10000),
    });
  });

  it("rejects an unanswered modal at its decision deadline and reports timeout before closure", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(3);
    const changed = vi.fn();
    cdp.onDialogChanged(changed);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Name",
      defaultPrompt: "anonymous",
    });
    vi.mocked(api.sendCommand).mockClear();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.handleJavaScriptDialog")
        onEvent.fire({ tabId: 3 }, "Page.javascriptDialogClosed", { result: false });
    });
    await vi.advanceTimersByTimeAsync(59999);
    expect(api.sendCommand).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenNthCalledWith(
      2,
      3,
      expect.objectContaining({ type: "prompt" }),
      "decision_timeout",
    );
    expect(api.sendCommand).toHaveBeenCalledWith({ tabId: 3 }, "Page.handleJavaScriptDialog", {
      accept: false,
    });
    expect(cdp.pendingDialogs()).toEqual([]);
    cdp.dispose();
  });

  it.each([
    "detachAll",
    "dispose",
  ] as const)("%s clears pending timers and invalidates native decisions", async (cleanup) => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(3);
    onEvent.fire({ tabId: 3 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Decide",
    });
    const id = cdp.pendingDialogs(3)[0].id;
    await cdp[cleanup]();
    vi.mocked(api.sendCommand).mockClear();
    await vi.advanceTimersByTimeAsync(60000);
    await expect(cdp.resolveDialog(id, true)).rejects.toThrow("no longer pending");
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(cdp.pendingDialogs()).toEqual([]);
    cdp.dispose();
  });

  it("records Runtime console calls with bounded text and optional stack frames", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(21);
    onEvent.fire({ tabId: 21 }, "Runtime.consoleAPICalled", {
      type: "warn",
      args: [{ value: "abcdefghi" }, { description: "Object { ok: true }" }],
      timestamp: 1234.5,
      stackTrace: {
        callFrames: [
          {
            functionName: "render",
            url: "https://example.test/app.js",
            lineNumber: 4,
            columnNumber: 8,
          },
        ],
      },
    });

    const withoutStack = cdp.consoleEntriesSince(21, 0, 50, 5, false);
    expect(withoutStack).toMatchObject({
      next_since: 1,
      truncated: true,
      entries: [
        {
          sequence: 1,
          kind: "console",
          level: "warn",
          text: "abcde",
          url: "https://example.test/app.js",
          line: 5,
          column: 9,
          truncated: true,
        },
      ],
    });
    expect(withoutStack.entries[0].stack_trace).toBeUndefined();

    const withStack = cdp.consoleEntriesSince(21, 0, 50, 1000, true);
    expect(withStack.entries[0].stack_trace).toEqual([
      {
        function_name: "render",
        url: "https://example.test/app.js",
        line: 5,
        column: 9,
      },
    ]);
  });

  it("records exceptions and engine log entries", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(22);
    onEvent.fire({ tabId: 22 }, "Runtime.exceptionThrown", {
      timestamp: 2000,
      exceptionDetails: {
        text: "Uncaught",
        url: "https://example.test/app.js",
        lineNumber: 40,
        columnNumber: 6,
        exception: { description: "TypeError: boom\n    at render (app.js:41:7)" },
      },
    });
    onEvent.fire({ tabId: 22 }, "Log.entryAdded", {
      entry: {
        level: "error",
        text: "Failed to load resource: 404",
        url: "https://example.test/missing.png",
        lineNumber: 0,
        timestamp: 2100,
      },
    });

    const result = cdp.consoleEntriesSince(22, 0, 50, 1000, false);
    expect(result.next_since).toBe(2);
    expect(result.entries).toMatchObject([
      {
        sequence: 1,
        kind: "exception",
        level: "error",
        text: "TypeError: boom",
        url: "https://example.test/app.js",
        line: 41,
        column: 7,
      },
      {
        sequence: 2,
        kind: "log",
        level: "error",
        text: "Failed to load resource: 404",
        url: "https://example.test/missing.png",
      },
    ]);
  });

  it.each([
    [{ type: "string", value: "connection token expired" }, "connection token expired"],
    [{ type: "string", value: "first line\nsecond line" }, "first line"],
    [{ type: "number", value: 0, description: "0" }, "0"],
    [{ type: "boolean", value: false }, "false"],
    [{ type: "object", subtype: "null", value: null }, "null"],
    [{ type: "undefined" }, "[undefined]"],
  ])("records the thrown primitive %j in console entries", async (exception, text) => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(22);
      onEvent.fire({ tabId: 22 }, "Runtime.exceptionThrown", {
        exceptionDetails: { text: "Uncaught", exception },
      });
      expect(cdp.consoleEntriesSince(22, 0, 50, 1000, false).entries).toMatchObject([
        { kind: "exception", level: "error", text },
      ]);
    } finally {
      cdp.dispose();
    }
  });

  it("filters console entries by cursor and caps result size", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(23);
    for (let i = 1; i <= 3; i += 1) {
      onEvent.fire({ tabId: 23 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ value: `message ${i}` }],
      });
    }

    const result = cdp.consoleEntriesSince(23, 1, 1, 1000, false);
    expect(result).toMatchObject({
      next_since: 2,
      truncated: true,
      entries: [{ sequence: 2, text: "message 2" }],
    });
    expect(cdp.consoleEntriesSince(23, undefined, 1, 1000, false)).toMatchObject({
      next_since: 3,
      truncated: true,
      entries: [{ sequence: 3, text: "message 3" }],
    });
  });

  it("reports dropped buffered entries only when they affect the cursor", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(25);
    for (let i = 1; i <= 201; i += 1) {
      onEvent.fire({ tabId: 25 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ value: `message ${i}` }],
      });
    }

    expect(cdp.consoleEntriesSince(25, 0, 200, 1000, false).truncated).toBe(true);
    expect(cdp.consoleEntriesSince(25, 200, 200, 1000, false)).toMatchObject({
      next_since: 201,
      truncated: false,
      entries: [{ sequence: 201, text: "message 201" }],
    });
  });

  it("clears console state on detach", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(24);
    onEvent.fire({ tabId: 24 }, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ value: "x" }],
    });
    expect(cdp.consoleEntriesSince(24, 0, 50, 1000, false).entries).toHaveLength(1);
    await cdp.detach(24);
    expect(cdp.consoleEntriesSince(24, 0, 50, 1000, false).entries).toHaveLength(0);
  });

  it("isolates network request metadata by tab and consumes it", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(31);
    await cdp.ensureAttached(32);

    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "shared-id",
      request: { url: "https://one.test/api", method: "GET" },
      type: "Fetch",
    });
    onEvent.fire({ tabId: 32 }, "Network.requestWillBeSent", {
      requestId: "shared-id",
      request: { url: "https://two.test/script.js", method: "POST" },
      type: "Script",
    });
    onEvent.fire({ tabId: 31 }, "Network.responseReceived", {
      requestId: "shared-id",
      response: { status: 200 },
      type: "Fetch",
    });
    onEvent.fire({ tabId: 32 }, "Network.loadingFailed", {
      requestId: "shared-id",
      errorText: "net::ERR_FAILED",
      type: "Script",
    });
    onEvent.fire({ tabId: 31 }, "Network.loadingFailed", {
      requestId: "shared-id",
      errorText: "net::ERR_ABORTED",
    });

    expect(cdp.networkEntriesSince(31, 0, 50, 1000).entries).toMatchObject([
      {
        kind: "response",
        method: "GET",
        url: "https://one.test/api",
        status: 200,
      },
      {
        kind: "failure",
        method: "GET",
        url: "https://one.test/api",
        resource_type: "Fetch",
        error_text: "net::ERR_ABORTED",
      },
    ]);
    expect(cdp.networkEntriesSince(32, 0, 50, 1000).entries).toMatchObject([
      {
        kind: "failure",
        method: "POST",
        url: "https://two.test/script.js",
        error_text: "net::ERR_FAILED",
      },
    ]);
  });

  it("retains redirect responses with each hop's original request method", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureNetworkCapture(31);
    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "redirect-chain",
      request: { url: "https://one.test/submit", method: "POST" },
      type: "Document",
    });
    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "redirect-chain",
      request: { url: "https://one.test/result", method: "GET" },
      redirectResponse: {
        url: "https://one.test/submit",
        status: 303,
        statusText: "See Other",
        mimeType: "text/html",
      },
      type: "Document",
      timestamp: 10,
    });
    const first = cdp.networkEntriesSince(31, 0, 50, 1000);
    expect(first.entries).toMatchObject([
      {
        sequence: 1,
        kind: "response",
        method: "POST",
        url: "https://one.test/submit",
        status: 303,
        timestamp: 10,
      },
    ]);
    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "redirect-chain",
      request: { url: "https://two.test/final", method: "GET" },
      redirectResponse: { url: "https://one.test/result", status: 302 },
      type: "Document",
      timestamp: 11,
    });
    onEvent.fire({ tabId: 31 }, "Network.responseReceived", {
      requestId: "redirect-chain",
      response: { url: "https://two.test/final", status: 200 },
      type: "Document",
      timestamp: 12,
    });
    expect(cdp.networkEntriesSince(31, first.next_since, 50, 1000).entries).toMatchObject([
      { sequence: 2, kind: "response", method: "GET", url: "https://one.test/result", status: 302 },
      { sequence: 3, kind: "response", method: "GET", url: "https://two.test/final", status: 200 },
    ]);
    onEvent.fire({ tabId: 31 }, "Network.loadingFailed", {
      requestId: "redirect-chain",
      errorText: "net::ERR_ABORTED",
    });
    expect(cdp.networkEntriesSince(31, 3, 50, 1000).entries).toMatchObject([
      {
        kind: "failure",
        method: "GET",
        url: "https://two.test/final",
        error_text: "net::ERR_ABORTED",
      },
    ]);
  });

  it("does not assign the next request's method to a redirect captured mid-chain", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureNetworkCapture(31);
    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "mid-chain",
      request: { url: "https://one.test/final", method: "GET" },
      redirectResponse: { url: "https://one.test/submit", status: 303 },
      type: "Document",
    });
    const entries = cdp.networkEntriesSince(31, 0, 50, 1000).entries;
    expect(entries).toMatchObject([{ url: "https://one.test/submit", status: 303 }]);
    expect(entries[0].method).toBeUndefined();
  });

  it("clears request metadata when loading finishes", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(31);
    onEvent.fire({ tabId: 31 }, "Network.requestWillBeSent", {
      requestId: "finished",
      request: { url: "https://one.test/api", method: "GET" },
    });
    onEvent.fire({ tabId: 31 }, "Network.responseReceived", {
      requestId: "finished",
      response: { status: 200 },
    });
    onEvent.fire({ tabId: 31 }, "Network.loadingFinished", { requestId: "finished" });
    onEvent.fire({ tabId: 31 }, "Network.loadingFailed", {
      requestId: "finished",
      errorText: "net::ERR_FAILED",
    });
    expect(cdp.networkEntriesSince(31, 0, 50, 1000).entries[1].url).toBeUndefined();
  });

  it("bounds request metadata and clears it on detach", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(33);
    const longUrl = `https://example.test/${"x".repeat(5000)}`;

    onEvent.fire({ tabId: 33 }, "Network.requestWillBeSent", {
      requestId: "long",
      request: { url: longUrl, method: "GET" },
    });
    onEvent.fire({ tabId: 33 }, "Network.loadingFailed", {
      requestId: "long",
      errorText: "net::ERR_FAILED",
    });
    const bounded = cdp.networkEntriesSince(33, 0, 50, 10_000).entries[0];
    expect(bounded.url).toHaveLength(4096);
    expect(bounded.truncated).toBe(true);

    onEvent.fire({ tabId: 33 }, "Network.requestWillBeSent", {
      requestId: "long-method",
      request: { url: "https://example.test/ok", method: "M".repeat(5000) },
    });
    onEvent.fire({ tabId: 33 }, "Network.responseReceived", {
      requestId: "long-method",
      response: { url: "https://example.test/ok", status: 200 },
    });
    const boundedResponse = cdp.networkEntriesSince(33, 1, 50, 10_000).entries[0];
    expect(boundedResponse.method).toHaveLength(4096);
    expect(boundedResponse.truncated).toBe(true);

    onEvent.fire({ tabId: 33 }, "Network.requestWillBeSent", {
      requestId: "stale",
      request: { url: "https://example.test/stale", method: "GET" },
    });
    await cdp.detach(33);
    await cdp.ensureAttached(33);
    onEvent.fire({ tabId: 33 }, "Network.loadingFailed", {
      requestId: "stale",
      errorText: "net::ERR_ABORTED",
    });
    expect(cdp.networkEntriesSince(33, 0, 50, 1000).entries[0].url).toBeUndefined();
  });

  it("releases only the returning session's claim on a tab", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    await cdp.ensureAttached(2);
    cdp.trackSessionTab("aa11", 1);
    cdp.trackSessionTab("bb22", 1);
    cdp.trackSessionTab("aa11", 2);

    await cdp.releaseSessionTab("unknown", 1);
    await cdp.releaseSessionTab("aa11", 1);
    expect(api.detach).not.toHaveBeenCalled();

    await cdp.releaseSessionTab("bb22", 1);
    await cdp.releaseSessionTab("bb22", 1);
    expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 1 });
    expect(cdp.isAttached(2)).toBe(true);

    await cdp.detachSession("aa11");
    expect(api.detach).toHaveBeenCalledTimes(2);
    expect(api.detach).toHaveBeenLastCalledWith({ tabId: 2 });
  });

  it.each([
    false,
    true,
  ])("releases a tab with an attachment in flight (new owner: %s)", async (newOwner) => {
    const { api } = fakeApi();
    let finishAttach!: () => void;
    vi.mocked(api.attach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishAttach = resolve;
        }),
    );
    const cdp = new ChromiumCdp(api);
    cdp.trackSessionTab("aa11", 1);
    const attaching = cdp.ensureAttached(1);
    const releasing = cdp.releaseSessionTab("aa11", 1);
    if (newOwner) cdp.trackSessionTab("bb22", 1);
    finishAttach();
    await Promise.all([attaching, releasing]);

    expect(cdp.isAttached(1)).toBe(newOwner);
    expect(api.detach).toHaveBeenCalledTimes(newOwner ? 0 : 1);
  });

  it("does not decide dialogs after control is returned", async () => {
    const { api, onEvent } = fakeApi();
    let controlled = true;
    const cdp = new ChromiumCdp(api, { canControlDialog: () => controlled });
    await cdp.ensureAttached(1);
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Decision",
    });
    await vi.waitFor(() => expect(cdp.pendingDialogs()).toHaveLength(1));
    const id = cdp.pendingDialogs()[0].id;
    controlled = false;
    vi.mocked(api.sendCommand).mockClear();
    await expect(cdp.resolveDialog(id, true)).rejects.toThrow("no longer agent controlled");
    expect(api.sendCommand).not.toHaveBeenCalled();
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", { result: false });
    expect(cdp.dialogsSince(1, 0)[0].handled).toBe("dismissed");
  });

  it("ignores dialog events after detach, including a pending eligibility check", async () => {
    const { api, onEvent } = fakeApi();
    let resolveEligibility!: (value: boolean) => void;
    const canControlDialog = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveEligibility = resolve;
        }),
    );
    const cdp = new ChromiumCdp(api, { canControlDialog });
    await cdp.ensureAttached(1);
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "alert" });
    await cdp.detach(1);
    resolveEligibility(true);
    await Promise.resolve();
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "alert" });

    expect(canControlDialog).toHaveBeenCalledOnce();
    expect(api.sendCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      "Page.handleJavaScriptDialog",
      expect.anything(),
    );
    expect(cdp.dialogsSince(1, 0)).toEqual([]);
  });

  it("does not accept dialogs when the tab's current scope cannot be determined", async () => {
    const { api, onEvent } = fakeApi();
    const canControlDialog = vi.fn(async () => {
      throw new Error("tab is gone");
    });
    const cdp = new ChromiumCdp(api, { canControlDialog });
    await cdp.ensureAttached(1);
    vi.mocked(api.sendCommand).mockClear();

    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm" });
    await Promise.resolve();

    expect(canControlDialog).toHaveBeenCalledWith(1);
    expect(api.sendCommand).not.toHaveBeenCalled();
    expect(cdp.dialogsSince(1, 0)).toEqual([]);
  });

  it("ignores a delayed closed event from a detached tab", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "alert" });
    await cdp.detach(1);
    onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", { result: true });
    expect(cdp.pendingDialogs()).toEqual([]);
    expect(cdp.dialogsSince(1, 0)).toEqual([]);
  });

  it("detachSession only detaches tabs no other session owns", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    await cdp.ensureAttached(2);
    cdp.trackSessionTab("aa11", 1);
    cdp.trackSessionTab("bb22", 1);
    cdp.trackSessionTab("aa11", 2);

    await cdp.detachSession("aa11");
    expect(api.detach).toHaveBeenCalledTimes(1);
    expect(api.detach).toHaveBeenCalledWith({ tabId: 2 });
    expect(cdp.isAttached(1)).toBe(true);
    expect(cdp.isAttached(2)).toBe(false);

    await cdp.detachSession("bb22");
    expect(api.detach).toHaveBeenCalledTimes(2);
    expect(api.detach).toHaveBeenLastCalledWith({ tabId: 1 });
    expect(cdp.isAttached(1)).toBe(false);
  });
});

describe("document-bound references", () => {
  it.each([
    "send",
    "sendToFrame",
    "sendToFrameGuarded",
  ] as const)("learns the loaded root from %s without frame discovery, including after reattach", async (method) => {
    const { api, onEvent } = fakeApi();
    let root = "loaded-root";
    vi.mocked(api.sendCommand).mockImplementation(async (target, command) =>
      command === "Page.getFrameTree"
        ? { frameTree: { frame: { id: target.sessionId ? "child" : root } } }
        : {},
    );
    const refs = new RefStore();
    const changed = vi.fn((tabId: number) => refs.invalidateTab(tabId));
    const cdp = new ChromiumCdp(api, { onDocumentChanged: changed });
    const read = () => {
      if (method === "send") return cdp.send(4, "Page.getFrameTree");
      if (method === "sendToFrame")
        return cdp.sendToFrame(toRootFrameHandle(4), "Page.getFrameTree");
      return cdp.sendToFrame(
        toRootFrameHandle(4),
        "Page.getFrameTree",
        {},
        {
          attachmentId: cdp.getAttachmentId(4),
        },
      );
    };
    try {
      for (const id of ["loaded-root", "reattached-root"]) {
        root = id;
        await cdp.ensureAttached(4);
        changed.mockClear();
        refs.set("e1", 42, { tabId: 4, frameId: root });
        onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "child" });
        expect(changed).not.toHaveBeenCalled();
        await read();
        onEvent.fire({ tabId: 4, sessionId: "child-session" }, "Page.navigatedWithinDocument", {
          frameId: root,
        });
        expect(refs.resolve("e1", { tabId: 4 })).toBe(42);
        for (const url of ["https://site.test/other", "https://site.test/"])
          onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: root, url });
        expect(changed).toHaveBeenCalledTimes(2);
        expect(refs.resolve("e1", { tabId: 4 })).toBeNull();
        await cdp.detach(4);
      }
    } finally {
      cdp.dispose();
    }
  });

  it("does not seed a new attachment with a delayed old root tree", async () => {
    const { api, onEvent } = fakeApi();
    let finish!: (value: object) => void;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) =>
      method === "Page.getFrameTree"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : {},
    );
    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, { onDocumentChanged: changed });
    try {
      await cdp.ensureAttached(4);
      const tree = cdp.sendToFrame(
        toRootFrameHandle(4),
        "Page.getFrameTree",
        {},
        {
          attachmentId: cdp.getAttachmentId(4),
        },
      );
      await cdp.detach(4);
      await cdp.ensureAttached(4);
      changed.mockClear();
      finish({ frameTree: { frame: { id: "retired-root" } } });
      await tree;
      onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "retired-root" });
      expect(changed).not.toHaveBeenCalled();
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("does not overwrite a newer root navigation with a delayed tree", async () => {
    const { api, onEvent } = fakeApi();
    let finish!: (value: object) => void;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) =>
      method === "Page.getFrameTree"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : {},
    );
    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, { onDocumentChanged: changed });
    try {
      await cdp.ensureAttached(4);
      const tree = cdp.sendToFrame(
        toRootFrameHandle(4),
        "Page.getFrameTree",
        {},
        {
          attachmentId: cdp.getAttachmentId(4),
        },
      );
      onEvent.fire({ tabId: 4 }, "Page.frameNavigated", { frame: { id: "new-root" } });
      finish({ frameTree: { frame: { id: "retired-root" } } });
      await tree;
      changed.mockClear();
      onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "retired-root" });
      expect(changed).not.toHaveBeenCalled();
      onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "new-root" });
      expect(changed).toHaveBeenCalledExactlyOnceWith(4);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("invalidates root documents, SPA routes and attachments, not child routes", async () => {
    const { api, onEvent, onDetach } = fakeApi();
    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, { onDocumentChanged: changed });
    await cdp.ensureAttached(4);
    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "root" });
    expect(changed).not.toHaveBeenCalled();
    for (const method of ["Page.frameNavigated", "Page.documentOpened"]) {
      onEvent.fire({ tabId: 4 }, method, { frame: { id: "root" } });
      expect(changed).toHaveBeenLastCalledWith(4);
    }
    expect(changed).toHaveBeenCalledTimes(2);
    // In Chromium, same-process child iframe navigations/srcdoc mounts emit
    // parameterless `DOM.documentUpdated` on the main target; that must not
    // masquerade as a root document replacement.
    onEvent.fire({ tabId: 4 }, "DOM.documentUpdated", {});
    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", { frameId: "child" });
    onEvent.fire({ tabId: 4, sessionId: "child-session" }, "Page.navigatedWithinDocument", {
      frameId: "root",
    });
    expect(changed).toHaveBeenCalledTimes(2);
    // Every route event revokes, including away and back before the next observation.
    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", {
      frameId: "root",
      url: "https://site.test/other",
    });
    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", {
      frameId: "root",
      url: "https://site.test/",
    });
    expect(changed).toHaveBeenCalledTimes(4);
    await cdp.detach(4);
    expect(changed).toHaveBeenCalledTimes(5);
    await cdp.ensureAttached(4);
    onDetach.fire({ tabId: 4 }, "target_closed");
    expect(changed).toHaveBeenCalledTimes(6);
    cdp.dispose();
  });

  it("routes root Page.navigatedWithinDocument to onRouteChanged when provided without firing onDocumentChanged", async () => {
    const { api, onEvent } = fakeApi();
    const docChanged = vi.fn();
    const routeChanged = vi.fn();
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: docChanged,
      onRouteChanged: routeChanged,
    });
    await cdp.ensureAttached(4);
    onEvent.fire({ tabId: 4 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-1", url: "https://site.test/" },
    });
    expect(docChanged).toHaveBeenCalledExactlyOnceWith(4);
    expect(routeChanged).not.toHaveBeenCalled();
    docChanged.mockClear();

    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", {
      frameId: "child",
      url: "https://site.test/child#2",
    });
    expect(routeChanged).not.toHaveBeenCalled();

    onEvent.fire({ tabId: 4 }, "Page.navigatedWithinDocument", {
      frameId: "root",
      url: "https://site.test/?q=shoes#top",
    });
    expect(routeChanged).toHaveBeenCalledExactlyOnceWith(4, "https://site.test/?q=shoes#top");
    expect(docChanged).not.toHaveBeenCalled();
    cdp.dispose();
  });

  it("preserves main-page refs and an in-flight observation across child frame changes", async () => {
    const { api, onEvent } = fakeApi();
    const refs = new RefStore();
    const cdp = new ChromiumCdp(api, { onDocumentChanged: (tabId) => refs.invalidateTab(tabId) });
    await cdp.ensureAttached(4);
    refs.set("e1", 42, { tabId: 4, frameId: "root" });
    const revision = refs.documentRevision(4);
    const generation = refs.revision;
    onEvent.fire({ tabId: 4 }, "Page.frameNavigated", {
      frame: { id: "child", parentId: "root" },
    });
    onEvent.fire({ tabId: 4 }, "Page.documentOpened", {
      frame: { id: "child", parentId: "root" },
    });
    for (const method of ["Page.frameNavigated", "Page.documentOpened", "DOM.documentUpdated"])
      onEvent.fire({ tabId: 4, sessionId: "child-session" }, method, {
        frame: { id: "child" },
      });
    onEvent.fire({ tabId: 4 }, "Page.frameDetached", { frameId: "child", reason: "remove" });
    onEvent.fire({ tabId: 4 }, "Target.detachedFromTarget", { sessionId: "child-session" });
    expect(refs.resolve("e1", { tabId: 4 })).toBe(42);
    expect(refs.documentRevision(4)).toBe(revision);
    expect(refs.revision).toBe(generation);

    onEvent.fire({ tabId: 4 }, "Page.frameNavigated", { frame: { id: "root" } });
    expect(refs.resolve("e1", { tabId: 4 })).toBeNull();
    expect(refs.documentRevision(4)).not.toBe(revision);
    cdp.dispose();
  });
});
describe("controlled background execution", () => {
  it("does not emulate passive reads and releases control while retaining passive attachments", async () => {
    const { api, onDetach } = fakeApi();
    const cdp = new ChromiumCdp(api);
    cdp.trackSessionTab("reader", 4);
    await cdp.send(4, "Runtime.evaluate", {});
    expect(api.sendCommand).not.toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      expect.anything(),
    );
    expect(cdp.ownsBackgroundExecution("agent", 4)).toBe(false);
    await cdp.acquireBackgroundExecution("agent", 4);
    expect(cdp.ownsBackgroundExecution("agent", 4)).toBe(true);
    onDetach.fire({ tabId: 4 }, "canceled_by_user");
    expect(cdp.ownsBackgroundExecution("agent", 4)).toBe(true);
    await cdp.ensureAttached(4);
    await cdp.acquireBackgroundExecution("agent", 4);
    await cdp.releaseSessionTab("agent", 4);
    expect(cdp.ownsBackgroundExecution("agent", 4)).toBe(false);
    expect(api.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    );
    expect(api.detach).not.toHaveBeenCalled();
    await cdp.detachSession("reader");
    expect(api.detach).toHaveBeenCalledOnce();
    await cdp.acquireBackgroundExecution("closed", 5);
    expect(cdp.ownsBackgroundExecution("closed", 5)).toBe(true);
    onDetach.fire({ tabId: 5 }, "target_closed");
    expect(cdp.ownsBackgroundExecution("closed", 5)).toBe(false);
    cdp.dispose();
  });

  it("restores desired execution on reattach before sending page commands", async () => {
    const { api, onDetach } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.acquireBackgroundExecution("agent", 4);
    onDetach.fire({ tabId: 4 }, "canceled_by_user");
    vi.mocked(api.sendCommand).mockClear();
    await cdp.send(4, "Runtime.evaluate", {});
    const calls = vi.mocked(api.sendCommand).mock.calls.map((call) => call[1]);
    expect(calls.indexOf("Emulation.setFocusEmulationEnabled")).toBeLessThan(
      calls.indexOf("Runtime.evaluate"),
    );
    await cdp.detachSession("agent");
    expect(api.detach).toHaveBeenCalled();
    cdp.dispose();
  });

  it("does not disable another controller and never applies to a different tab", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.acquireBackgroundExecution("one", 4);
    await cdp.acquireBackgroundExecution("two", 4);
    await cdp.send(5, "Runtime.evaluate", {});
    await cdp.releaseSessionTab("one", 4);
    expect(api.sendCommand).not.toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    );
    expect(api.sendCommand).not.toHaveBeenCalledWith(
      { tabId: 5 },
      "Emulation.setFocusEmulationEnabled",
      expect.anything(),
    );
    await cdp.releaseSessionTab("two", 4);
    expect(api.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    );
    cdp.dispose();
  });

  it("undoes an in-flight enable when stop wins the race", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    let finish!: () => void;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method, params) => {
      if (
        method === "Emulation.setFocusEmulationEnabled" &&
        (params as { enabled: boolean }).enabled
      ) {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return {};
    });
    const acquiring = cdp.acquireBackgroundExecution("agent", 4);
    const rejected = expect(acquiring).rejects.toThrow("released");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const releasing = cdp.detachSession("agent");
    finish();
    await rejected;
    await releasing;
    expect(api.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    );
    expect(cdp.isAttached(4)).toBe(false);
    cdp.dispose();
  });

  it("reports unsupported emulation and leaves no desired policy to restore", async () => {
    const { api, onDetach } = fakeApi();
    const cdp = new ChromiumCdp(api);
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Emulation.setFocusEmulationEnabled") throw new Error("Method not found");
      return {};
    });
    await expect(cdp.acquireBackgroundExecution("agent", 4)).rejects.toThrow("Method not found");
    onDetach.fire({ tabId: 4 }, "canceled_by_user");
    vi.mocked(api.sendCommand).mockClear();
    await cdp.send(4, "Runtime.evaluate", {});
    expect(api.sendCommand).not.toHaveBeenCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      expect.anything(),
    );
    await cdp.detachSession("agent");
    cdp.dispose();
  });

  it("resends an owned override that the applied cache still reports active", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    const toggles = () =>
      vi
        .mocked(api.sendCommand)
        .mock.calls.filter(([, method]) => method === "Emulation.setFocusEmulationEnabled")
        .map(([, , params]) => (params as { enabled: boolean }).enabled);
    await cdp.acquireBackgroundExecution("agent", 4);
    await cdp.send(4, "Runtime.evaluate", {});
    expect(toggles()).toEqual([true]);
    await cdp.restoreBackgroundExecution("agent", 4);
    expect(toggles()).toEqual([true, true]);
    await expect(cdp.restoreBackgroundExecution("other", 4)).rejects.toThrow("not owned");
    expect(toggles()).toEqual([true, true]);
    await cdp.releaseSessionTab("agent", 4);
    expect(toggles()).toEqual([true, true, false]);
    await expect(cdp.restoreBackgroundExecution("agent", 4)).rejects.toThrow("not owned");
    expect(toggles()).toEqual([true, true, false]);
    cdp.dispose();
  });

  it("still disables on release after a failed resend", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.acquireBackgroundExecution("agent", 4);
    // A passive reader keeps the attachment, so only the disable command can restore focus.
    cdp.trackSessionTab("reader", 4);
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method, params) => {
      if (
        method === "Emulation.setFocusEmulationEnabled" &&
        (params as { enabled: boolean }).enabled
      )
        throw new Error("resend failed");
      return {};
    });
    await expect(cdp.restoreBackgroundExecution("agent", 4)).rejects.toThrow("resend failed");
    await cdp.releaseSessionTab("agent", 4);
    expect(api.sendCommand).toHaveBeenLastCalledWith(
      { tabId: 4 },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    );
    expect(api.detach).not.toHaveBeenCalled();
    cdp.dispose();
  });
});

it("detaches on failed policy release even when a passive reader remains", async () => {
  const { api } = fakeApi();
  const cdp = new ChromiumCdp(api);
  await cdp.acquireBackgroundExecution("agent", 4);
  cdp.trackSessionTab("reader", 4);
  vi.mocked(api.sendCommand).mockImplementation(async (_target, method, params) => {
    if (
      method === "Emulation.setFocusEmulationEnabled" &&
      !(params as { enabled: boolean }).enabled
    )
      throw new Error("disable failed");
    return {};
  });
  await expect(cdp.releaseSessionTab("agent", 4)).rejects.toThrow("disable failed");
  expect(api.detach).toHaveBeenCalledWith({ tabId: 4 });
  vi.mocked(api.sendCommand).mockClear();
  await cdp.send(4, "Runtime.evaluate", {});
  expect(api.sendCommand).not.toHaveBeenCalledWith(
    { tabId: 4 },
    "Emulation.setFocusEmulationEnabled",
    expect.anything(),
  );
  cdp.dispose();
});

it("keeps an active backgroundExecution lease intact when ad-hoc focus teardown sends enabled: false", async () => {
  const { api } = fakeApi();
  const cdp = new ChromiumCdp(api);
  await cdp.acquireBackgroundExecution("video", 4);
  vi.mocked(api.sendCommand).mockClear();

  const dispatched = vi.fn();
  await cdp.send(4, "Emulation.setFocusEmulationEnabled", { enabled: false });
  await cdp.sendToFrame(
    { tabId: 4, frameId: "", loaderId: "" },
    "Emulation.setFocusEmulationEnabled",
    { enabled: false },
    { onDispatch: dispatched },
  );
  expect(dispatched).toHaveBeenCalledOnce();
  expect(api.sendCommand).not.toHaveBeenCalledWith(
    { tabId: 4 },
    "Emulation.setFocusEmulationEnabled",
    { enabled: false },
  );

  // Releasing the persistent lease itself still disables focus emulation cleanly.
  await cdp.releaseSessionTab("video", 4);
  expect(api.sendCommand).toHaveBeenCalledWith({ tabId: 4 }, "Emulation.setFocusEmulationEnabled", {
    enabled: false,
  });
  cdp.dispose();
});

describe("bounded debugger cleanup", () => {
  it("bounds a stuck attach and rolls back a late success before retrying", async () => {
    vi.useFakeTimers();
    try {
      const { api } = fakeApi();
      let finishAttach!: () => void;
      vi.mocked(api.attach).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishAttach = resolve;
          }),
      );
      const cdp = new ChromiumCdp(api);

      const first = cdp.ensureAttached(5);
      const firstRejected = expect(first).rejects.toThrow(/debugger\.attach.*10000ms/i);
      await vi.advanceTimersByTimeAsync(DEBUGGER_ATTACH_TIMEOUT_MS);
      await firstRejected;
      expect(cdp.isAttached(5)).toBe(false);

      const retryWhilePending = cdp.ensureAttached(5);
      const retryRejected = expect(retryWhilePending).rejects.toThrow(/still settling/);
      await vi.advanceTimersByTimeAsync(DEBUGGER_ATTACH_FENCE_WAIT_MS);
      await retryRejected;
      expect(api.attach).toHaveBeenCalledTimes(1);

      finishAttach();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.detach).toHaveBeenCalledWith({ tabId: 5 });

      await cdp.ensureAttached(5);
      expect(api.attach).toHaveBeenCalledTimes(2);
      expect(cdp.isAttached(5)).toBe(true);
      await cdp.detachAll();
      cdp.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fences a late attach through rollback, including Chrome's detach event", async () => {
    vi.useFakeTimers();
    try {
      const { api, onDetach } = fakeApi();
      let finishAttach!: () => void;
      let finishDetach!: () => void;
      vi.mocked(api.attach).mockImplementationOnce(
        () =>
          new Promise<void>((r) => {
            finishAttach = r;
          }),
      );
      vi.mocked(api.detach).mockImplementationOnce(async () => {
        onDetach.fire({ tabId: 5 }, "canceled_by_user");
        await new Promise<void>((r) => {
          finishDetach = r;
        });
      });
      const cdp = new ChromiumCdp(api);
      const first = cdp.acquireBackgroundExecution("old", 5);
      const rejected = expect(first).rejects.toThrow("released");
      const releasing = cdp.releaseSessionTab("old", 5);
      await vi.advanceTimersByTimeAsync(1000);
      await releasing;
      finishAttach();
      await vi.advanceTimersByTimeAsync(0);
      const next = cdp.acquireBackgroundExecution("new", 5);
      const retry = expect(next).rejects.toThrow("released");
      expect(api.attach).toHaveBeenCalledTimes(1);
      finishDetach();
      await rejected;
      await retry;
      await cdp.acquireBackgroundExecution("new", 5);
      expect(cdp.isAttached(5)).toBe(true);
      expect(api.attach).toHaveBeenCalledTimes(2);
      expect(api.detach).toHaveBeenCalledTimes(1);
      cdp.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a fresh attachment after a stuck old focus command, preserving its claim", async () => {
    vi.useFakeTimers();
    try {
      const { api } = fakeApi();
      let finish!: () => void;
      let firstToggle = true;
      vi.mocked(api.sendCommand).mockImplementation(async (_, method) => {
        if (method === "Emulation.setFocusEmulationEnabled" && firstToggle) {
          firstToggle = false;
          await new Promise<void>((r) => {
            finish = r;
          });
        }
        return {};
      });
      const cdp = new ChromiumCdp(api);
      const old = cdp.acquireBackgroundExecution("same", 5);
      const rejected = expect(old).rejects.toThrow("attachment changed");
      await vi.advanceTimersByTimeAsync(0);
      const release = cdp.releaseSessionTab("same", 5);
      const failed = expect(release).rejects.toThrow("cleanup timed out");
      await vi.advanceTimersByTimeAsync(1000);
      await failed;
      const next = cdp.acquireBackgroundExecution("same", 5);
      await vi.advanceTimersByTimeAsync(0);
      const attachment = cdp.getAttachmentId(5);
      finish();
      await rejected;
      await next;
      expect(cdp.getAttachmentId(5)).toBe(attachment);
      expect(api.sendCommand).not.toHaveBeenCalledWith(
        { tabId: 5 },
        "Emulation.setFocusEmulationEnabled",
        { enabled: false },
      );
      await cdp.releaseSessionTab("same", 5);
      expect(cdp.isAttached(5)).toBe(false);
      cdp.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("preserves a navigation wait budget when its frame-tree read takes more than ten seconds", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const sm = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [] }),
      remove: async () => {},
      ensureActiveTab: async () => 4,
    },
  });
  await sm.start("aa11");
  const { api } = fakeApi();
  vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
    if (method === "Page.getFrameTree") {
      await new Promise((r) => setTimeout(r, 12_000));
      return { frameTree: { frame: { id: "main" } } };
    }
    if (method === "Runtime.evaluate") return { result: { value: "complete" } };
    return {};
  });
  const cdp = new ChromiumCdp(api);
  const tab = { id: 4, windowId: 100, active: true } as chrome.tabs.Tab;
  const tabsApi = { get: async () => tab, query: async () => [tab] };
  const pending = handleWaitForNavigation(
    sm,
    { session_id: "aa11", wait_until: "load", timeout_ms: 30_000 },
    // The settled-page start grace is covered by the wait_for_navigation tests.
    { cdp, tabsApi, navigationStartGraceMs: 0 },
  );
  await vi.advanceTimersByTimeAsync(12_001);
  const result = await pending;
  cdp.dispose();
  expect(result).toMatchObject({ reached: "load" });
});

describe("session and tab lifecycle reconciliation", () => {
  it("forgetClosedTab detaches and clears ownership for a closed tab", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.acquireBackgroundExecution("aa11", 4);
    expect(cdp.isAttached(4)).toBe(true);
    expect(cdp.ownsBackgroundExecution("aa11", 4)).toBe(true);

    cdp.forgetClosedTab(4);
    await vi.waitFor(() => expect(api.detach).toHaveBeenCalledWith({ tabId: 4 }));
    expect(cdp.isAttached(4)).toBe(false);
    expect(cdp.ownsBackgroundExecution("aa11", 4)).toBe(false);
    cdp.dispose();
  });

  it("syncSessions releases dead session owners and detaches unowned tabs immediately", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    await cdp.ensureAttached(2);
    await cdp.ensureAttached(3);
    cdp.trackSessionTab("aa11", 1);
    cdp.trackSessionTab("bb22", 2);
    // Tab 3 was attached without a tracked owner and must be cleaned up even
    // while another session ("bb22") remains active.

    await cdp.syncSessions(new Set(["bb22"]));
    expect(cdp.isAttached(1)).toBe(false);
    expect(cdp.isAttached(2)).toBe(true);
    expect(cdp.isAttached(3)).toBe(false);
    expect(api.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect(api.detach).toHaveBeenCalledWith({ tabId: 3 });
    expect(api.detach).not.toHaveBeenCalledWith({ tabId: 2 });

    await cdp.syncSessions(new Set());
    expect(cdp.isAttached(2)).toBe(false);
    expect(api.detach).toHaveBeenCalledWith({ tabId: 2 });
    cdp.dispose();
  });

  it("syncSessions does not detach tabs claimed by a new session while an earlier sync is in flight", async () => {
    const { api } = fakeApi();
    let finishFirstDetach!: () => void;
    vi.mocked(api.detach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirstDetach = resolve;
        }),
    );
    const cdp = new ChromiumCdp(api);
    await cdp.ensureAttached(1);
    cdp.trackSessionTab("aa11", 1);

    const firstSync = cdp.syncSessions(new Set());
    // While tab 1 is still detaching under the empty-set sync, a new session
    // starts and attaches to tab 2.
    cdp.trackSessionTab("bb22", 2);
    await cdp.ensureAttached(2);
    const secondSync = cdp.syncSessions(new Set(["bb22"]));

    finishFirstDetach();
    await Promise.all([firstSync, secondSync]);

    expect(cdp.isAttached(1)).toBe(false);
    expect(cdp.isAttached(2)).toBe(true);
    expect(api.detach).not.toHaveBeenCalledWith({ tabId: 2 });
    cdp.dispose();
  });
});

describe("idle soft-detach and immediate close/return detach", () => {
  it("soft-detaches after 75s idle when all 4 guards pass, preserves tabOwners and buffer cursors, and reattaches transparently", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: changed,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });
    try {
      expect(DEFAULT_IDLE_DETACH_MS).toBe(75_000);
      cdp.trackSessionTab("sess-1", 41);
      await cdp.ensureAttached(41);
      expect(cdp.isAttached(41)).toBe(true);

      // Populate passive console & network history before idle soft-detach.
      onEvent.fire({ tabId: 41 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ value: "first-log" }],
      });
      onEvent.fire({ tabId: 41 }, "Network.requestWillBeSent", {
        requestId: "req-1",
        request: { url: "https://example.test/a", method: "GET" },
      });
      onEvent.fire({ tabId: 41 }, "Network.responseReceived", {
        requestId: "req-1",
        response: { status: 200 },
      });
      expect(cdp.consoleEntriesSince(41, 0, 50, 1000, false).next_since).toBe(1);
      expect(cdp.networkEntriesSince(41, 0, 50, 1000).next_since).toBe(1);

      // Sliding window: activity at 50s resets the 75s countdown.
      await vi.advanceTimersByTimeAsync(50_000);
      expect(api.detach).not.toHaveBeenCalled();
      await cdp.send(41, "DOM.getDocument");
      await vi.advanceTimersByTimeAsync(74_999);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(41)).toBe(true);

      // Reaching 75s after the last command triggers soft-detach.
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 41 });
      expect(cdp.isAttached(41)).toBe(false);
      expect(changed).not.toHaveBeenCalled();

      // Historical console & network buffers + sequence cursors stay intact.
      expect(cdp.consoleEntriesSince(41, 0, 50, 1000, false)).toMatchObject({
        next_since: 1,
        entries: [{ sequence: 1, text: "first-log" }],
      });
      expect(cdp.networkEntriesSince(41, 0, 50, 1000)).toMatchObject({
        next_since: 1,
        entries: [{ sequence: 1, url: "https://example.test/a", status: 200 }],
      });

      // Next command transparently reattaches and keeps cursor monotonicity.
      await cdp.send(41, "DOM.getDocument");
      expect(cdp.isAttached(41)).toBe(true);
      expect(api.attach).toHaveBeenCalledTimes(2);
      onEvent.fire({ tabId: 41 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ value: "second-log" }],
      });
      onEvent.fire({ tabId: 41 }, "Network.requestWillBeSent", {
        requestId: "req-2",
        request: { url: "https://example.test/b", method: "POST" },
      });
      onEvent.fire({ tabId: 41 }, "Network.responseReceived", {
        requestId: "req-2",
        response: { status: 201 },
      });
      expect(cdp.consoleEntriesSince(41, 1, 50, 1000, false)).toMatchObject({
        next_since: 2,
        truncated: false,
        entries: [{ sequence: 2, text: "second-log" }],
      });
      expect(cdp.networkEntriesSince(41, 1, 50, 1000)).toMatchObject({
        next_since: 2,
        truncated: false,
        entries: [{ sequence: 2, url: "https://example.test/b", status: 201 }],
      });

      // Preserved `tabOwners` allows `detachSession` to detach immediately (0ms) on close.
      await cdp.detachSession("sess-1");
      expect(api.detach).toHaveBeenCalledTimes(2);
      expect(cdp.isAttached(41)).toBe(false);
      expect(cdp.consoleEntriesSince(41, 0, 50, 1000, false).entries).toEqual([]);
      expect(cdp.networkEntriesSince(41, 0, 50, 1000).entries).toEqual([]);
    } finally {
      cdp.dispose();
    }
  });

  it("blocks soft-detach when Guard 1 (in-flight command) is active, then detaches after idle", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    let finishEval!: (value: object) => void;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Runtime.evaluate") {
        return new Promise<object>((resolve) => {
          finishEval = resolve;
        });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api, { idleDetachMs: 1_000 });
    try {
      await cdp.ensureAttached(42);
      const pending = cdp.send(42, "Runtime.evaluate", { expression: "slow()" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(42)).toBe(true);

      finishEval({ result: { value: 1 } });
      await pending;
      await vi.advanceTimersByTimeAsync(999);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 42 });
      expect(cdp.isAttached(42)).toBe(false);
    } finally {
      cdp.dispose();
    }
  });

  it("restores idle soft-detach after one-shot console/network reads and after disposing tab-scoped onEvent leases", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api, { idleDetachMs: 1_000 });
    try {
      cdp.trackSessionTab("sess-diag", 43);
      await cdp.ensureConsoleCapture(43);
      await cdp.ensureNetworkCapture(43);
      onEvent.fire({ tabId: 43 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "before-soft-detach" }],
      });

      // One-shot `bsk console` / `bsk network` reads do NOT hold sticky domain guards:
      // tab 43 soft-detaches cleanly once `idleDetachMs` elapses while keeping buffered logs.
      await vi.advanceTimersByTimeAsync(999);
      expect(cdp.isAttached(43)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 43 });
      expect(cdp.isAttached(43)).toBe(false);
      expect(cdp.consoleEntriesSince(43, undefined, 10, 200, false).entries).toHaveLength(1);

      // Reattaching via `ensureConsoleCapture` + subscribing via `onEvent(43, ...)` (like `bsk debug start`)
      // holds an explicit lease that blocks soft-detach while active.
      await cdp.ensureConsoleCapture(43);
      const events: string[] = [];
      const sub = cdp.onEvent(43, (_source, method) => {
        events.push(method);
      });
      onEvent.fire({ tabId: 43 }, "Network.requestWillBeSent", {
        requestId: "r-43",
        request: { url: "https://example.test/ping", method: "GET" },
      });
      onEvent.fire({ tabId: 99 }, "Network.requestWillBeSent", {
        requestId: "r-99",
        request: { url: "https://other.test/ping", method: "GET" },
      });
      expect(events).toEqual(["Network.requestWillBeSent"]);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(cdp.isAttached(43)).toBe(true);
      expect(api.detach).toHaveBeenCalledTimes(1);

      // Disposing the subscription (like `bsk debug stop`) drops leases to 0 and restarts the idle timer.
      sub.dispose();
      sub.dispose();
      await vi.advanceTimersByTimeAsync(999);
      expect(cdp.isAttached(43)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledTimes(2);
      expect(cdp.isAttached(43)).toBe(false);

      await cdp.detachSession("sess-diag");
      expect(cdp.consoleEntriesSince(43, undefined, 10, 200, false).entries).toHaveLength(0);
    } finally {
      cdp.dispose();
    }
  });

  it("blocks soft-detach when Guard 3 (backgroundExecution or Emulation override) is active, until released", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api, { idleDetachMs: 1_000 });
    try {
      await cdp.acquireBackgroundExecution("sess-bg", 44);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(44)).toBe(true);

      await cdp.releaseBackgroundExecution("sess-bg", 44);
      await cdp.setDeviceMetricsOverride(44, {
        width: 390,
        height: 844,
        deviceScaleFactor: 3,
        mobile: true,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(api.detach).not.toHaveBeenCalled();

      await cdp.clearDeviceMetricsOverride(44);
      await vi.advanceTimersByTimeAsync(999);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 44 });
      expect(cdp.isAttached(44)).toBe(false);
    } finally {
      cdp.dispose();
    }
  });

  it("blocks soft-detach when Guard 4 (pending native JS dialog) is active, then detaches after resolution", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.handleJavaScriptDialog") {
        onEvent.fire({ tabId: 45 }, "Page.javascriptDialogClosed", { result: false });
      }
      return {};
    });
    const cdp = new ChromiumCdp(api, { idleDetachMs: 1_000 });
    try {
      await cdp.ensureAttached(45);
      onEvent.fire({ tabId: 45 }, "Page.javascriptDialogOpening", {
        type: "confirm",
        message: "Proceed?",
      });
      expect(cdp.pendingDialogs(45)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(45)).toBe(true);

      await cdp.resolveDialog(cdp.pendingDialogs(45)[0].id, false);
      await vi.advanceTimersByTimeAsync(999);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 45 });
      expect(cdp.isAttached(45)).toBe(false);
    } finally {
      cdp.dispose();
    }
  });

  it("detaches in 0ms on releaseSessionTab / detachSession and cleans up idle timers", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api, { idleDetachMs: DEFAULT_IDLE_DETACH_MS });
    try {
      cdp.trackSessionTab("sess-a", 46);
      cdp.trackSessionTab("sess-b", 47);
      await cdp.ensureAttached(46);
      await cdp.ensureAttached(47);
      expect(vi.getTimerCount()).toBe(2);

      // 0ms immediate detach on `bsk tab return` (`releaseSessionTab`) and `bsk close` (`detachSession`)
      // without advancing fake timers at all.
      await cdp.releaseSessionTab("sess-a", 46);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 46 });
      expect(cdp.isAttached(46)).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      await cdp.detachSession("sess-b");
      expect(api.detach).toHaveBeenCalledTimes(2);
      expect(api.detach).toHaveBeenLastCalledWith({ tabId: 47 });
      expect(cdp.isAttached(47)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // Advancing past 75s triggers zero orphaned timer calls.
      await vi.advanceTimersByTimeAsync(100_000);
      expect(api.detach).toHaveBeenCalledTimes(2);
    } finally {
      cdp.dispose();
    }
  });

  it("invalidates RefStore on reattach when root document changed while soft-detached, and preserves refs when unchanged", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    let loaderId = "loader-1";
    let url = "https://example.test/page-1";
    let backendNodeId = 101;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", loaderId, url },
          },
        };
      }
      if (method === "DOM.getDocument") {
        return {
          root: { backendNodeId, documentURL: url },
        };
      }
      return {};
    });
    const refs = new RefStore();
    const changed = vi.fn((tabId: number) => refs.invalidateTab(tabId));
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: changed,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });
    try {
      await cdp.ensureAttached(48);
      refs.set("e1", 700, { tabId: 48, frameId: "root" });

      // 1. Soft-detach after 75s idle, then reattach with UNCHANGED root document: refs stay valid!
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(48)).toBe(false);
      expect(changed).not.toHaveBeenCalled();

      await cdp.ensureAttachedToUrl(48, url);
      expect(cdp.isAttached(48)).toBe(true);
      expect(changed).not.toHaveBeenCalled();
      expect(refs.resolve("e1", { tabId: 48 })).toBe(700);

      // 2. Soft-detach again, simulate root reload/navigation while detached, then reattach:
      // `onDocumentChanged(48)` MUST fire during `ensureAttachedToUrl` BEFORE passive ref lookup!
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(48)).toBe(false);
      loaderId = "loader-2";
      url = "https://example.test/page-2";
      backendNodeId = 202;

      await cdp.ensureAttachedToUrl(48, url);
      expect(changed).toHaveBeenCalledExactlyOnceWith(48);
      expect(refs.resolve("e1", { tabId: 48 })).toBeNull();
    } finally {
      cdp.dispose();
    }
  });

  it("soft-detaches after 75s idle following cooperative open -> navigate -> action flow without retaining backgroundExecution", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", loaderId: "nav-loader-1", url: "https://app.test/" },
          },
        };
      }
      if (method === "Page.navigate") {
        queueMicrotask(() => {
          onEvent.fire({ tabId: 49 }, "Page.lifecycleEvent", {
            frameId: "root",
            loaderId: "nav-loader-2",
            name: "load",
          });
        });
        return { frameId: "root", loaderId: "nav-loader-2" };
      }
      if (method === "Runtime.evaluate") {
        return { result: { type: "string", value: "complete" } };
      }
      return {};
    });

    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 500, initialTabIds: [49] }),
        remove: async () => {},
        ensureActiveTab: async () => 49,
      },
    });
    const ctx = await sessions.start("shared");
    let currentUrl = "about:blank";
    const makeTab = (id: number): chrome.tabs.Tab =>
      ({
        id,
        windowId: 500,
        active: true,
        url: currentUrl,
      }) as chrome.tabs.Tab;
    const tabsApi: ChromeTabsApi = {
      get: async (id: number) => makeTab(id),
      query: async () => [makeTab(49)],
    };

    const cdp = new ChromiumCdp(api, { idleDetachMs: DEFAULT_IDLE_DETACH_MS });
    try {
      // Production `ToolDispatcher` + `CooperationController` wraps session CDP via `guardedRunner`,
      // stripping `acquireBackgroundExecution` on cooperative tabs.
      const cooperativeRunner = guardedRunner(
        sessionCdpRunner(cdp, ctx.sessionId, () => sessions.has(ctx.sessionId)),
        {
          prepare: async () => {},
          dispatch: () => {},
        },
      );
      const signal = new AbortController().signal;

      // 1. `bsk open`: navigate initial blank Agent Window tab via cooperative runner.
      const navResult = await handleNavigate(
        sessions,
        { session_id: ctx.sessionId, url: "https://app.test/", wait_until: "load" },
        {
          cdp: cooperativeRunner,
          tabsApi,
          backgroundExecution: true,
          signal,
        },
      );
      currentUrl = "https://app.test/";
      expect(navResult).toMatchObject({ tab_id: 49 });
      expect(cdp.isAttached(49)).toBe(true);
      expect(cdp.ownsBackgroundExecution(ctx.sessionId, 49)).toBe(false);

      // 2. Cooperative action (`tool.click` path through `prepareBackgroundExecution` + `sendGuarded`).
      const prepErr = await prepareBackgroundExecution(
        sessions,
        {
          id: "req-click",
          method: "tool.click",
          params: { session_id: ctx.sessionId, tab_id: 49, ref: "@e1" },
        },
        cooperativeRunner,
        tabsApi,
        signal,
      );
      expect(prepErr).toBeUndefined();
      await cooperativeRunner.sendToFrame(
        toRootFrameHandle(49),
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 10, y: 10 },
        { signal },
      );
      expect(cdp.ownsBackgroundExecution(ctx.sessionId, 49)).toBe(false);

      // 3. After 75s idle, Guard 3 (`backgroundExecution`) is clear so `chrome.debugger` soft-detaches!
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS - 1);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 49 });
      expect(cdp.isAttached(49)).toBe(false);
    } finally {
      cdp.dispose();
    }
  });

  it("preserves attachmentId across soft-detach when root document is unchanged and rotates it when root document changed", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    let loaderId = "loader-v1";
    let url = "https://visual.test/v1";
    let backendNodeId = 501;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", loaderId, url } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { backendNodeId, documentURL: url } };
      }
      return {};
    });
    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: changed,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });
    try {
      await cdp.ensureAttached(50);
      const initialAttachmentId = cdp.getAttachmentId(50);
      expect(initialAttachmentId).toEqual(expect.any(String));

      // Soft-detach after 75s idle, then reattach with unchanged root doc.
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(50)).toBe(false);
      expect(cdp.getAttachmentId(50)).toBeUndefined();

      await cdp.ensureAttached(50);
      expect(cdp.isAttached(50)).toBe(true);
      expect(cdp.getAttachmentId(50)).toBe(initialAttachmentId);
      expect(changed).not.toHaveBeenCalled();

      // Soft-detach again, mutate root document while detached, then reattach -> rotates attachmentId.
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(50)).toBe(false);
      loaderId = "loader-v2";
      url = "https://visual.test/v2";
      backendNodeId = 502;

      await cdp.ensureAttached(50);
      const rotatedAttachmentId = cdp.getAttachmentId(50);
      expect(rotatedAttachmentId).toEqual(expect.any(String));
      expect(rotatedAttachmentId).not.toBe(initialAttachmentId);
      expect(changed).toHaveBeenCalledExactlyOnceWith(50);

      // Hard detach drops soft-detach state and rejects guarded commands carrying the prior attachmentId without reattaching.
      const attachCallsBeforeHardDetach = vi.mocked(api.attach).mock.calls.length;
      await cdp.detach(50);
      expect(cdp.isAttached(50)).toBe(false);
      await expect(
        cdp.sendToFrame(
          toRootFrameHandle(50),
          "Runtime.evaluate",
          { expression: "1" },
          {
            attachmentId: rotatedAttachmentId,
          },
        ),
      ).rejects.toThrow("Debugger attachment changed before dispatch");
      expect(cdp.isAttached(50)).toBe(false);
      expect(api.attach).toHaveBeenCalledTimes(attachCallsBeforeHardDetach);
    } finally {
      cdp.dispose();
    }
  });

  it("captures JS modal dialogs opened while soft-detached during Page.enable without hanging probeRootDocumentSignature, and touches activity on dialog opening", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    let loaderId = "dlg-loader-1";
    let url = "https://dialog.test/page-1";
    let backendNodeId = 601;
    let dialogOpenOnPageEnable: string | null = null;
    let domGetDocumentWhileDialogOpen = 0;
    let enableWaitingForDialog: ReturnType<typeof Promise.withResolvers<void>> | undefined;

    vi.mocked(api.sendCommand).mockImplementation(async (target, method, params) => {
      if (target.tabId === 51 && method === "Page.enable" && dialogOpenOnPageEnable !== null) {
        const message = dialogOpenOnPageEnable;
        dialogOpenOnPageEnable = null;
        onEvent.fire({ tabId: 51 }, "Page.javascriptDialogOpening", {
          type: "alert",
          message,
          url,
        });
        await enableWaitingForDialog?.promise;
        return {};
      }
      if (target.tabId === 51 && method === "Page.handleJavaScriptDialog") {
        onEvent.fire({ tabId: 51 }, "Page.javascriptDialogClosed", {
          result: Boolean((params as { accept?: boolean } | undefined)?.accept ?? true),
        });
        enableWaitingForDialog?.resolve();
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", loaderId, url } } };
      }
      if (method === "DOM.getDocument") {
        if (target.tabId === 51 && cdp.pendingDialogs(51).length > 0) {
          domGetDocumentWhileDialogOpen += 1;
          return new Promise(() => {});
        }
        return { root: { backendNodeId, documentURL: url } };
      }
      return {};
    });

    const changed = vi.fn();
    let gateControlResolve = undefined as ((allowed: boolean) => void) | undefined;
    const cdp = new ChromiumCdp(api, {
      canControlDialog: async (tabId) => {
        if (tabId === 52 && gateControlResolve === undefined) {
          return await new Promise<boolean>((resolve) => {
            gateControlResolve = resolve;
          });
        }
        await Promise.resolve();
        return true;
      },
      onDocumentChanged: changed,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });
    const cdpShortIdle = new ChromiumCdp(api, {
      canControlDialog: async () =>
        await new Promise<boolean>((resolve) => {
          gateControlResolve = resolve;
        }),
      idleDetachMs: 1_000,
    });

    try {
      // 1. Unchanged root doc + alert opened while soft-detached:
      await cdp.ensureAttached(51);
      const initialAttachmentId = cdp.getAttachmentId(51);

      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(51)).toBe(false);
      dialogOpenOnPageEnable = "Alert opened while soft-detached";

      await cdp.ensureAttached(51);
      expect(domGetDocumentWhileDialogOpen).toBe(0);
      expect(cdp.getAttachmentId(51)).toBe(initialAttachmentId);
      expect(changed).not.toHaveBeenCalled();
      expect(cdp.pendingDialogs(51)).toMatchObject([
        { type: "alert", message: "Alert opened while soft-detached" },
      ]);
      await cdp.resolveDialog(cdp.pendingDialogs(51)[0].id, true);
      expect(cdp.pendingDialogs(51)).toHaveLength(0);

      // 2. Navigated root doc + alert opened while soft-detached:
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(51)).toBe(false);
      loaderId = "dlg-loader-2";
      url = "https://dialog.test/page-2";
      backendNodeId = 602;
      dialogOpenOnPageEnable = "Alert after navigation while soft-detached";

      await cdp.ensureAttached(51);
      expect(domGetDocumentWhileDialogOpen).toBe(0);
      expect(cdp.getAttachmentId(51)).not.toBe(initialAttachmentId);
      expect(changed).toHaveBeenCalledExactlyOnceWith(51);
      expect(cdp.pendingDialogs(51)).toMatchObject([
        { type: "alert", message: "Alert after navigation while soft-detached" },
      ]);
      // Pending dialog's attachmentId was rotated in lockstep so resolveDialog succeeds!
      await expect(cdp.resolveDialog(cdp.pendingDialogs(51)[0].id, true)).resolves.toMatchObject({
        message: "Alert after navigation while soft-detached",
      });

      // 3. Same frameId/loaderId/url (`document.open()`) + alert opened while soft-detached:
      // even if an `onDialogChanged` listener calls `resolveDialog` synchronously on notification,
      // `resolveDialog` succeeds, and post-dismissal `DOM.getDocument` detects changed `backendNodeId`!
      changed.mockClear();
      const postNavAttachmentId = cdp.getAttachmentId(51);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(51)).toBe(false);
      backendNodeId = 999; // Replaced via document.open() without changing loaderId or url!
      dialogOpenOnPageEnable = "Alert after document.open while soft-detached";
      enableWaitingForDialog = Promise.withResolvers<void>();

      let autoDismissPromise: Promise<unknown> | undefined;
      const sub = cdp.onDialogChanged((tabId, dialog) => {
        if (tabId === 51 && dialog) {
          autoDismissPromise = cdp.resolveDialog(dialog.id, false);
        }
      });
      await cdp.ensureAttached(51);
      sub.dispose();
      expect(domGetDocumentWhileDialogOpen).toBe(0);
      expect(autoDismissPromise).toBeDefined();
      await expect(autoDismissPromise).resolves.toMatchObject({
        handled: "dismissed",
        message: "Alert after document.open while soft-detached",
      });
      expect(cdp.getAttachmentId(51)).not.toBe(postNavAttachmentId);
      expect(changed).toHaveBeenCalledExactlyOnceWith(51);

      // 4. `onJavaScriptDialogOpening` touches tab activity and blocks soft-detach while `canControlDialog` awaits:
      await cdpShortIdle.ensureAttached(52);
      const detachCountBefore = vi.mocked(api.detach).mock.calls.length;
      await vi.advanceTimersByTimeAsync(900);
      onEvent.fire({ tabId: 52 }, "Page.javascriptDialogOpening", {
        type: "confirm",
        message: "Slow permission check",
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.detach).toHaveBeenCalledTimes(detachCountBefore);
      gateControlResolve?.(false);
      await vi.advanceTimersByTimeAsync(0);
      // Uncontrolled dialog returns without pending entry, and touched activity keeps tab alive until fresh 1000ms elapses.
      await vi.advanceTimersByTimeAsync(400);
      expect(api.detach).toHaveBeenCalledTimes(detachCountBefore);
    } finally {
      gateControlResolve?.(false);
      cdpShortIdle.dispose();
      cdp.dispose();
    }
  });

  it.each([
    false,
    true,
  ])("waits for post-dialog verification before using refs (controlled=%s)", async (controlled) => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    let modalOpen = false;
    let verifying = false;
    const waitForProbe = () => new Promise((resolve) => setTimeout(resolve, 600));
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.enable" && modalOpen) {
        onEvent.fire({ tabId: 51 }, "Page.javascriptDialogOpening", { type: "alert" });
      }
      if (method === "Page.getFrameTree") {
        if (verifying) await waitForProbe();
        return {
          frameTree: { frame: { id: "root", loaderId: "same", url: "https://dialog.test" } },
        };
      }
      if (method === "DOM.getDocument") {
        expect(modalOpen).toBe(false);
        if (verifying) await waitForProbe();
        return {
          root: {
            backendNodeId: 601,
            children: [{ nodeType: 1, backendNodeId: verifying ? 603 : 602 }],
          },
        };
      }
      return {};
    });
    const invalidate = vi.fn();
    const cdp = new ChromiumCdp(api, {
      canControlDialog: () => controlled,
      onDocumentChanged: invalidate,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });
    try {
      await cdp.ensureAttached(51);
      const attachmentId = cdp.getAttachmentId(51);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(51)).toBe(false);
      modalOpen = true;
      await cdp.ensureAttached(51);
      expect(cdp.getAttachmentId(51)).toBe(attachmentId);
      expect(invalidate).not.toHaveBeenCalled();

      modalOpen = false;
      verifying = true;
      onEvent.fire({ tabId: 51 }, "Page.javascriptDialogClosed", { result: true });
      const ready = vi.fn();
      const nextAction = cdp.ensureAttached(51).then(ready);
      // Both reads fit their own budgets. Together they take longer than 1s.
      await vi.advanceTimersByTimeAsync(1_001);
      expect(ready).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await nextAction;

      expect(invalidate).toHaveBeenCalledExactlyOnceWith(51);
      expect(cdp.getAttachmentId(51)).not.toBe(attachmentId);
    } finally {
      cdp.dispose();
    }
  });

  it("can retry a soft reconnect when Page.enable was blocked without a dialog event", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    let blockEnable = false;
    const blocked = Promise.withResolvers<object>();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) =>
      method === "Page.enable" && blockEnable ? blocked.promise : {},
    );
    const cdp = new ChromiumCdp(api, { idleDetachMs: DEFAULT_IDLE_DETACH_MS });
    try {
      await cdp.ensureAttached(51);
      const attachmentId = cdp.getAttachmentId(51);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      blockEnable = true;
      const reconnect = cdp.ensureAttached(51);
      const failure = expect(reconnect).rejects.toThrow("Close any open browser dialog");
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      await failure;
      expect(cdp.isAttached(51)).toBe(false);
      expect(api.detach).toHaveBeenCalledTimes(2);

      blockEnable = false;
      blocked.resolve({});
      await cdp.ensureAttached(51);
      expect(cdp.getAttachmentId(51)).toBe(attachmentId);
    } finally {
      cdp.dispose();
    }
  });

  it("routes FrameNodeHandle across OOPIF soft-detach reconnects and rejects navigated or document.open() child frames", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    let attachGeneration = 0;
    let rootUrl = "https://host.test/";
    let childADocElemBackendNodeId = 201;
    let childBState: { present: boolean; loaderId: string; url: string } = {
      present: true,
      loaderId: "child-b-loader-1",
      url: "https://oopif-b.test/form",
    };
    const activeChildSessions = new Set<string>();

    vi.mocked(api.attach).mockImplementation(async () => {
      attachGeneration += 1;
      activeChildSessions.clear();
    });
    vi.mocked(api.detach).mockImplementation(async () => {
      activeChildSessions.clear();
    });
    vi.mocked(api.sendCommand).mockImplementation(async (target, method) => {
      if (target.sessionId && !activeChildSessions.has(target.sessionId)) {
        throw new Error(`Session with given id not found: ${target.sessionId}`);
      }
      if (!target.sessionId && method === "Target.setAutoAttach") {
        // Auto-attach replies can arrive before the corresponding target events.
        setTimeout(() => {
          const sA = `s${attachGeneration}-a`;
          activeChildSessions.add(sA);
          onEvent.fire({ tabId: 53 }, "Target.attachedToTarget", {
            sessionId: sA,
            targetInfo: { type: "iframe", targetId: "t-a", url: "https://oopif-a.test/pay" },
          });
          if (childBState.present) {
            const sB = `s${attachGeneration}-b`;
            activeChildSessions.add(sB);
            onEvent.fire({ tabId: 53 }, "Target.attachedToTarget", {
              sessionId: sB,
              targetInfo: { type: "iframe", targetId: "t-b", url: childBState.url },
            });
          }
        }, 5);
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (!target.sessionId) {
          return {
            frameTree: {
              frame: { id: "root", loaderId: "root-loader-1", url: rootUrl },
              childFrames: [
                { frame: { id: "child-a", parentId: "root", url: "https://oopif-a.test/pay" } },
                ...(childBState.present
                  ? [{ frame: { id: "child-b", parentId: "root", url: childBState.url } }]
                  : []),
              ],
            },
          };
        }
        if (target.sessionId.endsWith("-a")) {
          return {
            frameTree: {
              frame: {
                id: "child-a",
                parentId: "root",
                loaderId: "child-a-loader-1",
                url: "https://oopif-a.test/pay",
              },
            },
          };
        }
        if (target.sessionId.endsWith("-b")) {
          return {
            frameTree: {
              frame: {
                id: "child-b",
                parentId: "root",
                loaderId: childBState.loaderId,
                url: childBState.url,
              },
            },
          };
        }
      }
      if (method === "DOM.getDocument") {
        if (target.sessionId?.endsWith("-a")) {
          return {
            root: {
              backendNodeId: 2,
              documentURL: "https://oopif-a.test/pay",
              children: [{ nodeType: 1, backendNodeId: childADocElemBackendNodeId }],
            },
          };
        }
        if (target.sessionId?.endsWith("-b")) {
          return {
            root: {
              backendNodeId: 3,
              documentURL: childBState.url,
              children: [{ nodeType: 1, backendNodeId: 301 }],
            },
          };
        }
        return {
          root: {
            backendNodeId: 1,
            documentURL: rootUrl,
            children: [{ nodeType: 1, backendNodeId: 101 }],
          },
        };
      }
      if (method === "DOM.resolveNode") {
        return { routedSessionId: target.sessionId };
      }
      return { routedSessionId: target.sessionId };
    });

    const refs = new RefStore();
    const docChanged = vi.fn((tabId: number) => refs.invalidateTab(tabId));
    const routeChanged = vi.fn();
    const childInvalidated = vi.fn((tabId: number, staleFrameIds: ReadonlySet<string>) => {
      refs.invalidateChildFrames(tabId, staleFrameIds);
    });
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: docChanged,
      onRouteChanged: routeChanged,
      onChildFramesInvalidated: childInvalidated,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });

    try {
      await cdp.ensureAttached(53);
      // Let frame discovery quiet timer settle so initial child frame trees are recorded.
      await vi.advanceTimersByTimeAsync(50);

      refs.set("e1", 10, { tabId: 53, frameId: "root", loaderId: "root-loader-1" });
      refs.set("e2", 20, {
        tabId: 53,
        frameId: "child-a",
        loaderId: "child-a-loader-1",
        documentElementBackendNodeId: 201,
      });
      refs.set("e3", 30, {
        tabId: 53,
        frameId: "child-b",
        loaderId: "child-b-loader-1",
      });
      const e2Entry = refs.resolveEntry("e2");
      const e3Entry = refs.resolveEntry("e3");
      if (
        e2Entry?.kind !== "dom" ||
        !e2Entry.handle ||
        e3Entry?.kind !== "dom" ||
        !e3Entry.handle
      ) {
        throw new Error("expected dom ref entries with FrameNodeHandle");
      }
      const e2Handle = e2Entry.handle;
      const e3Handle = e3Entry.handle;
      const initialRevision = refs.revision;

      // Soft-detach #1 -> reattach with unchanged OOPIFs (`s2-a`, `s2-b`).
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(53)).toBe(false);

      const resolveGen2 = cdp.sendToFrame<{ routedSessionId: string }>(
        e2Handle,
        "DOM.resolveNode",
        { backendNodeId: 20 },
      );
      // A concurrent caller must wait for the same reconciliation and route to `s2-b`.
      const guardGen2 = cdp.sendToFrame<{ routedSessionId: string }>(
        e3Handle,
        "DOM.resolveNode",
        { backendNodeId: 30 },
        {},
      );
      await vi.advanceTimersByTimeAsync(50);
      const [resolvedGen2, guardedGen2] = await Promise.all([resolveGen2, guardGen2]);
      expect(resolvedGen2.routedSessionId).toBe("s2-a");
      expect(guardedGen2.routedSessionId).toBe("s2-b");
      expect(docChanged).not.toHaveBeenCalled();
      expect(childInvalidated).not.toHaveBeenCalled();
      expect(refs.revision).toBe(initialRevision);

      // Soft-detach #2 -> root updates `?q=shoes` in-place, `child-a` gets `s3-a` (unchanged),
      // `child-b` navigates (`child-b-loader-2`). Both `onRouteChanged` and child reconciliation run!
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(53)).toBe(false);
      rootUrl = "https://host.test/?q=shoes";
      childBState = {
        present: true,
        loaderId: "child-b-loader-2",
        url: "https://oopif-b.test/submitted",
      };

      const resolveGen3 = cdp.sendToFrame<{ routedSessionId: string }>(
        e2Handle,
        "DOM.resolveNode",
        { backendNodeId: 20 },
      );
      await vi.advanceTimersByTimeAsync(50);
      expect((await resolveGen3).routedSessionId).toBe("s3-a");

      expect(docChanged).not.toHaveBeenCalled();
      expect(routeChanged).toHaveBeenCalledExactlyOnceWith(53, "https://host.test/?q=shoes");
      expect(childInvalidated).toHaveBeenCalledExactlyOnceWith(53, new Set(["child-b"]));
      // Main ref `@e1` and unchanged OOPIF ref `@e2` remain valid; navigated OOPIF `@e3` is invalidated!
      expect(refs.resolve("e1", { tabId: 53 })).toBe(10);
      expect(refs.resolve("e2", { tabId: 53 })).toBe(20);
      expect(refs.resolve("e3", { tabId: 53 })).toBeNull();
      expect(refs.revision).toBeGreaterThan(initialRevision);

      // Even if a caller directly invokes `sendToFrame` with the pre-navigation `FrameNodeHandle`
      // (same `backendNodeId: 30` integer in the new renderer), `loaderId` mismatch rejects deterministically!
      await expect(
        cdp.sendToFrame(e3Handle, "DOM.resolveNode", { backendNodeId: 30 }),
      ).rejects.toBeInstanceOf(StaleFrameHandleError);

      // Same-`loaderId` `document.open()` replacing `documentElementBackendNodeId` on `child-a`
      // also deterministically rejects `e2Handle` with `StaleFrameHandleError`!
      childADocElemBackendNodeId = 999;
      onEvent.fire({ tabId: 53, sessionId: "s3-a" }, "Page.documentOpened", {
        frame: { id: "child-a", loaderId: "child-a-loader-1", url: "https://oopif-a.test/pay" },
      });
      await expect(
        cdp.sendToFrame(e2Handle, "DOM.resolveNode", { backendNodeId: 20 }),
      ).rejects.toBeInstanceOf(StaleFrameHandleError);

      await cdp.detach(53);
    } finally {
      cdp.dispose();
    }
  });

  it("retains debugger attachment across >75s idle while retainTabAttachment lease is held and soft-detaches 75s after release", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api, { idleDetachMs: DEFAULT_IDLE_DETACH_MS });
    try {
      await cdp.ensureAttached(54);
      const releaseA = cdp.retainTabAttachment(54);
      const releaseB = cdp.retainTabAttachment(54);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(54)).toBe(true);

      // Releasing one of two leases (idempotently) still holds the attachment.
      releaseA();
      releaseA();
      await vi.advanceTimersByTimeAsync(80_000);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.isAttached(54)).toBe(true);

      // Releasing the final lease re-arms the full 75s idle window.
      releaseB();
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS - 1);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 54 });
      expect(cdp.isAttached(54)).toBe(false);
    } finally {
      cdp.dispose();
    }
  });

  it.each([
    ["navigate", "load"],
    ["navigate", "cancelled"],
    ["wait_for_navigation", "load"],
    ["wait_for_navigation", "timeout"],
  ] as const)("holds the attachment during %s and releases it on %s", async (tool, outcome) => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Runtime.evaluate") return { result: { value: "loading" } };
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "root", loaderId: "baseline" } } };
      if (method === "Page.navigate") return { frameId: "root", loaderId: "next" };
      return {};
    });
    const cdp = new ChromiumCdp(api, { idleDetachMs: DEFAULT_IDLE_DETACH_MS });
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 100, initialTabIds: [7] }),
        remove: async () => {},
        ensureActiveTab: async () => 7,
      },
    });
    const ctx = await sessions.start("navigation-lease");
    const tab = {
      id: 7,
      windowId: 100,
      active: true,
      url: "https://fixture.test/",
    } as chrome.tabs.Tab;
    const abort = new AbortController();
    const deps = {
      cdp,
      tabsApi: { get: async () => tab, query: async () => [tab] },
      signal: abort.signal,
    };
    const params = { session_id: ctx.sessionId, tab_id: 7, timeout_ms: 120_000 };
    try {
      const waiting =
        tool === "navigate"
          ? handleNavigate(sessions, { ...params, url: "https://fixture.test/next" }, deps)
          : handleWaitForNavigation(sessions, params, deps);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(cdp.isAttached(7)).toBe(true);
      expect(api.detach).not.toHaveBeenCalled();
      expect(cdp.ownsBackgroundExecution(ctx.sessionId, 7)).toBe(false);

      if (outcome === "cancelled") {
        abort.abort();
      } else if (outcome === "timeout") {
        await vi.advanceTimersByTimeAsync(30_000);
      } else {
        onEvent.fire({ tabId: 7 }, "Page.frameNavigated", {
          frame: { id: "root", loaderId: "next" },
        });
        onEvent.fire({ tabId: 7 }, "Page.lifecycleEvent", {
          frameId: "root",
          loaderId: "next",
          name: "load",
        });
      }
      expect(await waiting).toMatchObject(
        outcome === "cancelled" ? { code: "cancelled" } : { reached: outcome },
      );
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS - 1);
      expect(api.detach).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(api.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 7 });
    } finally {
      cdp.dispose();
    }
  });

  it("holds attachment across >75s static screencasts and invalidates unprobed child frames lacking loaderId", async () => {
    vi.useFakeTimers();
    const { screencasts } = await import("@/browser-driver/screencast-coordinator");
    const { api, onEvent } = fakeApi();
    let gen = 0;
    vi.mocked(api.attach).mockImplementation(async () => {
      gen += 1;
    });
    vi.mocked(api.sendCommand).mockImplementation(async (target, method) => {
      if (method === "Target.setAutoAttach" && !target.sessionId) {
        onEvent.fire({ tabId: 58 }, "Target.attachedToTarget", {
          sessionId: `unprobed-${gen}`,
          targetInfo: { type: "iframe", targetId: "child-u", url: "https://unprobed.test/" },
        });
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (target.sessionId) throw new Error("child tree read failed");
        return {
          frameTree: { frame: { id: "root", loaderId: "rl-1", url: "https://host.test/" } },
        };
      }
      if (method === "DOM.getDocument") {
        return { root: { backendNodeId: 1, documentURL: "https://host.test/" } };
      }
      return {};
    });

    const childInvalidated = vi.fn();
    const cdp = new ChromiumCdp(api, {
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
      onChildFramesInvalidated: childInvalidated,
    });
    try {
      await cdp.ensureAttached(58);
      await vi.advanceTimersByTimeAsync(50);

      // Active screencast lease on a static page (zero frames arriving) prevents 75s soft-detach.
      const lease = await screencasts(cdp).acquire(58, {
        format: "jpeg",
        maxWidth: 800,
        maxHeight: 600,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(cdp.isAttached(58)).toBe(true);

      // Releasing the screencast lease allows soft-detach after 75s.
      await lease.release();
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(58)).toBe(false);

      // Reattaching when child `loaderId` was unprobed on both sides invalidates conservatively instead of matching undefined === undefined!
      const reattach = cdp.ensureAttached(58);
      await vi.advanceTimersByTimeAsync(50);
      await reattach;
      expect(childInvalidated).toHaveBeenCalledExactlyOnceWith(58, new Set(["child-u"]));
    } finally {
      cdp.dispose();
    }
  });

  it("cleans up buffers, soft-detach state, and fires onDocumentChanged when hard detach races softDetachIdleTab or runs while soft-detached, and cleans unowned soft-detached tabs in syncSessions", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    let blockDetach56 = undefined as (() => void) | undefined;
    vi.mocked(api.detach).mockImplementation(async (target) => {
      if (target.tabId === 56 && blockDetach56 === undefined) {
        await new Promise<void>((resolve) => {
          blockDetach56 = resolve;
        });
      }
    });
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", loaderId: "l1", url: "https://clean.test/" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { backendNodeId: 1, documentURL: "https://clean.test/" } };
      }
      return {};
    });

    const changed = vi.fn();
    const cdp = new ChromiumCdp(api, {
      onDocumentChanged: changed,
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
    });

    try {
      // Case A: Hard `detach(55)` called while tab 55 is already in `softDetachedTabs`.
      await cdp.ensureAttached(55);
      onEvent.fire({ tabId: 55 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "hello before soft-detach" }],
      });
      onEvent.fire({ tabId: 55 }, "Network.requestWillBeSent", {
        requestId: "r-55",
        request: { url: "https://clean.test/api", method: "GET" },
        type: "Fetch",
      });
      onEvent.fire({ tabId: 55 }, "Network.responseReceived", {
        requestId: "r-55",
        type: "Fetch",
        response: { url: "https://clean.test/api", status: 200 },
      });

      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(55)).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      expect(cdp.consoleEntriesSince(55, undefined, 10, 200, false).entries).toHaveLength(1);
      expect(cdp.networkEntriesSince(55, undefined, 10, 200).entries).toHaveLength(1);

      const detachCountAfterSoft = vi.mocked(api.detach).mock.calls.length;
      await cdp.detach(55);
      expect(api.detach).toHaveBeenCalledTimes(detachCountAfterSoft);
      expect(changed).toHaveBeenCalledExactlyOnceWith(55);
      expect(cdp.consoleEntriesSince(55, undefined, 10, 200, false).entries).toHaveLength(0);
      expect(cdp.networkEntriesSince(55, undefined, 10, 200).entries).toHaveLength(0);

      // Case B: Hard `detach(56)` called while `softDetachIdleTab(56)`'s `api.detach` is in flight.
      changed.mockClear();
      await cdp.ensureAttached(56);
      onEvent.fire({ tabId: 56 }, "Runtime.consoleAPICalled", {
        type: "error",
        args: [{ type: "string", value: "racing error" }],
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(blockDetach56).toBeTypeOf("function");

      const detachCallsDuringRace = vi
        .mocked(api.detach)
        .mock.calls.filter((c) => c[0].tabId === 56).length;
      expect(detachCallsDuringRace).toBe(1);

      const hardDetachPromise = cdp.detach(56);
      blockDetach56!();
      await hardDetachPromise;

      expect(vi.mocked(api.detach).mock.calls.filter((c) => c[0].tabId === 56)).toHaveLength(1);
      expect(changed).toHaveBeenCalledExactlyOnceWith(56);
      expect(cdp.consoleEntriesSince(56, undefined, 10, 200, false).entries).toHaveLength(0);

      // Case C: `syncSessions` detaches unowned tabs even when they are soft-detached.
      changed.mockClear();
      cdp.trackSessionTab("sess-owned", 57);
      await cdp.ensureAttached(57);
      onEvent.fire({ tabId: 57 }, "Runtime.consoleAPICalled", {
        type: "warn",
        args: [{ type: "string", value: "orphan session log" }],
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(57)).toBe(false);

      await cdp.syncSessions(new Set());
      expect(changed).toHaveBeenCalledExactlyOnceWith(57);
      expect(cdp.consoleEntriesSince(57, undefined, 10, 200, false).entries).toHaveLength(0);
    } finally {
      blockDetach56?.();
      cdp.dispose();
    }
  });

  it("releases object groups on navigated frame handles without refreshing frame routes or reattaching", async () => {
    const { api, onEvent } = fakeApi();
    let frameTreeCalls = 0;
    vi.mocked(api.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        frameTreeCalls++;
        return {
          frameTree: {
            frame: { id: "root", loaderId: "loader-1", url: "https://example.test/" },
            childFrames: [
              {
                frame: {
                  id: "child",
                  parentId: "root",
                  loaderId: "child-loader-1",
                  url: "https://example.test/child",
                },
              },
            ],
          },
        };
      }
      return {};
    });
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(58);
      await cdp.getFrameDocuments(58);
      const initialTreeCalls = frameTreeCalls;

      // Simulate same-process child frame navigation updating `loaderId`.
      onEvent.fire({ tabId: 58 }, "Page.frameNavigated", {
        frame: {
          id: "child",
          parentId: "root",
          loaderId: "child-loader-2",
          url: "https://example.test/child-next",
        },
      });

      const staleChildHandle = {
        tabId: 58,
        frameId: "child",
        loaderId: "child-loader-1",
        backendNodeId: 77,
      };
      // Normal reads/writes on stale loaderId deterministically reject.
      await expect(
        cdp.sendToFrame(staleChildHandle, "DOM.resolveNode", { backendNodeId: 77 }),
      ).rejects.toMatchObject({ name: "StaleFrameHandleError" });

      // Cleanup (`Runtime.releaseObjectGroup` / `Runtime.releaseObject`) still dispatches
      // to the session without calling `Page.getFrameTree` or throwing `StaleFrameHandleError`.
      await expect(
        cdp.sendToFrame(
          staleChildHandle,
          "Runtime.releaseObjectGroup",
          { objectGroup: "bsk-test-group" },
          { allowReattach: false },
        ),
      ).resolves.toEqual({});
      expect(frameTreeCalls).toBe(initialTreeCalls);
      expect(api.sendCommand).toHaveBeenLastCalledWith(
        { tabId: 58 },
        "Runtime.releaseObjectGroup",
        {
          objectGroup: "bsk-test-group",
        },
      );
    } finally {
      cdp.dispose();
    }
  });

  it("reads a fresh idle root immediately but drains again after navigation or a new child", async () => {
    vi.useFakeTimers();
    const { api, onEvent } = fakeApi();
    let reads = 0;
    let child = false;
    let loaderId = "first";
    vi.mocked(api.sendCommand).mockImplementation(async (_, method) => {
      if (method === "DOM.getFrameOwner") return { backendNodeId: 42 };
      if (method !== "Page.getFrameTree") return {};
      reads++;
      return {
        frameTree: {
          frame: { id: "main", loaderId },
          childFrames: child ? [{ frame: { id: "child", parentId: "main", loaderId: "sub" } }] : [],
        },
      };
    });
    const cdp = new ChromiumCdp(api);
    const collect = () =>
      cdp.getFrameDocuments(4, undefined, { skipQuietWaitWhenIdle: "single-frame" });
    try {
      await cdp.ensureAttached(4);
      const first = collect();
      await vi.advanceTimersByTimeAsync(19);
      expect(reads).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect((await first).frames[0].loaderId).toBe("first");
      await collect();
      expect(reads).toBe(2);
      loaderId = "second";
      onEvent.fire({ tabId: 4 }, "Page.frameNavigated", { frame: { id: "main", loaderId } });
      const navigated = collect();
      await vi.advanceTimersByTimeAsync(19);
      expect(reads).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect((await navigated).frames[0].loaderId).toBe("second");
      child = true;
      const expanded = collect();
      await vi.advanceTimersByTimeAsync(19);
      expect(reads).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect((await expanded).frames[1]).toMatchObject({
        frameId: "child",
        ownerBackendNodeId: 42,
      });
      expect(reads).toBe(5);
    } finally {
      cdp.dispose();
    }
  });

  it("supports fast selector frame graphs: skips owners, skips idle quiet wait, and bounds child OOPIF tree timeouts", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const { api, onEvent } = fakeApi();
    let ownerCalls = 0;
    let finishHung!: (value: object) => void;
    let hungReads = 0;
    vi.mocked(api.sendCommand).mockImplementation(async (target, method) => {
      if (method === "DOM.getFrameOwner") {
        ownerCalls += 1;
        return { backendNodeId: 100 };
      }
      if (method === "Page.getFrameTree") {
        if (target.sessionId === "hung-session") {
          hungReads += 1;
          if (hungReads === 1) {
            return new Promise((resolve) => {
              finishHung = resolve;
            });
          }
          return { frameTree: { frame: { id: "hung-frame", loaderId: "hung-loader" } } };
        }
        return {
          frameTree: {
            frame: { id: "main", loaderId: "main-loader" },
            childFrames: [
              { frame: { id: "same-frame", parentId: "main", loaderId: "same-loader" } },
              { frame: { id: "hung-frame", parentId: "main", loaderId: "hung-loader" } },
            ],
          },
        };
      }
      return {};
    });

    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(4);
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "hung-session",
        targetInfo: { type: "iframe", targetId: "hung-frame" },
      });

      // 1) First call enables discovery, waits for child OOPIF only up to childReadTimeoutMs (1500ms, not 10s),
      //    omits hung-frame cleanly, and skips DOM.getFrameOwner when includeOwners is false.
      const first = cdp.getFrameDocuments(4, undefined, {
        includeOwners: false,
        childReadTimeoutMs: 1_500,
        skipQuietWaitWhenIdle: true,
      });
      await vi.advanceTimersByTimeAsync(1_600);
      const g1 = await first;
      expect(g1.frames.map((f) => f.frameId)).toEqual(["main", "same-frame"]);
      expect(g1.unavailableFrames?.map((f) => f.frameId)).toEqual(["hung-frame"]);
      expect(ownerCalls).toBe(0);
      expect(hungReads).toBe(1);

      // 2) Second idle call skips the 20ms quiet delay and rejects hung-session in 0ms via CdpReadGate.
      const g2 = await cdp.getFrameDocuments(4, undefined, {
        includeOwners: false,
        childReadTimeoutMs: 1_500,
        skipQuietWaitWhenIdle: true,
      });
      expect(g2.frames.map((f) => f.frameId)).toEqual(["main", "same-frame"]);
      expect(ownerCalls).toBe(0);
      expect(hungReads).toBe(1);

      // 3) Once the late reply settles, the OOPIF recovers automatically.
      finishHung({ frameTree: { frame: { id: "hung-frame", loaderId: "hung-loader" } } });
      await vi.advanceTimersByTimeAsync(0);
      const g3 = await cdp.getFrameDocuments(4, undefined, {
        includeOwners: false,
        childReadTimeoutMs: 1_500,
        skipQuietWaitWhenIdle: true,
      });
      expect(g3.frames.map((f) => f.frameId)).toEqual(["main", "same-frame", "hung-frame"]);
      expect(hungReads).toBe(2);
    } finally {
      cdp.dispose();
    }
  });

  it("reconciles orphaned chrome.debugger tab attachments on SW restart while skipping active tabs and tolerating foreign debuggers", async () => {
    const { api } = fakeApi();
    let releaseOrphanDetach!: () => void;
    const orphanDetachBlocked = new Promise<void>((resolve) => {
      releaseOrphanDetach = resolve;
    });
    api.getTargets = vi.fn(async () => [
      {
        id: "t-orphan",
        type: "page",
        tabId: 41,
        attached: true,
        title: "orphan",
        url: "https://a.test",
      },
      {
        id: "t-active",
        type: "page",
        tabId: 42,
        attached: true,
        title: "active",
        url: "https://b.test",
      },
      {
        id: "t-foreign",
        type: "page",
        tabId: 43,
        attached: true,
        title: "devtools",
        url: "https://c.test",
      },
      {
        id: "t-unattached",
        type: "page",
        tabId: 44,
        attached: false,
        title: "idle",
        url: "https://d.test",
      },
      { id: "t-worker", type: "worker", attached: true, title: "sw", url: "https://e.test" },
    ]) as NonNullable<CdpDebuggerApi["getTargets"]>;
    vi.mocked(api.detach).mockImplementation(async (target) => {
      if (target.tabId === 41) await orphanDetachBlocked;
      if (target.tabId === 43) throw new Error("Another debugger is already attached");
    });

    const cdp = new ChromiumCdp(api);
    try {
      const reconciling = cdp.reconcileOrphanedAttachments((tabId) => tabId === 42);
      await vi.waitFor(() => expect(api.detach).toHaveBeenCalledWith({ tabId: 41 }));

      // A concurrent attach for the same tab must wait for the orphan detach fence to finish.
      let reattached = false;
      const attaching = cdp.ensureAttached(41).then(() => {
        reattached = true;
      });
      await Promise.resolve();
      expect(reattached).toBe(false);

      releaseOrphanDetach();
      const report = await reconciling;
      await attaching;

      expect(reattached).toBe(true);
      expect(report).toEqual([41]);
      expect(vi.mocked(api.detach).mock.calls.map(([target]) => target.tabId)).toEqual([41, 43]);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("probes a same-origin iframe nested inside an OOPIF via isolated world instead of reading the OOPIF root document", async () => {
    const { api, onEvent } = fakeApi();
    vi.mocked(api.sendCommand).mockImplementation(async (target, method, params) => {
      if (method === "Page.getFrameTree") {
        if (target.sessionId === "oopif-s1") {
          return {
            frameTree: {
              frame: { id: "oopif-root", loaderId: "oopif-loader", url: "https://cross.test/" },
              childFrames: [
                {
                  frame: {
                    id: "nested-same-origin",
                    parentId: "oopif-root",
                    loaderId: "nested-loader",
                    url: "https://cross.test/inner",
                  },
                },
              ],
            },
          };
        }
        return {
          frameTree: {
            frame: { id: "main", loaderId: "main-loader", url: "https://app.test/" },
            childFrames: [
              {
                frame: {
                  id: "oopif-root",
                  parentId: "main",
                  loaderId: "oopif-loader",
                  url: "https://cross.test/",
                },
              },
            ],
          },
        };
      }
      if (method === "DOM.getFrameOwner") return { backendNodeId: 500 };
      if (method === "DOM.getDocument" && target.sessionId === "oopif-s1") {
        return { root: { children: [{ nodeType: 1, backendNodeId: 1001 }] } };
      }
      if (
        method === "Page.createIsolatedWorld" &&
        target.sessionId === "oopif-s1" &&
        (params as { frameId?: string })?.frameId === "nested-same-origin"
      ) {
        return { executionContextId: 77 };
      }
      if (
        method === "Runtime.evaluate" &&
        target.sessionId === "oopif-s1" &&
        (params as { contextId?: number })?.contextId === 77
      ) {
        return { result: { deepSerializedValue: { backendNodeId: 2002 } } };
      }
      if (method === "DOM.resolveNode" && target.sessionId === "oopif-s1") {
        return { object: { objectId: "obj-nested" } };
      }
      return {};
    });

    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(9);
      onEvent.fire({ tabId: 9 }, "Target.attachedToTarget", {
        sessionId: "oopif-s1",
        targetInfo: { type: "iframe", targetId: "oopif-root" },
      });
      await cdp.getFrameDocuments(9);

      // Sending to the nested same-origin iframe inside the OOPIF with its own documentElementBackendNodeId (2002)
      // must NOT query DOM.getDocument (which belongs to oopif-root=1001) and must succeed.
      const res = await cdp.sendToFrame(
        {
          tabId: 9,
          frameId: "nested-same-origin",
          loaderId: "nested-loader",
          documentElementBackendNodeId: 2002,
          backendNodeId: 2050,
        },
        "DOM.resolveNode",
        { backendNodeId: 2050 },
      );
      expect(res).toEqual({ object: { objectId: "obj-nested" } });
      expect(
        vi
          .mocked(api.sendCommand)
          .mock.calls.some(
            ([target, method]) => target.sessionId === "oopif-s1" && method === "DOM.getDocument",
          ),
      ).toBe(false);

      // Sending to the OOPIF root itself still uses DOM.getDocument (1001).
      await expect(
        cdp.sendToFrame(
          {
            tabId: 9,
            frameId: "oopif-root",
            loaderId: "oopif-loader",
            documentElementBackendNodeId: 1001,
            backendNodeId: 1050,
          },
          "DOM.resolveNode",
          { backendNodeId: 1050 },
        ),
      ).resolves.toEqual({ object: { objectId: "obj-nested" } });
      expect(
        vi
          .mocked(api.sendCommand)
          .mock.calls.some(
            ([target, method]) => target.sessionId === "oopif-s1" && method === "DOM.getDocument",
          ),
      ).toBe(true);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("evicts detached tab entries while keeping monotonic attachment versions and dropping late console/network events", async () => {
    const { api, onEvent } = fakeApi();
    const cdp = new ChromiumCdp(api);
    const tabsMap = (cdp as unknown as { tabs: Map<number, unknown> }).tabs;
    try {
      await cdp.ensureAttached(61);
      expect(tabsMap.has(61)).toBe(true);
      const firstAttachmentId = cdp.getAttachmentId(61);

      cdp.forgetClosedTab(61);
      await vi.waitFor(() => expect(tabsMap.has(61)).toBe(false));

      // Late console & network events after detach must be dropped without recreating an entry in `tabs`.
      onEvent.fire({ tabId: 61 }, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "late-log" }],
      });
      onEvent.fire({ tabId: 61 }, "Network.requestWillBeSent", {
        requestId: "req-late",
        request: { url: "https://example.test/late", method: "GET" },
      });
      expect(tabsMap.has(61)).toBe(false);
      expect(cdp.consoleEntriesSince(61, undefined, 10, 200, false).entries).toHaveLength(0);
      expect(cdp.networkEntriesSince(61, undefined, 10, 200).entries).toHaveLength(0);

      // Reattaching allocates a fresh attachment identity (monotonic version) and clean eviction works after detach too.
      await cdp.ensureAttached(61);
      expect(cdp.getAttachmentId(61)).not.toBe(firstAttachmentId);
      await cdp.detach(61);
      expect(tabsMap.has(61)).toBe(false);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });

  it("applies childReadTimeoutMs only to hiddenGapUrls while preserving READ_TIMEOUT_MS for visible OOPIFs", async () => {
    vi.useFakeTimers();
    const { api: baseApi, onEvent } = fakeApi();
    const api: CdpDebuggerApi = {
      ...baseApi,
      sendCommand: vi.fn(async (target, method) => {
        if (method === "Target.setAutoAttach" || method === "Page.enable") return {};
        if (method === "Page.getFrameTree") {
          if (!target.sessionId) {
            return { frameTree: { frame: { id: "main", loaderId: "main-l" } } };
          }
          if (target.sessionId === "hidden-s") {
            return await new Promise(() => {});
          }
          if (target.sessionId === "visible-s") {
            return await new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    frameTree: {
                      frame: {
                        id: "visible-f",
                        parentId: "main",
                        loaderId: "visible-l",
                        url: "https://visible.test/widget",
                      },
                    },
                  }),
                2_500,
              ),
            );
          }
        }
        return {};
      }),
    };
    const cdp = new ChromiumCdp(api);
    try {
      await cdp.ensureAttached(4);
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "hidden-s",
        targetInfo: { type: "iframe", targetId: "hidden-f", url: "https://ad.test/pixel?x=1" },
      });
      onEvent.fire({ tabId: 4 }, "Target.attachedToTarget", {
        sessionId: "visible-s",
        targetInfo: { type: "iframe", targetId: "visible-f", url: "https://visible.test/widget" },
      });
      const promise = cdp.getFrameDocuments(4, undefined, {
        includeOwners: false,
        childReadTimeoutMs: 1_500,
        hiddenGapUrls: new Set(["https://ad.test/pixel"]),
        skipQuietWaitWhenIdle: true,
      });
      await vi.advanceTimersByTimeAsync(2_600);
      const graph = await promise;
      expect(graph.frames.map((f) => f.frameId)).toEqual(["main", "visible-f"]);
      expect(graph.unavailableFrames?.map((f) => f.frameId)).toEqual(["hidden-f"]);
    } finally {
      vi.useRealTimers();
      cdp.dispose();
    }
  });

  it("migrates session ownership and background execution leases across replaceTab and evicts the removed tab", async () => {
    const { api } = fakeApi();
    const cdp = new ChromiumCdp(api);
    try {
      cdp.trackSessionTab("sess-replace", 71);
      await cdp.acquireBackgroundExecution("sess-replace", 71);
      expect(cdp.ownsBackgroundExecution("sess-replace", 71)).toBe(true);

      await cdp.replaceTab(72, 71);
      expect(cdp.isAttached(71)).toBe(false);
      expect(cdp.ownsBackgroundExecution("sess-replace", 71)).toBe(false);
      expect(cdp.ownsBackgroundExecution("sess-replace", 72)).toBe(true);

      // Subsequent session teardown detaches the replacement tab cleanly.
      await cdp.ensureAttached(72);
      expect(cdp.isAttached(72)).toBe(true);
      await cdp.detachSession("sess-replace");
      expect(cdp.isAttached(72)).toBe(false);
      expect(cdp.ownsBackgroundExecution("sess-replace", 72)).toBe(false);
    } finally {
      await cdp.detachAll();
      cdp.dispose();
    }
  });
});

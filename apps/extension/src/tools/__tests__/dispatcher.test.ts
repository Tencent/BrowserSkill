import { afterEach, describe, expect, it, vi } from "vitest";
import { type CdpDebuggerApi, ChromiumCdp } from "@/browser-driver/chromium-cdp";
import { CooperationController } from "@/cooperation/controller";
import { INTERACTION_STORAGE_KEY, InteractionPreferenceStore } from "@/lib/interaction-preferences";
import { OVERLAY_AUTOMATION_BYPASS } from "@/lib/overlay-bridge";
import { SessionManager } from "@/session-manager/manager";
import type { ConnectionStateHandler, FrameHandler, Transport } from "@/transport/transport";
import type {
  ConnectionState,
  ConsoleResult,
  PendingJavaScriptDialog,
  ProtocolFrame,
  RequestFrame,
} from "@/transport/types";
import { ToolDispatcher } from "../dispatcher";
import {
  hasActiveRecording,
  resetBrowserObservationForTests,
  setBrowserObservationAttachForTests,
} from "../record";
import { type CdpRunnerStubOverrides, createStubCdpRunner } from "../shared";

type TestDispatcherCdp = NonNullable<ConstructorParameters<typeof ToolDispatcher>[0]["cdp"]>;

function stubDispatcherCdp<T extends Record<string, unknown>>(overrides: T): TestDispatcherCdp & T {
  return createStubCdpRunner(
    overrides as unknown as CdpRunnerStubOverrides,
  ) as unknown as TestDispatcherCdp & T;
}

function fakeTransport() {
  const handlers = new Set<FrameHandler>();
  const stateHandlers = new Set<ConnectionStateHandler>();
  const sent: ProtocolFrame[] = [];
  const t: Transport = {
    state: "connected" as ConnectionState,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    send: (msg) => sent.push(msg),
    onMessage: (h) => {
      handlers.add(h);
      return { dispose: () => handlers.delete(h) };
    },
    onConnectionStateChange: (h) => {
      stateHandlers.add(h);
      return { dispose: () => stateHandlers.delete(h) };
    },
  };
  return {
    transport: t,
    sent,
    deliver(frame: ProtocolFrame) {
      for (const h of handlers) h(frame);
    },
  };
}

function makeRequest(method: string, params: unknown): RequestFrame {
  return { id: "r-1", method, params };
}

function makeRecordTestCdp(tabId: number): TestDispatcherCdp {
  type EventListener = (
    source: { tabId: number; targetKey: string; isRootTarget: boolean },
    method: string,
    params: unknown,
  ) => void;
  const listeners: EventListener[] = [];
  return stubDispatcherCdp({
    send: vi.fn(async (_tabId: number, method: string) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-1", loaderId: "loader-before" } } };
      }
      if (method === "Page.navigate") {
        for (const listener of [...listeners]) {
          listener({ tabId, targetKey: "root", isRootTarget: true }, "Page.lifecycleEvent", {
            name: "load",
            frameId: "frame-1",
            loaderId: "loader-after",
          });
        }
        return { frameId: "frame-1", loaderId: "loader-after" };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { idleMs: 10_000, readyState: "complete" } } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    }),
    trackSessionTab: vi.fn(),
    detachSession: vi.fn(async () => {}),
    releaseSessionTab: vi.fn(async () => {}),
    onEvent: (_tabId: number, handler: EventListener) => {
      listeners.push(handler);
      return {
        dispose: () => {
          const idx = listeners.indexOf(handler);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      };
    },
  });
}

describe("ToolDispatcher", () => {
  it.each([
    false,
    true,
  ])("handles modal control without renderer preparation, held=%s", async (held) => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 42, initialTabIds: [7] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(),
      },
    });
    await sessions.start("owner");
    vi.stubGlobal("chrome", { tabs: { get: vi.fn(async () => ({ id: 7, windowId: 42 })) } });
    const dialog: PendingJavaScriptDialog = {
      id: "dlg",
      tab_id: 7,
      type: "prompt",
      message: "Name",
      sequence: 1,
      decision_deadline: 60000,
    };
    const cdp = stubDispatcherCdp({
      send: vi.fn(() => {
        throw new Error("Renderer blocked");
      }),
      pendingDialogs: () => [dialog],
      resolveDialog: vi.fn(async () => ({ ...dialog, handled: "accepted" as const })),
    });
    const debug = {
      before: vi.fn(() => {
        throw new Error("Screenshot blocked");
      }),
      after: vi.fn(),
      dispose: vi.fn(),
    };
    const cooperation = new CooperationController({
      sessions,
      changed: () => {},
      readFrames: async () => {
        throw new Error("Renderer blocked");
      },
      resumeFrames: async () => {},
    });
    cooperation.startSession("owner");
    if (held) await cooperation.control(7, cooperation.view(7)!.revision, "hold");
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      cooperation,
      debug: debug as never,
    });
    dispatcher.start();
    deliver(
      makeRequest("tool.dialog_accept", {
        session_id: "owner",
        dialog_id: "dlg",
        text: "Agent input",
      }),
    );
    await vi.waitFor(() =>
      expect(sent.some((frame) => "id" in frame && frame.id === "r-1")).toBe(true),
    );
    if (held) {
      expect(sent).toContainEqual(
        expect.objectContaining({
          error: expect.objectContaining({
            code: "permission_denied",
            data: expect.objectContaining({ reason: "control_authority_required" }),
          }),
        }),
      );
      expect(cdp.resolveDialog).not.toHaveBeenCalled();
    } else {
      expect(sent).toContainEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            dialog: expect.objectContaining({ handled: "accepted" }),
          }),
        }),
      );
      expect(cdp.resolveDialog).toHaveBeenCalledWith("dlg", true, "Agent input", {
        signal: expect.any(AbortSignal),
        onDispatch: expect.any(Function),
      });
    }
    expect(cdp.send).not.toHaveBeenCalled();
    expect(debug.before).not.toHaveBeenCalled();
    dispatcher.stop();
  });

  it("reports an asynchronous modal before dispatching an ordinary renderer action", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 42, initialTabIds: [7] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(),
      },
    });
    await sessions.start("owner");
    const cdp = stubDispatcherCdp({
      send: vi.fn(),
      pendingDialogs: () => [{ id: "async-dialog", tab_id: 7 } as PendingJavaScriptDialog],
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    deliver(makeRequest("tool.evaluate", { session_id: "owner", expression: "dangerousAction()" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      error: {
        code: "dialog_pending",
        data: { dispatched: false, dialog: { id: "async-dialog" } },
      },
    });
    expect(cdp.send).not.toHaveBeenCalled();
    dispatcher.stop();
  });

  it("marks a request refused behind a settling operation as retryable", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 42, initialTabIds: [7] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(),
      },
    });
    await sessions.start("owner");
    const cdp = stubDispatcherCdp({
      send: vi.fn(),
      pendingDialogs: () => [],
    }) as TestDispatcherCdp;
    // The first operation (for example a cancelled screenshot) has not settled.
    const debug = { before: vi.fn(() => new Promise(() => {})), after: vi.fn(), dispose: vi.fn() };
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp, debug: debug as never });
    dispatcher.start();
    deliver({
      id: "capture",
      method: "tool.screenshot",
      operation_id: "op-1",
      params: { session_id: "owner" },
    });
    await vi.waitFor(() => expect(debug.before).toHaveBeenCalled());
    deliver({
      id: "sync",
      method: "tool.cooperate",
      operation_id: "op-2",
      params: { session_id: "owner", action: "sync" },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      id: "sync",
      error: {
        code: "cdp_failed",
        message: "Previous operation is still settling; this action was not dispatched",
        data: {
          dispatched: false,
          reason: "operation_settling",
          retryable: true,
          retry_after_ms: 1000,
          settling_method: "tool.screenshot",
        },
      },
    });
    expect(cdp.send).not.toHaveBeenCalled();
    dispatcher.stop();
  });

  it("allows tool.session_stop to abort a settling operation and complete instead of returning operation_settling", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 10),
      },
    });
    await sessions.start("owner");
    const cdp = stubDispatcherCdp({
      detachSession: vi.fn(async () => {}),
    });
    let captureAborted = false;
    const debug = {
      before: vi.fn(
        async (_req: unknown, signal: AbortSignal) =>
          new Promise<undefined>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              captureAborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      ),
      after: vi.fn(),
      sync: vi.fn(),
      releaseSession: vi.fn(),
      dispose: vi.fn(),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      debug: debug as never,
    });
    dispatcher.start();

    deliver({
      id: "stuck-op",
      method: "tool.screenshot",
      operation_id: "op-stuck",
      params: { session_id: "owner" },
    });
    await vi.waitFor(() => expect(debug.before).toHaveBeenCalled());

    deliver({
      id: "stop-op",
      method: "tool.session_stop",
      operation_id: "op-stop",
      params: { session_id: "owner" },
    });
    await vi.waitFor(() => expect(sent.some((m) => "id" in m && m.id === "stop-op")).toBe(true));
    const stopReply = sent.find((m) => "id" in m && m.id === "stop-op")!;
    expect(stopReply).toEqual({ id: "stop-op", result: {} });
    expect(captureAborted).toBe(true);
    expect(sessions.has("owner")).toBe(false);
    dispatcher.stop();
  });

  afterEach(() => {
    resetBrowserObservationForTests();
    vi.unstubAllGlobals();
  });

  it.each([
    "tool.snapshot",
    "tool.evaluate",
    "tool.get_html",
    "tool.console",
  ])("annotates Chrome extension-access failures from %s", async (method) => {
    const tab = { id: 7, windowId: 4242, active: true, url: "https://example.test" };
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(),
      },
    });
    await sessions.start("test");
    const error = new Error("Cannot access a chrome-extension:// URL of different extension");
    const cdp = stubDispatcherCdp({
      send: vi.fn().mockRejectedValue(error),
      ensureConsoleCapture: vi.fn().mockRejectedValue(error),
      consoleEntriesSince: vi.fn(),
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    deliver(
      makeRequest(
        method,
        method === "tool.evaluate"
          ? { session_id: "test", expression: "document.title" }
          : { session_id: "test" },
      ),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      error: {
        code: "cdp_failed",
        data: { reason: "cdp_extension_access_denied" },
      },
    });
    dispatcher.stop();
  });

  it.each([
    "tool.upload",
    "tool.download",
  ])("rejects %s for remote sessions before file handling", async (method) => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      remote: () => true,
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("remote");
    const cdp = stubDispatcherCdp({ send: vi.fn() });
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    deliver(makeRequest(method, { session_id: "remote" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(cdp.send).not.toHaveBeenCalled();
    dispatcher.stop();
  });

  it("uses the configured recording runtime for start and stop", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    const tab = {
      id: 7,
      windowId: 4242,
      active: true,
      status: "complete",
      url: "https://example.com/start",
    } as chrome.tabs.Tab;
    const frameCoordinator = {
      begin: vi.fn(),
      armTab: vi.fn(async () => true),
      sourceFor: vi.fn(() => null),
      stop: vi.fn(async () => true),
      cleanup: vi.fn(async () => {}),
      cancel: vi.fn(),
    };
    const sendToTab = vi.fn(async () => ({ ok: true }));
    setBrowserObservationAttachForTests(
      () => () => {},
      () => () => {},
    );
    const cdp = makeRecordTestCdp(7);
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      recording: {
        tabsApi: {
          get: vi.fn(async () => tab),
          query: vi.fn(async () => [tab]),
        },
        frameCoordinator,
        sendToTab,
      },
    });
    dispatcher.start();

    deliver(
      makeRequest("tool.record_start", {
        session_id: "aa11",
        url: "https://example.com/start",
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({ result: { tab_id: 7, recording: true } });
    expect(frameCoordinator.begin).toHaveBeenCalledOnce();
    expect(frameCoordinator.armTab).toHaveBeenCalledWith(expect.any(String), 7);

    deliver({ id: "r-2", method: "tool.record_stop", params: { session_id: "aa11" } });
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    expect(frameCoordinator.stop).toHaveBeenCalledOnce();
    expect(frameCoordinator.cleanup).toHaveBeenCalledOnce();
    expect(sent[1]).toMatchObject({ id: "r-2", result: { trace: { steps: [] } } });
  });

  it("routes tool.session_start to the SessionManager and replies with the window id", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa11" }));
    await flushMicrotasks();
    expect(sessions.has("aa11")).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      id: "r-1",
      result: {
        agent_window_id: 4242,
        interaction: { borrow_confirmation: "always", request_help: "enabled" },
      },
    });
  });

  it("forwards an unfocused session start to the Agent Window", async () => {
    const { transport, deliver } = fakeTransport();
    const create = vi.fn(async () => ({ windowId: 4242, initialTabIds: [] }));
    const sessions = new SessionManager({
      agentWindow: {
        create,
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa11", focused: false }));
    await flushMicrotasks();

    expect(create).toHaveBeenCalledWith("about:blank", {
      focused: false,
      excludeWindowIds: expect.any(Set),
    });
  });

  it("starts an incognito session through the normal dispatcher", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const create = vi.fn(async () => ({ windowId: 4242, initialTabIds: [1], incognito: true }));
    const sessions = new SessionManager({
      agentWindow: { create, remove: vi.fn(), ensureActiveTab: vi.fn(async () => 1) },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();
    deliver(makeRequest("tool.session_start", { session_id: "private", incognito: true }));
    await flushMicrotasks();
    expect(create).toHaveBeenCalledWith("about:blank", {
      incognito: true,
      excludeWindowIds: expect.any(Set),
    });
    expect(sessions.get("private")?.incognito).toBe(true);
    expect(sent[0]).toMatchObject({ result: { agent_window_id: 4242 } });
    dispatcher.stop();
  });

  it.each([
    "true",
    1,
    null,
  ])("rejects invalid incognito input %s before creating a window", async (incognito) => {
    const { transport, sent, deliver } = fakeTransport();
    const create = vi.fn();
    const sessions = new SessionManager({
      agentWindow: { create, remove: vi.fn(), ensureActiveTab: vi.fn() },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();
    deliver(makeRequest("tool.session_start", { session_id: "private", incognito }));
    await flushMicrotasks();
    expect(sent[0]).toMatchObject({
      error: { code: "invalid_params", message: "tool.session_start: /incognito must be boolean" },
    });
    expect(create).not.toHaveBeenCalled();
    dispatcher.stop();
  });

  it.each([
    false,
    true,
  ])("stops the session and releases cooperation with Chrome available: %s", async (chromeAvailable) => {
    vi.stubGlobal(
      "chrome",
      chromeAvailable
        ? { tabs: { remove: vi.fn(async () => {}), query: vi.fn(async () => []) } }
        : undefined,
    );
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    await sessions.start("aa11");
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    cooperation.startSession("aa11");
    expect(cooperation.hasSession("aa11")).toBe(true);
    const release = vi.spyOn(cooperation, "release");
    const dispatcher = new ToolDispatcher({ transport, sessions, cooperation });
    dispatcher.start();

    deliver(makeRequest("tool.session_stop", { session_id: "aa11" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sessions.has("aa11")).toBe(false);
    expect(release).toHaveBeenCalledExactlyOnceWith("aa11");
    expect(cooperation.hasSession("aa11")).toBe(false);
    expect(cooperation.enabled(7)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ id: "r-1", result: {} });
    dispatcher.stop();
  });

  it.each([
    "not_found",
    "permission_denied",
    "timeout",
    "unsupported",
    "cdp_failed",
  ] as const)("preserves video %s errors and their diagnostic data", async (code) => {
    const { transport, sent, deliver } = fakeTransport();
    const error = { code, message: "original failure", data: { phase: "video" } };
    const video = {
      rpc: vi.fn(async () => {
        throw error;
      }),
    } as unknown as NonNullable<ConstructorParameters<typeof ToolDispatcher>[0]["video"]>;
    const dispatcher = new ToolDispatcher({ transport, sessions: new SessionManager(), video });
    dispatcher.start();
    try {
      deliver(
        makeRequest("tool.video", {
          action: "status",
          browser: "chrome",
          recording_id: "video",
          capability: "test",
        }),
      );
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({ id: "r-1", error });
    } finally {
      dispatcher.stop();
    }
  });

  it("still cleans up a task when video finalization fails", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("video-task");
    const video = {
      stopSession: vi.fn(async () => {
        throw new Error("encoder unavailable");
      }),
    } as unknown as NonNullable<ConstructorParameters<typeof ToolDispatcher>[0]["video"]>;
    const dispatcher = new ToolDispatcher({ transport, sessions, video });
    dispatcher.start();
    try {
      deliver(makeRequest("tool.session_stop", { session_id: "video-task" }));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sessions.has("video-task")).toBe(false);
      expect(sent[0]).toEqual({ id: "r-1", result: {} });
    } finally {
      dispatcher.stop();
    }
  });

  it("uses the persistent background lease before dispatching a click", async () => {
    const tab = { id: 7, windowId: 4242, active: true, url: "https://example.test" };
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.refStore.set("e1", 12, { tabId: 7 });
    const { transport, sent, deliver } = fakeTransport();
    const commands: string[] = [];
    let leased = false;
    let visibility = "visible";
    let visibilityReads = 0;
    const cdp = stubDispatcherCdp({
      acquireBackgroundExecution: vi.fn(async (sessionId: string, tabId: number) => {
        expect([sessionId, tabId]).toEqual(["aa11", 7]);
        commands.push("acquire");
        leased = true;
      }),
      ownsBackgroundExecution: vi.fn((sessionId: string, tabId: number) => {
        expect([sessionId, tabId]).toEqual(["aa11", 7]);
        commands.push("owns");
        return leased;
      }),
      trackSessionTab: vi.fn(),
      send: vi.fn(async (_tabId: number, method: string, params?: object) => {
        commands.push(method);
        if (
          method === "Runtime.evaluate" &&
          (params as { expression?: string })?.expression === "document.visibilityState"
        ) {
          visibilityReads++;
          return { result: { value: visibility } };
        }
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 40, 0, 40, 20, 0, 20]] };
        if (method === "DOM.getBoxModel")
          return { model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } };
        if (method === "Page.getLayoutMetrics")
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
        if (method === "Runtime.evaluate")
          return {
            result: {
              value: { overlayHostPresent: false, overlayHostConnected: false },
            },
          };
        if (method === "Input.dispatchMouseEvent") return {};
        throw new Error(`unexpected CDP call ${method}`);
      }),
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();

    deliver(makeRequest("tool.click", { session_id: "aa11", ref: "e1" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({ result: { tab_id: 7, used_ref: "e1", x: 20, y: 10 } });
    expect(cdp.acquireBackgroundExecution).toHaveBeenCalledOnce();
    expect(cdp.ownsBackgroundExecution).toHaveBeenCalledWith("aa11", 7);
    const acquireIndex = commands.indexOf("acquire");
    const ownsIndex = commands.indexOf("owns");
    expect(acquireIndex).toBeGreaterThanOrEqual(0);
    expect(ownsIndex).toBeGreaterThanOrEqual(0);
    expect(acquireIndex).toBeLessThan(ownsIndex);
    expect(visibilityReads).toBe(1);
    expect(commands).not.toContain("Emulation.setFocusEmulationEnabled");
    expect(commands).not.toContain("Page.captureScreenshot");
    expect(
      vi.mocked(cdp.send).mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(3);

    visibility = "hidden";
    deliver(makeRequest("tool.click", { session_id: "aa11", ref: "e1" }));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      error: { code: "cdp_failed", data: { reason: "input_not_ready", effect_state: "none" } },
    });
    expect(visibilityReads).toBe(2);
    expect(commands).not.toContain("Emulation.setFocusEmulationEnabled");
    expect(
      vi.mocked(cdp.send).mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(3);

    visibility = "visible";
    deliver(makeRequest("tool.click", { session_id: "aa11", ref: "e1" }));
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toMatchObject({ result: { tab_id: 7, used_ref: "e1" } });
    expect(visibilityReads).toBe(3);
    expect(commands).not.toContain("Emulation.setFocusEmulationEnabled");
    expect(
      vi.mocked(cdp.send).mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(6);
    dispatcher.stop();
  });

  it("recovers a leased click after Chrome drops the applied focus override", async () => {
    const tab = { id: 7, windowId: 4242, active: false, url: "https://example.test" };
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.refStore.set("e1", 12, { tabId: 7 });
    // Chrome's actual override, independent of BackgroundExecution's applied-state cache.
    let emulated = false;
    const toggles: boolean[] = [];
    let pointerEvents = 0;
    const chromeEvent = {
      addListener: () => {},
      removeListener: () => {},
    } as unknown as CdpDebuggerApi["onEvent"];
    const api: CdpDebuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_target, method, params) => {
        const p = (params ?? {}) as { enabled?: boolean; expression?: string };
        if (method === "Emulation.setFocusEmulationEnabled") {
          emulated = p.enabled === true;
          toggles.push(emulated);
          return {};
        }
        if (method === "Runtime.evaluate" && p.expression === "document.visibilityState")
          return { result: { value: emulated ? "visible" : "hidden" } };
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main", loaderId: "loader" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
        // Animation frames run only while the page is visible.
        if (method === "Runtime.evaluate" && p.expression?.includes("requestAnimationFrame"))
          return { result: { value: emulated } };
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 40, 0, 40, 20, 0, 20]] };
        if (method === "DOM.getBoxModel")
          return { model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } };
        if (method === "Page.getLayoutMetrics")
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
        if (method === "Runtime.evaluate")
          return {
            result: { value: { overlayHostPresent: false, overlayHostConnected: false } },
          };
        if (method === "Input.dispatchMouseEvent") {
          if (!emulated) throw new Error("input sent to a hidden page");
          pointerEvents++;
        }
        return {};
      }),
      onEvent: chromeEvent,
      onDetach: chromeEvent as unknown as CdpDebuggerApi["onDetach"],
    };
    const cdp = new ChromiumCdp(api);
    const { transport, sent, deliver } = fakeTransport();
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    const click = async (count: number) => {
      deliver(makeRequest("tool.click", { session_id: "aa11", ref: "e1" }));
      await vi.waitFor(() => expect(sent).toHaveLength(count));
      return sent[count - 1];
    };
    try {
      expect(await click(1)).toMatchObject({ result: { tab_id: 7, used_ref: "e1" } });
      expect(toggles).toEqual([true]);
      expect(pointerEvents).toBe(3);

      // Turned off outside the cache, e.g. from the service worker.
      emulated = false;
      expect(await click(2)).toMatchObject({ result: { tab_id: 7, used_ref: "e1" } });
      expect(toggles).toEqual([true, true]);
      expect(pointerEvents).toBe(6);
      expect(emulated).toBe(true);
      expect(cdp.ownsBackgroundExecution("aa11", 7)).toBe(true);
      expect(
        vi
          .mocked(api.sendCommand)
          .mock.calls.some(([, method]) => method === "Page.captureScreenshot"),
      ).toBe(false);

      // The restored override stays with the lease for the next tool.
      expect(await click(3)).toMatchObject({ result: { tab_id: 7, used_ref: "e1" } });
      expect(toggles).toEqual([true, true]);
      expect(pointerEvents).toBe(9);
    } finally {
      dispatcher.stop();
      cdp.dispose();
    }
  });

  it("wires the production tab APIs into tool.session_stop so a surviving user tab releases the window", async () => {
    // Regression guard for the deps that session_stop reads directly: when
    // `tabManagement.tabs` / `tabsQuery` are not injected by the dispatcher,
    // the agent-tab cleanup and the release decision silently no-op and the
    // Agent Window is closed even though a user tab is still open (issue #57).
    const removeTab = vi.fn(async () => {});
    const closeWindow = vi.fn(async () => {});
    // After cleanup the window still holds one tab (id 99) that is neither
    // the home tab nor an agent-created tab — i.e. a genuine user tab.
    vi.stubGlobal("chrome", {
      tabs: {
        remove: removeTab,
        query: vi.fn(async () => [{ id: 99, windowId: 4242, active: true }]),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: closeWindow,
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    // Register the exact tab id returned by the agent's creation path.
    sessions.get("aa11")?.agentCreatedTabs.add(7);

    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_stop", { session_id: "aa11" }));
    await flushMicrotasks();

    // The agent tab is closed through the real chrome.tabs surface...
    expect(removeTab).toHaveBeenCalledWith(7);
    // ...and the window is released rather than closed, so the user's tab survives.
    expect(closeWindow).not.toHaveBeenCalled();
    expect(sessions.has("aa11")).toBe(false);
    await vi.waitFor(() =>
      expect(sent[0]).toEqual({ id: "r-1", result: { window_released: true } }),
    );
  });

  it("routes tool.console through the CDP console buffer", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        query: vi.fn(async () => [{ id: 7, windowId: 4242, active: true }]),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    const cdp = {
      send: vi.fn(),
      detachSession: vi.fn(async () => {}),
      ensureConsoleCapture: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      consoleEntriesSince: vi.fn(
        () =>
          ({
            tab_id: 7,
            entries: [
              { sequence: 1, kind: "console", level: "log", text: "hello", truncated: false },
            ],
            next_since: 1,
            truncated: false,
          }) satisfies ConsoleResult,
      ),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    dispatcher.start();

    deliver(makeRequest("tool.console", { session_id: "aa11" }));
    await flushMicrotasks();

    expect(cdp.ensureConsoleCapture).toHaveBeenCalledWith(7, expect.any(AbortSignal));
    expect(sent[0]).toEqual({
      id: "r-1",
      result: {
        tab_id: 7,
        entries: [{ sequence: 1, kind: "console", level: "log", text: "hello", truncated: false }],
        next_since: 1,
        truncated: false,
      },
    });
  });

  it("leaves overlay state alone for an unobstructed upload trigger click", async () => {
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => ({ id: 7, windowId: 4242, active: true })),
        query: vi.fn(async () => [{ id: 7, windowId: 4242, active: true }]),
        sendMessage,
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.refStore.set("e1", 123, { tabId: 7 });
    const send = vi.fn(async <T>(_tabId: number, method: string, params?: object) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } } as T;
      }
      if (method === "DOM.getContentQuads") {
        return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] } as T;
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "trigger-object" } } as T;
      }
      if (method === "DOM.describeNode") return { node: { backendNodeId: 456 } } as T;
      if (method === "Runtime.callFunctionOn") {
        const declaration = (params as { functionDeclaration?: string }).functionDeclaration ?? "";
        if (declaration.includes("count: state.inputs.length")) {
          return { result: { value: { count: 1, multiple: false } } } as T;
        }
        if (declaration.includes("inputs[0]")) {
          return { result: { objectId: "input-object" } } as T;
        }
        return { result: { value: true } } as T;
      }
      if (method === "Runtime.evaluate") {
        const expression = (params as { expression?: string }).expression ?? "";
        if (expression === "document.visibilityState") return { result: { value: "visible" } } as T;
        if (expression.includes('return "absent"')) {
          return { result: { value: "clear" } } as T;
        }
        if (expression.includes("count:")) {
          return { result: { value: { count: 1, multiple: false } } } as T;
        }
        if (expression.includes("?.inputs[0]")) {
          return { result: { objectId: "input-object" } } as T;
        }
        return { result: { value: true } } as T;
      }
      return {} as T;
    });
    const cdp = {
      send,
      detachSession: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    dispatcher.start();

    deliver(
      makeRequest("tool.upload", {
        session_id: "aa11",
        ref: "@e1",
        files: [{ transfer_id: "tr_1", name: "test.png", staged_path: "/stage/test.png" }],
      }),
    );
    await flushMicrotasks();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({ result: { tab_id: 7, file_names: ["test.png"] } });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("detaches CDP state before stopping a session", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    const cdp = {
      send: vi.fn(),
      detachSession: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    dispatcher.start();

    deliver(makeRequest("tool.session_stop", { session_id: "aa11" }));
    await flushMicrotasks();
    expect(cdp.detachSession).toHaveBeenCalledWith("aa11");
    expect(sessions.has("aa11")).toBe(false);
    expect(sent[0]).toEqual({ id: "r-1", result: {} });
  });

  it("forwards daemon cancellation into an in-flight session stop", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const remove = vi.fn(async () => {});
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [7] })),
        remove,
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    let finishDetach: () => void = () => {};
    const detach = new Promise<void>((resolve) => {
      finishDetach = resolve;
    });
    const cdp = {
      send: vi.fn(),
      detachSession: vi.fn(() => detach),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    cooperation.startSession("aa11");
    const release = vi.spyOn(cooperation, "release");
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
      cooperation,
    });
    dispatcher.start();

    deliver(makeRequest("tool.session_stop", { session_id: "aa11" }));
    await vi.waitFor(() => expect(cdp.detachSession).toHaveBeenCalledWith("aa11"));
    deliver({ id: "cancel-stop", method: "cancel", params: { rpc_id: "r-1" } });
    await flushMicrotasks();
    finishDetach();
    await flushMicrotasks();

    expect(sent).toContainEqual({ id: "cancel-stop", result: { cancelled: true } });
    expect(sent).toContainEqual({
      id: "r-1",
      error: expect.objectContaining({ code: "cancelled" }),
    });
    expect(sessions.has("aa11")).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(cooperation.hasSession("aa11")).toBe(true);
    expect(cooperation.enabled(7)).toBe(true);
  });

  it("returns not_found when stopping an unknown session", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_stop", { session_id: "zzzz" }));
    await flushMicrotasks();
    expect(sent[0]).toMatchObject({
      id: "r-1",
      error: { code: "not_found" },
    });
  });

  it("returns unknown_method for unimplemented methods", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();
    // M9 wired `tool.evaluate` and `tool.wait_for_navigation`; pick a
    // canary that still lives outside the extension (daemon-side
    // `tool.wait_ms` cannot reach this dispatcher in production, but
    // routing it here lets us keep catching regressions in the
    // default branch).
    deliver(makeRequest("tool.wait_ms", { duration_ms: 10 }));
    await flushMicrotasks();
    expect(sent[0]).toMatchObject({
      id: "r-1",
      error: { code: "unknown_method" },
    });
  });

  it("skips externalRequestMethods so enhance bridge RPCs do not race with unknown_method", async () => {
    const { FIREFOX_ENHANCE_BRIDGE_METHODS } = await import("@/lib/firefox-enhance-bridge");
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      externalRequestMethods: FIREFOX_ENHANCE_BRIDGE_METHODS,
    });
    dispatcher.start();
    deliver(
      makeRequest("enhance.probe_window", {
        session_id: "s-1",
        action: "open",
        url: "about:blank#bsk-probe-test",
      }),
    );
    deliver(makeRequest("enhance.prepare", { enhance_id: "e-1" }));
    await flushMicrotasks();
    expect(sent).toHaveLength(0);
  });

  it("ignores non-request frames", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();
    deliver({ id: "ignore", result: { ok: true } });
    deliver({ event: "browser.connected", payload: {} });
    await flushMicrotasks();
    expect(sent).toEqual([]);
  });

  it("stop() detaches the message handler", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();
    dispatcher.stop();
    deliver(makeRequest("tool.session_start", { session_id: "aa11" }));
    await flushMicrotasks();
    expect(sent).toEqual([]);
  });

  it("invokes onSessionsChanged after session.start and session.stop", async () => {
    const { transport, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const onSessionsChanged = vi.fn();
    const dispatcher = new ToolDispatcher({ transport, sessions, onSessionsChanged });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa11" }));
    await flushMicrotasks();
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);

    deliver({ ...makeRequest("tool.session_stop", { session_id: "aa11" }), id: "r-2" });
    await flushMicrotasks();
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
  });

  it.each([
    "focus",
    "blur",
    "scroll_to",
    "wheel",
  ] as const)("routes %s with hover cleanup and cooperative cancellation", async (action) => {
    const tab = { id: 7, windowId: 4242, active: true };
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 4242, initialTabIds: [] }),
        remove: async () => {},
        ensureActiveTab: async () => 7,
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.refStore.set("e1", 12, { tabId: 7 });
    const { transport, sent, deliver } = fakeTransport();
    const onBrowserControlResumed = vi.fn();
    let resolveNode: ((value: object) => void) | undefined;
    const cdp = stubDispatcherCdp({
      send: vi.fn(async (_tabId: number, method: string) => {
        if (method === "Runtime.evaluate") return { result: { value: "visible" } };
        if (method === "DOM.resolveNode")
          return new Promise((resolve) => {
            resolveNode = resolve;
          });
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 100, 0, 100, 100, 0, 100]] };
        if (method === "Page.getLayoutMetrics")
          return { cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === "Runtime.callFunctionOn") return { result: { value: true } };
        return {};
      }),
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp, onBrowserControlResumed });
    const hover = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: object) => void;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
    };
    hover.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await hover.setHoverBypass("aa11", 7, true);
    dispatcher.start();
    deliver(
      makeRequest(`tool.${action}`, {
        session_id: "aa11",
        ref: "e1",
        ...(action === "wheel" ? { delta_y: 120 } : {}),
      }),
    );
    await vi.waitFor(() => expect(resolveNode).toBeDefined());
    expect(onBrowserControlResumed).toHaveBeenCalledWith("aa11");
    deliver({ id: "cancel-focus", method: "cancel", params: { rpc_id: "r-1" } });
    resolveNode!({ object: { objectId: "focus-target" } });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toContainEqual({ id: "cancel-focus", result: { cancelled: true } });
    expect(sent).toContainEqual({
      id: "r-1",
      error: expect.objectContaining({ code: "cancelled" }),
    });
    expect(cdp.send).not.toHaveBeenCalledWith(7, "DOM.focus", expect.anything());
    expect(cdp.send).not.toHaveBeenCalledWith(7, "Runtime.callFunctionOn", expect.anything());
    if (action === "scroll_to" || action === "wheel") {
      expect(cdp.send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", {
        objectGroup: expect.any(String),
      });
    } else {
      expect(cdp.send).toHaveBeenCalledWith(7, "Runtime.releaseObject", {
        objectId: "focus-target",
      });
    }
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
    if (action === "wheel") {
      expect(cdp.send).toHaveBeenCalledWith(7, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 10,
        y: 20,
      });
      expect(cdp.send).not.toHaveBeenCalledWith(
        7,
        "Input.dispatchMouseEvent",
        expect.objectContaining({ type: "mouseWheel" }),
      );
    }
    expect(dispatcher.inflightAbortControllers.size).toBe(0);
    dispatcher.stop();
  });

  it("invokes onBrowserControlResumed for browser-control tools but not passive reads", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        create: vi.fn(async (props: chrome.tabs.CreateProperties) => ({
          id: 7,
          windowId: props.windowId,
          url: props.url,
          active: props.active,
        })),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => ({
          id,
          windowId: 1,
          url: "https://example.test/",
          active: props.active ?? true,
        })),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const onBrowserControlResumed = vi.fn();
    const onAgentTabClaimed = vi.fn();
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      onBrowserControlResumed,
      onAgentTabClaimed,
    });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa11" }));
    await flushMicrotasks();
    sent.length = 0;

    deliver({ ...makeRequest("tool.snapshot", { session_id: "aa11" }), id: "r-passive" });
    await flushMicrotasks();
    expect(onBrowserControlResumed).not.toHaveBeenCalled();

    deliver({
      ...makeRequest("tool.tab_create", { session_id: "aa11", url: "https://example.test/" }),
      id: "r-control",
    });
    await flushMicrotasks();
    expect(onBrowserControlResumed).toHaveBeenCalledWith("aa11");
    expect(onAgentTabClaimed).toHaveBeenCalledWith(7, 1);
  });

  it("reasserts remembered hover before follow-up work and releases only after actions", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const order: string[] = [];
    const cdp = {
      send: vi.fn(async <T>() => {
        order.push("hover");
        return {} as T;
      }),
      detachSession: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });

    (
      dispatcher as unknown as { rememberHover: (sessionId: string, result: unknown) => unknown }
    ).rememberHover("aa11", {
      tab_id: 7,
      x: 10,
      y: 20,
    });
    const helpers = dispatcher as unknown as {
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
        options?: { releaseAfter?: boolean },
      ) => Promise<T>;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
    };

    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async () => {
      order.push("observe");
      return {};
    });
    expect(order).toEqual(["hover", "observe"]);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );

    await helpers.setHoverBypass("aa11", 7, true);
    await helpers.withHoverReassert(
      { session_id: "aa11", tab_id: 7 },
      async () => {
        order.push("click");
        return {};
      },
      { releaseAfter: true },
    );

    expect(cdp.send).toHaveBeenLastCalledWith(7, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 10,
      y: 20,
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
  });

  it("does not reassert or disable hover latches from another session", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
        options?: { releaseAfter?: boolean },
      ) => Promise<T>;
      releaseHoverLatch: (sessionId?: string, tabId?: number) => Promise<void>;
    };

    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await helpers.setHoverBypass("aa11", 7, true);

    await helpers.withHoverReassert({ session_id: "bb22", tab_id: 7 }, async () => ({}), {
      releaseAfter: true,
    });

    expect(cdp.send).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );

    await helpers.releaseHoverLatch("aa11", 7);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
  });

  it.each([
    { tab_id: 7, code: "not_found" },
    { tab_id: undefined, code: "invalid_params" },
  ])("keeps hover when tab_return is rejected with $code", async ({ tab_id, code }) => {
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage,
        get: vi.fn(async () => ({ id: 7, windowId: 100, active: true })),
        query: vi.fn(async () => [{ id: 7, windowId: 100, active: true }]),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      releaseSessionTab: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
      ) => Promise<T>;
    };
    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await helpers.setHoverBypass("aa11", 7, true);
    dispatcher.start();
    deliver(makeRequest("tool.tab_return", { session_id: "aa11", tab_id }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({ error: { code } });
    expect(cdp.releaseSessionTab).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalledWith(7, expect.objectContaining({ enabled: false }), {
      frameId: 0,
    });
    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async () => ({}));
    expect(cdp.send).toHaveBeenCalledExactlyOnceWith(7, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 10,
      y: 20,
    });
    dispatcher.stop();
  });

  it("releases the returned tab's hover before moving it and leaves other tabs alone", async () => {
    const sendMessage = vi.fn(async () => undefined);
    const move = vi.fn(async () => {
      expect(sendMessage).toHaveBeenCalledWith(7, expect.objectContaining({ enabled: false }), {
        frameId: 0,
      });
      return { id: 7, windowId: 200, index: 4 };
    });
    vi.stubGlobal("chrome", {
      tabs: { sendMessage, move, get: vi.fn(async () => ({ id: 7, windowId: 100 })) },
      windows: { get: vi.fn(async () => ({ id: 200 })) },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 4 });
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      releaseSessionTab: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
      ) => Promise<T>;
    };
    for (const [sessionId, tabId] of [
      ["aa11", 7],
      ["aa11", 8],
      ["bb22", 9],
    ] as const) {
      helpers.rememberHover(sessionId, { tab_id: tabId, x: 10, y: 20 });
      await helpers.setHoverBypass(sessionId, tabId, true);
    }
    dispatcher.start();
    deliver(makeRequest("tool.tab_return", { session_id: "aa11", tab_id: 7 }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({ result: { tab_id: 7, returned_to_window_id: 200 } });
    expect(cdp.releaseSessionTab).toHaveBeenCalledExactlyOnceWith("aa11", 7);
    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async () => ({}));
    expect(cdp.send).not.toHaveBeenCalled();
    for (const [sessionId, tabId] of [
      ["aa11", 8],
      ["bb22", 9],
    ] as const) {
      expect(sendMessage).not.toHaveBeenCalledWith(
        tabId,
        expect.objectContaining({ enabled: false }),
        { frameId: 0 },
      );
      await helpers.withHoverReassert({ session_id: sessionId, tab_id: tabId }, async () => ({}));
      expect(cdp.send).toHaveBeenLastCalledWith(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 10,
        y: 20,
      });
    }
    dispatcher.stop();
  });

  it("transfers hover overlay bypass ownership between sessions", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    const helpers = dispatcher as unknown as {
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
    };

    await helpers.setHoverBypass("aa11", 7, true);
    await helpers.setHoverBypass("bb22", 7, true);
    await helpers.setHoverBypass("aa11", 7, false);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );

    await helpers.setHoverBypass("bb22", 7, false);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("limits default-target hover reassertion to the active tab", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        query: vi.fn(async () => [{ id: 9, windowId: 4242, active: true }]),
        get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 4242, active: tabId === 9 })),
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("aa11");
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      ensureNetworkCapture: vi.fn(async () => {}),
      networkEntriesSince: vi.fn(() => ({
        tab_id: 9,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      setDeviceMetricsOverride: vi.fn(async () => {}),
      clearDeviceMetricsOverride: vi.fn(async () => {}),
      setUserAgentOverride: vi.fn(async () => {}),
      setTouchEmulationEnabled: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp(cdp),
    });
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
      ) => Promise<T>;
    };

    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    helpers.rememberHover("aa11", { tab_id: 9, x: 30, y: 40 });

    await helpers.withHoverReassert({ session_id: "aa11" }, async () => ({}));

    expect(cdp.send).toHaveBeenCalledTimes(1);
    expect(cdp.send).toHaveBeenCalledWith(9, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 30,
      y: 40,
    });
  });

  it("releases the current session hover latch before navigation-style work", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
      withHoverReleaseForRequest: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
      ) => Promise<T>;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: () => Promise<T>,
      ) => Promise<T>;
    };
    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await helpers.setHoverBypass("aa11", 7, true);

    await helpers.withHoverReleaseForRequest({ session_id: "aa11", tab_id: 7 }, async () => ({}));
    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async () => ({}));

    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
  });

  it("keeps the remembered hover latch across cooperate sync/status and releases it on enable/wait", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });
    const { transport, deliver, sent } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const coopRun = vi.fn(
      async (req: { method: string }, _cdp: unknown, _sig: unknown, run: () => Promise<unknown>) =>
        req.method === "tool.tab_select" ? run() : { tab_id: 7, context_id: "c1" },
    );
    const send = vi.fn(async () => ({}));
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp({ send: send as never }),
      cooperation: { run: coopRun, enabled: () => false } as never,
    });
    dispatcher.start();
    const helpers = dispatcher as unknown as {
      rememberHover: (sessionId: string, result: unknown) => unknown;
      setHoverBypass: (sessionId: string, tabId: number, enabled: boolean) => Promise<void>;
      withHoverReassert: <T>(
        params: { session_id: string; tab_id?: number },
        work: (hoverActive: boolean) => Promise<T>,
      ) => Promise<T>;
    };

    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await helpers.setHoverBypass("aa11", 7, true);

    deliver(makeRequest("tool.cooperate", { session_id: "aa11", action: "sync" }));
    await flushMicrotasks();
    deliver(makeRequest("tool.cooperate", { session_id: "aa11", action: "status" }));
    await flushMicrotasks();

    expect(sent).toHaveLength(2);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
    // Hover latch is still active after sync/status: follow-up receives hoverActive=true
    // (suppressing unfocused-window tab swap) and reasserts the mouse position.
    let sawHoverActive = false;
    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async (hoverActive) => {
      sawHoverActive = hoverActive;
      return {};
    });
    expect(sawHoverActive).toBe(true);
    expect(send).toHaveBeenCalledWith(7, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 10,
      y: 20,
    });

    send.mockClear();
    deliver(makeRequest("tool.cooperate", { session_id: "aa11", action: "wait" }));
    await flushMicrotasks();
    expect(sent).toHaveLength(3);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
    await helpers.withHoverReassert({ session_id: "aa11", tab_id: 7 }, async (hoverActive) => {
      sawHoverActive = hoverActive;
      return {};
    });
    expect(sawHoverActive).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // Switching tabs via tool.tab_select also releases any active hover latch.
    const ctx = await sessions.start("aa11");
    ctx.agentCreatedTabs.add(8);
    vi.stubGlobal("chrome", {
      tabs: {
        sendMessage: vi.fn(async () => undefined),
        get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, active: true })),
        update: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, active: true })),
        query: vi.fn(async () => [{ id: 8, windowId: 1, active: true }]),
      },
      windows: { update: vi.fn(async () => ({})) },
    });
    helpers.rememberHover("aa11", { tab_id: 7, x: 10, y: 20 });
    await helpers.setHoverBypass("aa11", 7, true);
    deliver(makeRequest("tool.tab_select", { session_id: "aa11", tab_id: 8 }));
    await flushMicrotasks();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enabled: false }),
      { frameId: 0 },
    );
  });

  it("disconnects the transport when send() fails so keepalive can rebuild", async () => {
    const { transport, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    transport.send = () => {
      throw new Error("simulated send failure");
    };
    const disconnect = vi.spyOn(transport, "disconnect");
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa22" }));
    await flushMicrotasks();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("rolls back the session_start side effects when send() fails", async () => {
    const { transport, deliver } = fakeTransport();
    const remove = vi.fn(async () => {});
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 5555, initialTabIds: [] })),
        remove,
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    transport.send = () => {
      throw new Error("simulated send failure");
    };
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa33" }));
    await flushMicrotasks();
    // Window opened then closed during rollback; SessionContext gone.
    expect(remove).toHaveBeenCalledWith(5555);
    expect(sessions.has("aa33")).toBe(false);
  });

  it("registers an AbortController per RPC and cancel() trips the matching one", async () => {
    const { transport, sent, deliver } = fakeTransport();
    // Slow agent-window create lets us observe the controller before
    // the handler resolves.
    let resolveCreate: (id: number) => void = () => {};
    const createPromise = new Promise<number>((r) => {
      resolveCreate = r;
    });
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: await createPromise, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa44" }));
    // Wait for the controller to register.
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(dispatcher.inflightAbortControllers.has("r-1")).toBe(true);
    const ac = dispatcher.inflightAbortControllers.get("r-1");
    expect(ac?.signal.aborted).toBe(false);

    // Push a cancel for the same id.
    deliver({ id: "cancel-1", method: "cancel", params: { rpc_id: "r-1" } });
    await flushMicrotasks();
    expect(ac?.signal.aborted).toBe(true);

    // Cancel ack arrives synchronously, but the original RPC must not reply
    // until the in-progress window creation has completed and been rolled back.
    const ack = sent.find(
      (m) =>
        typeof (m as { id?: string }).id === "string" && (m as { id: string }).id === "cancel-1",
    );
    expect(ack).toEqual({ id: "cancel-1", result: { cancelled: true } });

    expect(
      sent.find(
        (m) => typeof (m as { id?: string }).id === "string" && (m as { id: string }).id === "r-1",
      ),
    ).toBeUndefined();
    expect(dispatcher.inflightAbortControllers.has("r-1")).toBe(true);

    resolveCreate(9999);
    await flushMicrotasks();

    const slow = sent.find(
      (m) => typeof (m as { id?: string }).id === "string" && (m as { id: string }).id === "r-1",
    );
    expect(slow).toMatchObject({ id: "r-1", error: { code: "cancelled" } });
    expect(dispatcher.inflightAbortControllers.has("r-1")).toBe(false);
    expect(sessions.has("aa44")).toBe(false);
    expect(sessions.list()).toEqual([]);
  });

  it("cancels only a released session and prevents its pending stop from closing preserved pages", async () => {
    const { transport, sent, deliver } = fakeTransport();
    let windowId = 10;
    const remove = vi.fn(async () => {});
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: windowId++, initialTabIds: [] }),
        ensureActiveTab: async (id) => id,
        remove,
      },
    });
    await sessions.start("one");
    await sessions.start("two");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const detachSession = vi.fn(() => pending);
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: stubDispatcherCdp({ send: vi.fn(), detachSession }),
    });
    dispatcher.start();
    deliver({ id: "one-stop", method: "tool.session_stop", params: { session_id: "one" } });
    deliver({ id: "two-stop", method: "tool.session_stop", params: { session_id: "two" } });
    await vi.waitFor(() => expect(detachSession).toHaveBeenCalledTimes(2));
    sessions.release("one");
    dispatcher.cancelSession("one");
    expect(dispatcher.inflightAbortControllers.get("one-stop")?.signal.aborted).toBe(true);
    expect(dispatcher.inflightAbortControllers.get("two-stop")?.signal.aborted).toBe(false);
    finish();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toContainEqual({
      id: "one-stop",
      error: expect.objectContaining({ code: "cancelled" }),
    });
    expect(sent).toContainEqual({ id: "two-stop", result: {} });
    expect(remove).toHaveBeenCalledExactlyOnceWith(11);
    expect(dispatcher.inflightAbortControllers.size).toBe(0);
    dispatcher.stop();
  });

  it("cancel for an unknown rpc_id replies with cancelled=false", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver({ id: "cancel-x", method: "cancel", params: { rpc_id: "ghost" } });
    await flushMicrotasks();
    expect(sent[0]).toEqual({ id: "cancel-x", result: { cancelled: false } });
  });

  it("stop() aborts every in-flight controller", async () => {
    const { transport, deliver } = fakeTransport();
    let resolveCreate: (id: number) => void = () => {};
    const createPromise = new Promise<number>((r) => {
      resolveCreate = r;
    });
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: await createPromise, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const dispatcher = new ToolDispatcher({ transport, sessions });
    dispatcher.start();

    deliver(makeRequest("tool.session_start", { session_id: "aa55" }));
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    const ac = dispatcher.inflightAbortControllers.get("r-1");
    expect(ac).toBeDefined();

    dispatcher.stop();
    expect(ac?.signal.aborted).toBe(true);
    expect(dispatcher.inflightAbortControllers.size).toBe(0);

    // Drain the dangling create promise.
    resolveCreate(9999);
    await flushMicrotasks();
  });
});

async function flushMicrotasks() {
  // The dispatcher uses an `await` chain; resolve enough microtask
  // turns to drain even the deepest invocation graph (M10.2 added
  // `Promise.race` wrapping on top of the existing await depth, which
  // pushes the required-turn count past the original 4).
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe("background execution dispatch integration", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("does not enter the observation handler when controlled-target preparation fails", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 100, initialTabIds: [] }),
        remove: async () => {},
        ensureActiveTab: async () => 1,
      },
    });
    const ctx = await sessions.start("agent");
    ctx.agentCreatedTabs.add(7);
    vi.stubGlobal("chrome", {
      tabs: {
        get: async () => ({ id: 7, windowId: 100, active: false, url: "https://fixture.test" }),
      },
    });
    const cdp = stubDispatcherCdp({
      send: vi.fn(),
      acquireBackgroundExecution: vi.fn(async () => {
        throw new Error("simulation unavailable");
      }),
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    try {
      deliver(makeRequest("tool.snapshot", { session_id: "agent", tab_id: 7 }));
      await vi.waitFor(() => expect(sent.some((frame) => "error" in frame)).toBe(true));
      expect(sent.find((frame) => "error" in frame)).toMatchObject({
        error: { code: "cdp_failed", message: expect.stringContaining("simulation unavailable") },
      });
      expect(cdp.send).not.toHaveBeenCalled();
    } finally {
      dispatcher.stop();
    }
  });
});

it.each([
  "tool.click",
  "tool.press",
])("tracks popups through the real %s dispatcher route", async (method) => {
  const sessions = new SessionManager({
    remote: () => true,
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [] }),
      remove: vi.fn(),
      ensureActiveTab: async () => 10,
    },
  });
  const task = await sessions.start("popup");
  const listeners = new Set<
    (e: { sourceTabId: number; sourceFrameId: number; tabId: number }) => void
  >();
  const event = {
    addListener: (fn: (e: { sourceTabId: number; sourceFrameId: number; tabId: number }) => void) =>
      listeners.add(fn),
    removeListener: (
      fn: (e: { sourceTabId: number; sourceFrameId: number; tabId: number }) => void,
    ) => listeners.delete(fn),
  };
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => ({ id, windowId: 10 }),
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webNavigation: { onCreatedNavigationTarget: event },
  });
  const f = fakeTransport();
  const dispatcher = new ToolDispatcher({ transport: f.transport, sessions });
  vi.spyOn(
    dispatcher as unknown as {
      invoke: (
        req: RequestFrame,
        signal: AbortSignal,
        inputSent: (tabId: number) => void,
      ) => Promise<unknown>;
    },
    "invoke",
  ).mockImplementation(async (_req, _signal, inputSent) => {
    inputSent(10);
    for (const fn of listeners) fn({ sourceTabId: 10, sourceFrameId: 0, tabId: 20 });
    return { tab_id: 10 };
  });
  dispatcher.start();
  try {
    f.deliver({
      id: "open",
      method,
      params:
        method === "tool.click"
          ? { session_id: "popup", tab_id: 10, selector: "#open" }
          : { session_id: "popup", tab_id: 10, key: "Enter" },
    });
    await vi.waitFor(() => expect(f.sent.some((r) => "id" in r && r.id === "open")).toBe(true));
    expect(task.observedTabs?.has(20)).toBe(true);
    expect(task.agentCreatedTabs.has(20)).toBe(false);
    expect(listeners.size).toBe(0);
  } finally {
    dispatcher.stop();
    vi.unstubAllGlobals();
  }
});

it("passes dispatcher cancellation to popup tracking before the tool settles", async () => {
  const sessions = new SessionManager({
    remote: () => true,
    agentWindow: {
      create: async () => ({ windowId: 10, initialTabIds: [] }),
      remove: vi.fn(),
      ensureActiveTab: async () => 10,
    },
  });
  const task = await sessions.start("popup");
  const listeners = new Set<
    (e: { sourceTabId: number; sourceFrameId: number; tabId: number }) => void
  >();
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => ({ id, windowId: 10 }),
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webNavigation: {
      onCreatedNavigationTarget: {
        addListener: (fn: never) => listeners.add(fn),
        removeListener: (fn: never) => listeners.delete(fn),
      },
    },
  });
  const f = fakeTransport();
  const dispatcher = new ToolDispatcher({ transport: f.transport, sessions });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const invoke = vi
    .spyOn(
      dispatcher as unknown as {
        invoke: (
          req: RequestFrame,
          signal: AbortSignal,
          inputSent: (tabId: number) => void,
        ) => Promise<unknown>;
      },
      "invoke",
    )
    .mockImplementation(async (_req, _signal, inputSent) => {
      inputSent(10);
      await gate;
      return {};
    });
  dispatcher.start();
  try {
    f.deliver({
      id: "open",
      method: "tool.press",
      params: { session_id: "popup", tab_id: 10, key: "Enter" },
    });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    f.deliver({ id: "cancel", method: "cancel", params: { rpc_id: "open" } });
    await vi.waitFor(() =>
      expect(f.sent).toContainEqual({ id: "cancel", result: { cancelled: true } }),
    );
    expect(invoke.mock.calls[0][1].aborted).toBe(true);
    expect(listeners.size).toBe(0);
    expect(task.agentCreatedTabs.has(20)).toBe(false);
    finish();
    await vi.waitFor(() => expect(f.sent.some((r) => "id" in r && r.id === "open")).toBe(true));
  } finally {
    finish();
    dispatcher.stop();
    vi.unstubAllGlobals();
  }
});

describe("implicit auto-borrow when confirmTabBorrow is false", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makePreferenceStore(confirmTabBorrow: boolean) {
    return new InteractionPreferenceStore({
      get: async () => ({
        [INTERACTION_STORAGE_KEY]: { confirmTabBorrow, requestHelpEnabled: true },
      }),
      set: async () => {},
    });
  }

  it("auto-borrows an unowned user tab on tab_select when confirmTabBorrow is false", async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [7, { id: 7, windowId: 100, index: 0, active: true, url: "about:blank" } as chrome.tabs.Tab],
      [
        8,
        {
          id: 8,
          windowId: 200,
          index: 2,
          active: true,
          url: "https://user.example",
          groupId: 5,
        } as chrome.tabs.Tab,
      ],
    ]);
    const move = vi.fn(async (tabId: number, props: chrome.tabs.MoveProperties) => {
      const tab = tabs.get(tabId)!;
      if (props.windowId !== undefined) (tab as { windowId?: number }).windowId = props.windowId;
      if (props.index !== undefined)
        (tab as { index?: number }).index = props.index === -1 ? 1 : props.index;
      return tab;
    });
    const update = vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const tab = tabs.get(tabId)!;
      if (props.active !== undefined) (tab as { active?: boolean }).active = props.active;
      return tab;
    });
    vi.stubGlobal("chrome", {
      storage: { onChanged: { addListener: vi.fn() } },
      tabs: {
        get: vi.fn(async (tabId: number) => {
          const t = tabs.get(tabId);
          if (!t) throw new Error(`tab ${tabId} not found`);
          return t;
        }),
        query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
          [...tabs.values()].filter((t) => q.windowId === undefined || t.windowId === q.windowId),
        ),
        move,
        update,
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    const ctx = await sessions.start("aa11");
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      acquireBackgroundExecution: vi.fn(async () => {}),
    };
    const onAgentTabClaimed = vi.fn();
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cooperation,
      cdp: stubDispatcherCdp(cdp),
      interactionPreferences: makePreferenceStore(false),
      onAgentTabClaimed,
    });
    dispatcher.start();
    try {
      deliver(makeRequest("tool.tab_select", { session_id: "aa11", tab_id: 8 }));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({
        id: "r-1",
        result: { tab_id: 8, window_id: 100 },
      });
      expect(ctx.borrowedTabs.get(8)).toMatchObject({
        tabId: 8,
        originalWindowId: 200,
        originalIndex: 2,
        originalGroupId: 5,
      });
      expect(move).toHaveBeenCalledWith(8, { windowId: 100, index: -1 });
      expect(onAgentTabClaimed).toHaveBeenCalledWith(8, 100);
    } finally {
      dispatcher.stop();
    }
  });

  it("does not auto-borrow when confirmTabBorrow is true or for passive reads", async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [7, { id: 7, windowId: 100, index: 0, active: true, url: "about:blank" } as chrome.tabs.Tab],
      [
        8,
        {
          id: 8,
          windowId: 200,
          index: 2,
          active: true,
          url: "https://user.example",
        } as chrome.tabs.Tab,
      ],
    ]);
    const move = vi.fn();
    vi.stubGlobal("chrome", {
      storage: { onChanged: { addListener: vi.fn() } },
      tabs: {
        get: vi.fn(async (tabId: number) => tabs.get(tabId)!),
        query: vi.fn(async () => [...tabs.values()]),
        move,
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    const ctx = await sessions.start("aa11");
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    const cdp = {
      send: vi.fn(async <T>(_tabId: number, method: string) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } } as T;
        if (method === "DOM.getOuterHTML") return { outerHTML: "<p>hello</p>" } as T;
        return {} as T;
      }),
      detachSession: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cooperation,
      cdp: stubDispatcherCdp(cdp),
      interactionPreferences: makePreferenceStore(true),
    });
    dispatcher.start();
    try {
      deliver({ id: "sel", method: "tool.tab_select", params: { session_id: "aa11", tab_id: 8 } });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({
        id: "sel",
        error: { code: "permission_denied" },
      });
      expect(ctx.borrowedTabs.has(8)).toBe(false);
      expect(move).not.toHaveBeenCalled();
    } finally {
      dispatcher.stop();
    }

    const { transport: t2, sent: sent2, deliver: deliver2 } = fakeTransport();
    const dispatcherNoConfirm = new ToolDispatcher({
      transport: t2,
      sessions,
      cooperation,
      cdp: stubDispatcherCdp(cdp),
      interactionPreferences: makePreferenceStore(false),
    });
    dispatcherNoConfirm.start();
    try {
      deliver2({ id: "read", method: "tool.get_html", params: { session_id: "aa11", tab_id: 8 } });
      await vi.waitFor(() => expect(sent2).toHaveLength(1));
      expect(sent2[0]).toMatchObject({
        id: "read",
        result: { html: "<p>hello</p>" },
      });
      expect(ctx.borrowedTabs.has(8)).toBe(false);
      expect(move).not.toHaveBeenCalled();
    } finally {
      dispatcherNoConfirm.stop();
    }
  });

  it("does not auto-borrow when cooperate sync fails control_policy validation, and returns a pinned tab without control error", async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [7, { id: 7, windowId: 100, index: 0, active: true, url: "about:blank" } as chrome.tabs.Tab],
      [
        8,
        {
          id: 8,
          windowId: 200,
          index: 1,
          active: true,
          pinned: true,
          url: "https://user.example",
        } as chrome.tabs.Tab,
      ],
    ]);
    let cooperationRef: CooperationController | undefined;
    const move = vi.fn(async (tabId: number, props: chrome.tabs.MoveProperties) => {
      const tab = tabs.get(tabId)!;
      const oldWin = tab.windowId;
      if (props.windowId !== undefined && props.windowId !== oldWin) {
        (tab as { windowId?: number; pinned?: boolean }).windowId = props.windowId;
        (tab as { pinned?: boolean }).pinned = false;
        cooperationRef?.detachTab(tabId);
      }
      if (props.index !== undefined) {
        (tab as { index?: number }).index = props.index === -1 ? 1 : props.index;
      }
      return tab;
    });
    const update = vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const tab = tabs.get(tabId)!;
      if (props.active !== undefined) (tab as { active?: boolean }).active = props.active;
      if (props.pinned !== undefined) (tab as { pinned?: boolean }).pinned = props.pinned;
      return tab;
    });
    vi.stubGlobal("chrome", {
      storage: { onChanged: { addListener: vi.fn() } },
      tabs: {
        get: vi.fn(async (tabId: number) => tabs.get(tabId)!),
        query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
          [...tabs.values()].filter((t) => q.windowId === undefined || t.windowId === q.windowId),
        ),
        move,
        update,
        sendMessage: vi.fn(async () => ({})),
      },
      windows: {
        get: vi.fn(async (windowId: number) => ({ id: windowId, incognito: false })),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.controlPolicy = "strict";
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    cooperationRef = cooperation;
    const cdp = {
      send: vi.fn(async <T>() => ({}) as T),
      detachSession: vi.fn(async () => {}),
      acquireBackgroundExecution: vi.fn(async () => {}),
      releaseSessionTab: vi.fn(async () => {}),
    };
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cooperation,
      cdp: stubDispatcherCdp(cdp),
      interactionPreferences: makePreferenceStore(false),
    });
    dispatcher.start();
    try {
      // 1. Policy conflict (strict vs target) must reject with invalid_params WITHOUT moving tab 8.
      deliver({
        id: "conflict",
        method: "tool.cooperate",
        params: { session_id: "aa11", action: "sync", control_policy: "target", tab_id: 8 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({
        id: "conflict",
        error: { code: "invalid_params" },
      });
      expect(ctx.borrowedTabs.has(8)).toBe(false);
      expect(tabs.get(8)?.windowId).toBe(200);
      expect(move).not.toHaveBeenCalled();

      // 2. Borrow pinned tab 8 via tab_select, then explicitly return it via tab_return.
      // Even though move detaches tab 8 from cooperation, restoring pinned:true must succeed without error.
      deliver({
        id: "select-pinned",
        method: "tool.tab_select",
        params: { session_id: "aa11", tab_id: 8 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toEqual({
        id: "select-pinned",
        result: { tab_id: 8, window_id: 100 },
      });
      expect(ctx.borrowedTabs.get(8)?.originalPinned).toBe(true);

      deliver({
        id: "return-pinned",
        method: "tool.tab_return",
        params: { session_id: "aa11", tab_id: 8 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2]).toEqual({
        id: "return-pinned",
        result: { tab_id: 8, returned_to_window_id: 200, returned_to_index: 1 },
      });
      expect(tabs.get(8)?.windowId).toBe(200);
      expect(tabs.get(8)?.pinned).toBe(true);
      expect(ctx.borrowedTabs.has(8)).toBe(false);
    } finally {
      dispatcher.stop();
    }
  });

  it("automatically binds session ownership for CDP commands so session_stop detaches the debugger", async () => {
    const tab = {
      id: 7,
      windowId: 100,
      active: true,
      url: "https://example.test",
    } as chrome.tabs.Tab;
    let windowSize = { width: 800, height: 600 };
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
        remove: vi.fn(async () => {}),
      },
      windows: {
        get: vi.fn(async () => ({ id: 100, ...windowSize })),
        update: vi.fn(async (_id: number, next: { width: number; height: number }) => {
          windowSize = next;
          return { id: 100, ...windowSize };
        }),
      },
    });
    const api: CdpDebuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_target, method) => {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: windowSize.width, clientHeight: windowSize.height },
          };
        }
        return {};
      }),
      onEvent: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      } as unknown as CdpDebuggerApi["onEvent"],
      onDetach: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      } as unknown as CdpDebuggerApi["onDetach"],
    };
    const cdp = new ChromiumCdp(api);
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    await sessions.start("aa11");
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp });
    dispatcher.start();
    try {
      // tool.window_resize is not in pageTools for prepareBackgroundExecution and does not
      // call trackSessionTab directly; dispatcher's session-scoped CDP runner must track it.
      deliver({
        id: "resize-1",
        method: "tool.window_resize",
        params: { session_id: "aa11", width: 1024, height: 768 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({
        id: "resize-1",
        result: { window_id: 100, width: 1024, height: 768 },
      });
      expect(cdp.isAttached(7)).toBe(true);

      deliver({
        id: "stop-1",
        method: "tool.session_stop",
        params: { session_id: "aa11" },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(cdp.isAttached(7)).toBe(false);
      expect(api.detach).toHaveBeenCalledWith({ tabId: 7 });
    } finally {
      dispatcher.stop();
      cdp.dispose();
    }
  });

  it("clears active action recordings on tool.tab_return for local sessions too", async () => {
    const borrowedTab = {
      id: 8,
      windowId: 100,
      index: 0,
      active: true,
      pinned: false,
      status: "complete",
      url: "https://example.com/borrowed",
    } as chrome.tabs.Tab;
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => borrowedTab),
        query: vi.fn(async () => [borrowedTab]),
        move: vi.fn(async (_tabId: number, props: chrome.tabs.MoveProperties) => {
          if (props.windowId !== undefined)
            (borrowedTab as { windowId?: number }).windowId = props.windowId;
          if (props.index !== undefined)
            (borrowedTab as { index?: number }).index = props.index === -1 ? 0 : props.index;
          return borrowedTab;
        }),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
      windows: {
        get: vi.fn(async (windowId: number) => ({ id: windowId, incognito: false })),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [8] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 8),
      },
    });
    const ctx = await sessions.start("aa11");
    ctx.borrowedTabs.set(8, { tabId: 8, originalWindowId: 200, originalIndex: 0 });
    expect(ctx.remote).toBeFalsy();
    const frameCoordinator = {
      begin: vi.fn(),
      armTab: vi.fn(async () => true),
      sourceFor: vi.fn(() => null),
      stop: vi.fn(async () => true),
      cleanup: vi.fn(async () => {}),
      cancel: vi.fn(),
    };
    setBrowserObservationAttachForTests(
      () => () => {},
      () => () => {},
    );
    const cdp = makeRecordTestCdp(8);
    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      recording: {
        tabsApi: {
          get: vi.fn(async () => borrowedTab),
          query: vi.fn(async () => [borrowedTab]),
        },
        frameCoordinator,
        sendToTab: vi.fn(async () => ({ ok: true })),
      },
    });
    dispatcher.start();
    try {
      deliver({
        id: "rec-local",
        method: "tool.record_start",
        params: { session_id: "aa11", tab_id: 8 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({ id: "rec-local", result: { tab_id: 8, recording: true } });
      expect(hasActiveRecording("aa11")).toBe(true);

      deliver({
        id: "return-local",
        method: "tool.tab_return",
        params: { session_id: "aa11", tab_id: 8 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toMatchObject({
        id: "return-local",
        result: { tab_id: 8, returned_to_window_id: 200 },
      });
      expect(hasActiveRecording("aa11")).toBe(false);
    } finally {
      dispatcher.stop();
      resetBrowserObservationForTests();
    }
  });

  it("accepts optional context_id on passive reads and rejects full action metadata", async () => {
    const tab = {
      id: 7,
      windowId: 4242,
      active: true,
      status: "complete",
      url: "https://example.com/order",
    } as chrome.tabs.Tab;
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [7] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 7),
      },
    });
    await sessions.start("aa11");
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-a",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    cooperation.startSession("aa11");
    const cdp = stubDispatcherCdp({
      ensureConsoleCapture: vi.fn(async () => {}),
      consoleEntriesSince: vi.fn(() => ({
        tab_id: 7,
        entries: [],
        next_since: 0,
        truncated: false,
      })),
      send: vi.fn(async () => ({})),
    }) as TestDispatcherCdp;
    const dispatcher = new ToolDispatcher({ transport, sessions, cdp, cooperation });
    dispatcher.start();
    try {
      deliver({
        id: "forged-ctx",
        method: "tool.console",
        params: { session_id: "aa11", tab_id: 7, context_id: "ctx-forged" },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({
        id: "forged-ctx",
        error: { code: "permission_denied" },
      });

      deliver({
        id: "null-ctx",
        method: "tool.console",
        params: { session_id: "aa11", tab_id: 7, context_id: null },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toMatchObject({
        id: "null-ctx",
        result: { tab_id: 7, entries: [] },
      });

      deliver({
        id: "forbidden-expect",
        method: "tool.snapshot",
        params: {
          session_id: "aa11",
          tab_id: 7,
          expect: [{ target: "#ok", field: "exists", equals: true }],
        },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2]).toMatchObject({
        id: "forbidden-expect",
        error: { code: "invalid_params" },
      });
    } finally {
      dispatcher.stop();
      vi.unstubAllGlobals();
    }
  });

  it("attaches resolved tab_id to unknown-effect action failures and marks pre-invoke cancel as not dispatched", async () => {
    vi.stubGlobal("chrome", {
      storage: { onChanged: { addListener: vi.fn() } },
      tabs: {
        get: vi.fn(async () => ({ id: 42, windowId: 100, url: "https://shop.test" })),
        query: vi.fn(async () => [
          { id: 42, windowId: 100, active: true, url: "https://shop.test" },
        ]),
        sendMessage: vi.fn(async () => ({})),
      },
      windows: {
        get: vi.fn(async () => ({ id: 100, incognito: false })),
      },
    });
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 100, initialTabIds: [42] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 42),
      },
    });
    await sessions.start("aa99");
    const cooperation = new CooperationController({
      sessions,
      readFrames: async () => ({
        frames: new Map([
          [
            0,
            {
              document: "doc-42",
              focusIsDocument: true,
              revision: 0,
              structure: 0,
              human: 0,
              busy: false,
              editing: false,
              lastInput: 0,
              fields: [],
              events: [],
            },
          ],
        ]),
        gaps: [],
      }),
      resumeFrames: async () => {},
      changed: vi.fn(),
    });
    cooperation.startSession("aa99");
    let abortInFlightEvaluate = false;
    const cdp = {
      send: vi.fn(async <T>(_target: unknown, method: string) => {
        if (method === "Runtime.evaluate") {
          if (abortInFlightEvaluate) {
            dispatcher.inflightAbortControllers.get("post-invoke-cancel")?.abort();
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          throw new Error("WebSocket closed mid-evaluate");
        }
        return {} as T;
      }),
      sendToFrame: vi.fn(
        async <T>(
          handle: { tabId: number },
          method: string,
          params: Record<string, unknown> | undefined,
          guard?: { onDispatch?: () => void },
        ) => {
          guard?.onDispatch?.();
          return (await cdp.send(handle.tabId, method)) as T;
        },
      ),
      detachSession: vi.fn(async () => {}),
      acquireBackgroundExecution: vi.fn(async () => {}),
      releaseSessionTab: vi.fn(async () => {}),
    };
    let abortDuringDebugBefore = false;
    let dispatcher!: ToolDispatcher;
    dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cooperation,
      cdp: stubDispatcherCdp(cdp),
      interactionPreferences: makePreferenceStore(false),
      debug: {
        before: async (req: { id: string }) => {
          if (abortDuringDebugBefore) {
            dispatcher.inflightAbortControllers.get(req.id)?.abort();
          }
          return undefined;
        },
        after: () => {},
        dispose: () => {},
      } as never,
    });
    dispatcher.start();
    try {
      deliver({
        id: "sync-42",
        method: "tool.cooperate",
        params: { session_id: "aa99", tab_id: 42, action: "sync" },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const ctxId = (sent[0] as { result: { context_id: string } }).result.context_id;

      deliver({
        id: "post-write-err",
        method: "tool.evaluate",
        params: { session_id: "aa99", expression: "mutate()", unverified: true, context_id: ctxId },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toMatchObject({
        id: "post-write-err",
        error: {
          code: "cdp_failed",
          data: {
            effect_state: "unknown",
            phase: "execution",
            tab_id: 42,
          },
        },
      });

      abortDuringDebugBefore = true;
      deliver({
        id: "pre-invoke-cancel",
        method: "tool.evaluate",
        params: { session_id: "aa99", expression: "never()", unverified: true, context_id: ctxId },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2]).toMatchObject({
        id: "pre-invoke-cancel",
        error: {
          code: "cancelled",
          data: {
            dispatched: false,
            effect_state: "none",
            phase: "precondition",
          },
        },
      });

      // Re-sync and prove an in-flight `AbortError` thrown after `invoked = true`
      // (with omitted `tab_id`) still carries `tab_id: 42` resolved from `context_id`.
      abortDuringDebugBefore = false;
      deliver({
        id: "resync-42",
        method: "tool.cooperate",
        params: { session_id: "aa99", tab_id: 42, action: "sync" },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(4));
      const nextCtxId = (sent[3] as { result: { context_id: string } }).result.context_id;

      abortInFlightEvaluate = true;
      deliver({
        id: "post-invoke-cancel",
        method: "tool.evaluate",
        params: {
          session_id: "aa99",
          expression: "inFlight()",
          unverified: true,
          context_id: nextCtxId,
        },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(5));
      expect(sent[4]).toMatchObject({
        id: "post-invoke-cancel",
        error: {
          code: "cancelled",
          data: {
            tab_id: 42,
          },
        },
      });
    } finally {
      dispatcher.stop();
      vi.unstubAllGlobals();
    }
  });

  it("awaits compositor paint on tool.wheel when ownsBackgroundExecution is true on an unfocused/minimized window", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 100, initialTabIds: [42] }),
        remove: async () => {},
        ensureActiveTab: async () => 42,
      },
    });
    const ctx = await sessions.start("wheel-bg");
    ctx.refStore.set("e1", 701, { tabId: 42 });

    const tab = {
      id: 42,
      windowId: 100,
      active: true,
      url: "https://wheel.example/",
    } as chrome.tabs.Tab;
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async () => tab),
        query: vi.fn(async () => [tab]),
      },
    });

    let windowState: { id: number; focused: boolean; state: chrome.windows.Window["state"] } = {
      id: 100,
      focused: false,
      state: "minimized",
    };
    const evaluatedExpressions: string[] = [];
    const dispatchedMethods: string[] = [];
    const cdp = stubDispatcherCdp({
      ownsBackgroundExecution: vi.fn(() => true),
      send: vi.fn(async (_tabId: number, method: string, params?: object) => {
        dispatchedMethods.push(method);
        if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [100, 100, 300, 100, 300, 300, 100, 300] } };
        }
        if (method === "DOM.getContentQuads") {
          return { quads: [[100, 100, 300, 100, 300, 300, 100, 300]] };
        }
        if (method === "Runtime.evaluate") {
          const expr = (params as { expression?: string } | undefined)?.expression ?? "";
          evaluatedExpressions.push(expr);
          if (expr === "document.visibilityState") {
            return { result: { value: "visible" } };
          }
          if (expr.includes("requestAnimationFrame")) {
            return { result: { value: true } };
          }
          return { result: { value: { x: 0, y: 120 } } };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { scrollTop: 120, scrollLeft: 0 } } };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "scroller-1" } };
        }
        return {};
      }),
    });

    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      windowsApi: { get: vi.fn(async () => windowState) },
    });
    dispatcher.start();
    try {
      deliver({
        id: "wheel-minimized",
        method: "tool.wheel",
        params: { session_id: "wheel-bg", tab_id: 42, delta_y: 120 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({
        id: "wheel-minimized",
        result: { tab_id: 42, delta_y: 120 },
      });
      const wheelIdx = dispatchedMethods.indexOf("Input.dispatchMouseEvent");
      expect(wheelIdx).toBeGreaterThanOrEqual(0);
      expect(evaluatedExpressions.some((expr) => expr.includes("requestAnimationFrame"))).toBe(
        true,
      );

      // Foreground focused window does not wait on extra hidden-surface paint frames.
      evaluatedExpressions.length = 0;
      windowState = { id: 100, focused: true, state: "normal" };
      deliver({
        id: "wheel-focused",
        method: "tool.wheel",
        params: { session_id: "wheel-bg", tab_id: 42, delta_y: 120 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toMatchObject({
        id: "wheel-focused",
        result: { tab_id: 42, delta_y: 120 },
      });
      expect(evaluatedExpressions.some((expr) => expr.includes("requestAnimationFrame"))).toBe(
        false,
      );
    } finally {
      dispatcher.stop();
      vi.unstubAllGlobals();
    }
  });

  it("cleans up hover latches and overlay bypass refcounts when tabsOnRemoved fires", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 100, initialTabIds: [42, 43] }),
        remove: async () => {},
        ensureActiveTab: async () => 42,
      },
    });
    const ctx = await sessions.start("hover-cleanup");
    ctx.refStore.set("e1", 501, { tabId: 42 });

    const tabs = new Map<number, chrome.tabs.Tab>([
      [42, { id: 42, windowId: 100, active: true, url: "https://a.example/" } as chrome.tabs.Tab],
      [43, { id: 43, windowId: 100, active: false, url: "https://b.example/" } as chrome.tabs.Tab],
    ]);
    const sendMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async (id: number) => tabs.get(id)!),
        query: vi.fn(async () => [...tabs.values()]),
        sendMessage,
      },
    });

    const removedListeners = new Set<(tabId: number) => void>();
    const tabsOnRemoved = {
      addListener: (cb: (tabId: number) => void) => removedListeners.add(cb),
      removeListener: (cb: (tabId: number) => void) => removedListeners.delete(cb),
    };

    const mouseMovedTabs: number[] = [];
    const cdp = stubDispatcherCdp({
      send: vi.fn(async (tabId: number, method: string, params?: object) => {
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
        }
        if (method === "DOM.getContentQuads") {
          return { quads: [[10, 10, 50, 10, 50, 50, 10, 50]] };
        }
        if (method === "Runtime.evaluate") {
          const expr = (params as { expression?: string } | undefined)?.expression ?? "";
          if (expr.includes("overlayHostPresent")) {
            return {
              result: {
                value: { overlayHostPresent: true, overlayHostConnected: true, hitIndex: 0 },
              },
            };
          }
          return { result: { value: "visible" } };
        }
        if (method === "Input.dispatchMouseEvent") {
          mouseMovedTabs.push(tabId);
          return {};
        }
        return {};
      }),
    });

    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp,
      tabsOnRemoved,
    });
    dispatcher.start();
    try {
      deliver({
        id: "hover-42",
        method: "tool.hover",
        params: { session_id: "hover-cleanup", tab_id: 42, ref: "e1", settle_ms: 0 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({ id: "hover-42", result: { tab_id: 42 } });
      expect(sendMessage).toHaveBeenCalledWith(
        42,
        {
          type: OVERLAY_AUTOMATION_BYPASS,
          enabled: true,
        },
        { frameId: 0 },
      );

      // Closing tab 42 forgets both the hover latch and the per-tab bypass ownership entry.
      sendMessage.mockClear();
      mouseMovedTabs.length = 0;
      tabs.delete(42);
      for (const listener of removedListeners) listener(42);

      // Subsequent tool.click on tab 43 (or session-wide) does not reassert hover on closed tab 42,
      // and session_stop does not send redundant bypass messages to closed tab 42.
      ctx.refStore.set("e2", 502, { tabId: 43 });
      deliver({
        id: "click-43",
        method: "tool.click",
        params: { session_id: "hover-cleanup", ref: "e2", tab_id: 43 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(mouseMovedTabs.every((id) => id === 43)).toBe(true);
      expect(sendMessage).not.toHaveBeenCalledWith(42, expect.anything());

      // If Chrome later reuses tab ID 42, hover re-acquires overlay bypass instead of hitting stale owner cache.
      tabs.set(42, {
        id: 42,
        windowId: 100,
        active: true,
        url: "https://reused.example/",
      } as chrome.tabs.Tab);
      ctx.refStore.set("e3", 503, { tabId: 42 });
      sendMessage.mockClear();
      deliver({
        id: "hover-42-reused",
        method: "tool.hover",
        params: { session_id: "hover-cleanup", tab_id: 42, ref: "e3", settle_ms: 0 },
      });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sendMessage).toHaveBeenCalledWith(
        42,
        {
          type: OVERLAY_AUTOMATION_BYPASS,
          enabled: true,
        },
        { frameId: 0 },
      );
    } finally {
      dispatcher.stop();
      vi.unstubAllGlobals();
    }
  });

  it("returns structured session_busy on concurrent tool.download without sharing module-global lock across dispatchers", async () => {
    const t1 = fakeTransport();
    const t2 = fakeTransport();
    const makeSessions = async (sessionId: string, windowId: number, tabId: number) => {
      const sm = new SessionManager({
        agentWindow: {
          create: async () => ({ windowId, initialTabIds: [tabId] }),
          remove: async () => {},
          ensureActiveTab: async () => tabId,
        },
      });
      const ctx = await sm.start(sessionId);
      ctx.refStore.set("e1", 901, { tabId });
      return sm;
    };
    const sessions1 = await makeSessions("dl-1", 101, 51);
    const sessions2 = await makeSessions("dl-2", 102, 52);

    let releasePress1!: (val: object) => void;
    const press1Started = new Promise<void>((resolve) => {
      vi.stubGlobal("chrome", {
        tabs: {
          get: vi.fn(async (id: number) => ({
            id,
            windowId: id === 51 ? 101 : 102,
            active: true,
            url: "https://files.example/",
          })),
          query: vi.fn(async () => []),
          sendMessage: vi.fn(async () => ({})),
        },
        downloads: {
          onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
          onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
          search: vi.fn(async () => []),
          cancel: vi.fn(async () => {}),
          removeFile: vi.fn(async () => {}),
        },
        webNavigation: {
          onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() },
        },
      });
      void resolve;
    });
    void press1Started;

    let enteredFirstDownload!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirstDownload = resolve;
    });
    let secondDispatcherEntered = false;

    const makeDownloadCdp = (isFirst: boolean) =>
      stubDispatcherCdp({
        send: vi.fn(async (_tabId: number, method: string, params?: object) => {
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
          }
          if (method === "DOM.getContentQuads") {
            return { quads: [[10, 10, 40, 10, 40, 40, 10, 40]] };
          }
          if (method === "Runtime.evaluate") {
            const expr = (params as { expression?: string } | undefined)?.expression ?? "";
            return {
              result: { value: expr === "document.visibilityState" ? "visible" : "absent" },
            };
          }
          if (
            method === "Input.dispatchMouseEvent" &&
            (params as { type?: string } | undefined)?.type === "mousePressed"
          ) {
            if (isFirst) {
              enteredFirstDownload();
              return new Promise<object>((resolve) => {
                releasePress1 = resolve;
              });
            }
            secondDispatcherEntered = true;
          }
          return {};
        }),
      });

    const d1 = new ToolDispatcher({
      transport: t1.transport,
      sessions: sessions1,
      cdp: makeDownloadCdp(true),
    });
    const d2 = new ToolDispatcher({
      transport: t2.transport,
      sessions: sessions2,
      cdp: makeDownloadCdp(false),
    });
    d1.start();
    d2.start();
    try {
      t1.deliver({
        id: "dl-first",
        method: "tool.download",
        params: {
          session_id: "dl-1",
          tab_id: 51,
          ref: "e1",
          browser_relative_dir: "BrowserSkill/d1",
          timeout_ms: 5_000,
        },
      });
      await firstEntered;

      // Second concurrent download on the same dispatcher receives structured session_busy with effect_state: "none".
      t1.deliver({
        id: "dl-second-same-dispatcher",
        method: "tool.download",
        params: {
          session_id: "dl-1",
          tab_id: 51,
          ref: "e1",
          browser_relative_dir: "BrowserSkill/d1",
          timeout_ms: 5_000,
        },
      });
      await vi.waitFor(() => expect(t1.sent).toHaveLength(1));
      expect(t1.sent[0]).toMatchObject({
        id: "dl-second-same-dispatcher",
        error: {
          code: "timeout",
          data: {
            reason: "session_busy",
            effect_state: "none",
            dispatched: false,
          },
        },
      });

      // Separate ToolDispatcher instance has its own DownloadConcurrencyGate (no module-global lock leak).
      t2.deliver({
        id: "dl-other-dispatcher",
        method: "tool.download",
        params: {
          session_id: "dl-2",
          tab_id: 52,
          ref: "e1",
          browser_relative_dir: "BrowserSkill/d2",
          timeout_ms: 50,
        },
      });
      await vi.waitFor(() => expect(secondDispatcherEntered).toBe(true));

      t1.deliver({ id: "cancel-dl-first", method: "cancel", params: { rpc_id: "dl-first" } });
      releasePress1?.({});
      await vi.waitFor(() => expect(t1.sent.length).toBeGreaterThanOrEqual(3));
    } finally {
      d1.stop();
      d2.stop();
      vi.unstubAllGlobals();
    }
  });

  it("wraps input tools with withRequestContext outside cooperation.run so guardedRunner is preserved", async () => {
    const { transport, sent, deliver } = fakeTransport();
    const sessions = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await sessions.start("fx1");

    const callOrder: string[] = [];
    const baseCdp = stubDispatcherCdp({
      send: vi.fn(async () => ({})),
    });
    baseCdp.withRequestContext = async (ctx, fn) => {
      callOrder.push("withRequestContext");
      ctx.usedFidelity = "synthetic";
      // Mirror FirefoxCdpDriver: return a Proxy backed by the underlying driver.
      const scoped = new Proxy(baseCdp, {});
      return { result: await fn(scoped), inputFidelity: "synthetic" };
    };

    const fakeCooperation = {
      sync: vi.fn(),
      status: vi.fn(),
      resume: vi.fn(),
      release: vi.fn(),
      run: vi.fn(async (_req, runner, _signal, execute) => {
        callOrder.push("cooperation.run");
        const guarded = {
          ...runner,
          verifyPointerTarget: vi.fn(async () => undefined),
        };
        return execute(guarded);
      }),
      isManaged: vi.fn(() => true),
      onNavigation: vi.fn(),
      onTabClosed: vi.fn(),
      onTabReplaced: vi.fn(),
      onCdpDetach: vi.fn(),
      onDebuggerDetach: vi.fn(),
      onDialogChanged: vi.fn(),
      handleUserInput: vi.fn(),
    };

    const dispatcher = new ToolDispatcher({
      transport,
      sessions,
      cdp: baseCdp,
      cooperation: fakeCooperation as unknown as ConstructorParameters<
        typeof ToolDispatcher
      >[0]["cooperation"],
    });
    // Spy on invokeTool to verify it receives the guarded runner intact (NOT unwrapped by withRequestContext).
    let receivedVerifyPointerTarget = false;
    (dispatcher as unknown as { invokeTool: (...args: unknown[]) => Promise<unknown> }).invokeTool =
      async (...args: unknown[]) => {
        const passedCdp = args[3] as { verifyPointerTarget?: unknown };
        receivedVerifyPointerTarget = typeof passedCdp.verifyPointerTarget === "function";
        return { tab_id: 1, x: 10, y: 20 };
      };

    dispatcher.start();
    try {
      deliver(makeRequest("tool.click", { session_id: "fx1", selector: "#btn" }));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(callOrder).toEqual(["withRequestContext", "cooperation.run"]);
      expect(receivedVerifyPointerTarget).toBe(true);
      expect(sent[0]).toMatchObject({
        result: { tab_id: 1, x: 10, y: 20, input_fidelity: "synthetic" },
      });
    } finally {
      dispatcher.stop();
    }
  });
});

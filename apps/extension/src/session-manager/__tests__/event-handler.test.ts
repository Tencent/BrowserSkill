import { describe, expect, it, vi } from "vitest";
import { handleSessionStop } from "@/tools/session";
import type { TabMutationApi } from "@/tools/tabs";
import type { ConnectionStateHandler, FrameHandler, Transport } from "@/transport/transport";
import type { ConnectionState, ProtocolFrame } from "@/transport/types";
import { attachSessionEventHandler, type WindowRemovedListener } from "../event-handler";
import { SessionManager } from "../manager";

function fakeWindowEvents() {
  const listeners = new Set<(windowId: number) => void>();
  const api: WindowRemovedListener = {
    addListener: (cb) => listeners.add(cb),
    removeListener: (cb) => listeners.delete(cb),
  };
  return {
    api,
    emit(id: number) {
      for (const l of listeners) l(id);
    },
    listenerCount: () => listeners.size,
  };
}

function fakeTransport(): Transport & { sent: ProtocolFrame[] } {
  const sent: ProtocolFrame[] = [];
  const t: Transport & { sent: ProtocolFrame[] } = {
    state: "connected" as ConnectionState,
    sent,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    send: (msg) => sent.push(msg),
    onMessage: (_h: FrameHandler) => ({ dispose: () => {} }),
    onConnectionStateChange: (_h: ConnectionStateHandler) => ({ dispose: () => {} }),
  };
  return t;
}

describe("attachSessionEventHandler", () => {
  it.each([
    "window",
    "last-tab",
  ])("does not report normal session teardown as a user close when removing the %s", async (path) => {
    const events = fakeWindowEvents();
    const emitAndFlush = async () => {
      events.emit(4242);
      // Chrome can deliver onRemoved before its remove() promise resolves.
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(path === "window" ? emitAndFlush : async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await manager.start("aa11");
    const transport = fakeTransport();
    attachSessionEventHandler({ manager, transport, windowEvents: events.api });
    const result = await handleSessionStop(
      manager,
      { session_id: "aa11" },
      path === "last-tab"
        ? {
            tabManagement: { tabs: { remove: emitAndFlush } as unknown as TabMutationApi },
          }
        : {},
    );
    expect(result).not.toHaveProperty("code");
    expect(manager.has("aa11")).toBe(false);
    expect(transport.sent).toEqual([]);
  });

  it("still reports a real user close after a failed programmatic teardown", async () => {
    const events = fakeWindowEvents();
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {
          throw new Error("close failed");
        }),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await manager.start("aa11");
    const transport = fakeTransport();
    attachSessionEventHandler({ manager, transport, windowEvents: events.api });
    await expect(handleSessionStop(manager, { session_id: "aa11" })).rejects.toThrow(
      "close failed",
    );
    events.emit(4242);
    await vi.waitUntil(() => transport.sent.length > 0);
    expect(transport.sent).toEqual([
      {
        event: "session.window_closed",
        payload: { session_id: "aa11", reason: "user_closed_window" },
      },
    ]);
  });

  it("publishes session.window_closed before cancelling commands and detaching debuggers when the agent window closes", async () => {
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    await manager.start("aa11");
    const order: string[] = [];
    const transport = fakeTransport();
    const baseSend = transport.send;
    transport.send = (msg) => {
      order.push("event" in msg ? `event:${msg.event}` : `reply:${msg.id}`);
      baseSend(msg);
    };
    const events = fakeWindowEvents();
    const cdp = {
      detachSession: vi.fn(async () => {
        order.push("detachSession");
      }),
      releaseSessionTab: vi.fn(async (sessionId: string, tabId: number) => {
        order.push(`releaseSessionTab:${sessionId}:${tabId}`);
      }),
    };
    const onSessionReleased = vi.fn(() => {
      order.push("onSessionReleased");
      // Simulate an in-flight RPC immediately replying with cancelled upon abort.
      transport.send({
        id: "rpc-1",
        error: { code: "cancelled", message: "rpc aborted by daemon cancel" },
      });
    });

    attachSessionEventHandler({
      manager,
      transport,
      windowEvents: events.api,
      cdp,
      onSessionReleased,
    });
    expect(events.listenerCount()).toBe(1);

    events.emit(4242);
    expect(manager.has("aa11")).toBe(false);
    expect(onSessionReleased).toHaveBeenCalledTimes(1);
    expect(cdp.releaseSessionTab).toHaveBeenCalledWith("aa11", 1);
    expect(cdp.detachSession).toHaveBeenCalledWith("aa11");
    expect(order).toEqual([
      "event:session.window_closed",
      "onSessionReleased",
      "reply:rpc-1",
      "releaseSessionTab:aa11:1",
      "detachSession",
    ]);
    expect(transport.sent).toEqual([
      {
        event: "session.window_closed",
        payload: { session_id: "aa11", reason: "user_closed_window" },
      },
      {
        id: "rpc-1",
        error: { code: "cancelled", message: "rpc aborted by daemon cancel" },
      },
    ]);
  });

  it("reports borrowed tabs as return failures when the Agent Window was already closed", async () => {
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 4242, initialTabIds: [] })),
        remove: vi.fn(async () => {}),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const ctx = await manager.start("aa11");
    ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const transport = fakeTransport();
    const events = fakeWindowEvents();

    attachSessionEventHandler({
      manager,
      transport,
      windowEvents: events.api,
    });

    manager.forgetClosedTab(7, { isWindowClosing: true });
    events.emit(4242);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    expect(transport.sent).toEqual([
      {
        event: "session.window_closed",
        payload: {
          session_id: "aa11",
          reason: "user_closed_window",
          return_failures: [
            {
              tab_id: 7,
              code: "cdp_failed",
              message: "Agent Window was closed before borrowed tab could be returned",
            },
          ],
        },
      },
    ]);
  });

  it("ignores non-agent windows", async () => {
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const transport = fakeTransport();
    const events = fakeWindowEvents();
    attachSessionEventHandler({ manager, transport, windowEvents: events.api });
    events.emit(9999);
    await Promise.resolve();
    expect(transport.sent).toEqual([]);
  });

  it("dispose() removes the listener", () => {
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const transport = fakeTransport();
    const events = fakeWindowEvents();
    const focusEvents = fakeWindowEvents();
    const handle = attachSessionEventHandler({
      manager,
      transport,
      windowEvents: events.api,
      windowFocusEvents: focusEvents.api,
    });
    expect(events.listenerCount()).toBe(1);
    expect(focusEvents.listenerCount()).toBe(1);
    handle.dispose();
    expect(events.listenerCount()).toBe(0);
    expect(focusEvents.listenerCount()).toBe(0);
  });

  it("forwards window focus changes to manager.noteWindowFocused", () => {
    const manager = new SessionManager({
      agentWindow: {
        create: vi.fn(async () => ({ windowId: 1, initialTabIds: [] })),
        remove: vi.fn(),
        ensureActiveTab: vi.fn(async () => 1),
      },
    });
    const spy = vi.spyOn(manager, "noteWindowFocused");
    const events = fakeWindowEvents();
    const focusEvents = fakeWindowEvents();
    const handle = attachSessionEventHandler({
      manager,
      transport: fakeTransport(),
      windowEvents: events.api,
      windowFocusEvents: focusEvents.api,
    });
    focusEvents.emit(77);
    expect(spy).toHaveBeenCalledWith(77);
    handle.dispose();
  });
});

import type { VomNode, VomScene } from "@browser-skill/vom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CdpDebuggerApi,
  ChromiumCdp,
  DEFAULT_IDLE_DETACH_MS,
} from "@/browser-driver/chromium-cdp";
import { toRootFrameHandle } from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { handleEmulate } from "@/tools/emulate";
import { resolveActionTarget } from "@/tools/interaction";
import { captureVomObservation, handleSnapshot } from "@/tools/observation";
import {
  type CdpRunner,
  createStubCdpRunner,
  sessionCdpRunner,
  withObjectGroup,
  withRemoteObject,
} from "@/tools/shared";
import {
  handleTabBorrow,
  handleTabClose,
  handleTabCreate,
  handleTabReturn,
  handleTabSelect,
} from "@/tools/tabs";
import { validateToolResult } from "@/transport/protocol";
import { CooperationController } from "./controller";
import { FrameCollectionError, FrameUnresponsiveError } from "./frame-error";
import type { CooperationFrames, FrameState } from "./types";

vi.mock("@/tools/observation", () => ({
  captureVomObservation: vi.fn(),
  handleSnapshot: vi.fn(async () => ({
    text: "City: Shanghai; Submit [ref=@e1]",
    ref_count: 1,
    tab_id: 7,
    truncated: false,
  })),
}));
vi.mock("@/tools/interaction", () => ({
  resolveActionTarget: vi.fn(async () => ({
    backendNodeId: 4,
    frameId: "frame",
    handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId: 4 },
    tab: { tabId: 7 },
  })),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(options: { url?: string; sync?: boolean } = {}) {
  let now = 10000;
  let frame: FrameState = {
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
  };
  const sessions = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [7] }),
      remove: async () => {},
      ensureActiveTab: async () => 7,
    },
  });
  const ctx = await sessions.start("shared");
  const tab = {
    id: 7,
    windowId: 100,
    active: true,
    url: options.url ?? "https://fixture.test",
    pendingUrl: undefined as string | undefined,
  };
  vi.stubGlobal("chrome", { tabs: { get: async () => tab, query: async () => [tab] } });
  const native = vi.fn(async (): Promise<any> => ({}));
  let beforeDispatch: (() => Promise<void>) | undefined;
  const cdp: CdpRunner = createStubCdpRunner({
    send: native as CdpRunner["send"],
    sendToFrame: async (_handle, _method, _params, guard) => {
      await beforeDispatch?.();
      guard?.onDispatch?.();
      return native();
    },
  });
  const readFrames = vi.fn(
    async (): Promise<CooperationFrames> => ({
      frames: new Map([[0, structuredClone(frame)]]),
      gaps: [],
    }),
  );
  const resumeFrames = vi.fn(async () => {
    frame = { ...frame, editing: false, revision: frame.revision + 1 };
  });
  const sessionActivity = vi.fn();
  const controller = new CooperationController({
    sessions,
    sessionActivity,
    readFrames,
    resumeFrames,
    changed: vi.fn(),
    now: () => now,
  });
  const abort = new AbortController();
  const signal = abort.signal;
  const command = (action: "enable" | "sync" | "wait" | "status") =>
    controller.command(
      { session_id: "shared", tab_id: 7, action, timeout_ms: 0 },
      cdp,
      signal,
    ) as Promise<Record<string, any>>;
  await controller.run(
    { id: "start", method: "tool.session_start", params: { session_id: "shared" } },
    cdp,
    signal,
    async () => ({ agent_window_id: 100 }),
  );
  const first = options.sync === false ? {} : await command("sync");
  const act = (
    id = first.context_id,
    invoke = (runner: CdpRunner) =>
      runner.send(7, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        x: 4,
        y: 5,
      }),
    method = "tool.click",
  ) =>
    controller.run(
      { id: "action", method, params: { session_id: "shared", tab_id: 7, context_id: id } },
      cdp,
      signal,
      invoke,
    );
  return {
    tab,
    controller,
    sessions,
    sessionActivity,
    cdp,
    abort,
    ctx,
    first,
    native,
    command,
    act,
    readFrames,
    resumeFrames,
    advance: (milliseconds = 10000) => {
      now += milliseconds;
    },
    beforeDispatch: (work: () => Promise<void>) => {
      beforeDispatch = work;
    },
    change: (patch: Partial<FrameState>, notify = true) => {
      frame = { ...frame, revision: frame.revision + 1, ...patch };
      if (notify) controller.receive(7, 0, structuredClone(frame));
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renderer-independent control authority", () => {
  it.each([
    "pending",
    "scrolling",
  ] as const)("waits for %s at dispatch without reporting human control", async (field) => {
    const f = await fixture();
    f.change({ [field]: true, revision: 0 });
    const action = f.act();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(f.native).not.toHaveBeenCalled();
    expect(f.controller.view(7)?.mode).toBe("acting");
    f.change({ [field]: false, revision: 0 });
    expect(await action).not.toHaveProperty("code");
    expect(f.native).toHaveBeenCalledOnce();
  });
  it("lets a confirmed human action win while native input is waiting for a gesture", async () => {
    const f = await fixture();
    f.change({ pending: true, revision: 0 });
    const action = f.act();
    await new Promise((resolve) => setTimeout(resolve, 40));
    f.change({ pending: false, human: 1, lastInput: 10000 });
    expect(await action).toMatchObject({
      code: "permission_denied",
      data: { effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("does not require an observation or query an unavailable renderer", async () => {
    const f = await fixture({ sync: false });
    f.readFrames.mockClear();
    const check = f.controller.controlGuard("shared", 7);
    f.controller.invalidate(7);
    expect(check).not.toThrow();
    expect(f.readFrames).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
  });

  it("waits for two seconds of quiet after the person's last completed action", async () => {
    const f = await fixture();
    f.change({ human: 1, lastInput: 10000 });
    f.advance(650);
    expect(f.controller.view(7)?.mode).toBe("human");
    expect(() => f.controller.controlGuard("shared", 7)()).toThrow();
    f.advance(1349);
    expect(f.controller.view(7)?.mode).toBe("human");
    expect(() => f.controller.controlGuard("shared", 7)()).toThrow();
    f.advance(1);
    expect(f.controller.view(7)?.mode).toBe("syncing");
    expect(() => f.controller.controlGuard("shared", 7)()).not.toThrow();
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id)).not.toHaveProperty("code");
  });

  it("keeps an old decision revoked after hold and resume", async () => {
    const f = await fixture();
    const check = f.controller.controlGuard("shared", 7);
    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    expect(check).toThrow("holding control");
    await f.controller.control(7, f.controller.view(7)!.revision, "resume");
    expect(check).toThrow("Control changed");
    expect(() => f.controller.controlGuard("shared", 7)()).not.toThrow();
  });

  it.each([true, false])("revokes a decision after human input, notified=%s", async (notify) => {
    const f = await fixture();
    const check = f.controller.controlGuard("shared", 7);
    f.change({ human: 1, lastInput: 10000 }, notify);
    if (!notify) await f.command("status");
    f.advance();
    expect(check).toThrow("Control changed");
    expect(() => f.controller.controlGuard("shared", 7)()).not.toThrow();
  });

  it("separates document freshness from control permission", async () => {
    const f = await fixture();
    const check = f.controller.controlGuard("shared", 7);
    f.change({ document: "replacement-document" }, false);
    await f.command("status");
    expect(check).not.toThrow();
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
  });

  it("rejects stopped sessions and a replaced tab lease", async () => {
    const f = await fixture();
    const check = f.controller.controlGuard("shared", 7);
    f.controller.releaseTab(7);
    const replacement = f.controller.controlGuard("shared", 7);
    expect(check).toThrow("control has ended");
    expect(replacement).not.toThrow();
    f.controller.stopSession("shared");
    expect(replacement).toThrow("stopped this task");
    expect(() => f.controller.controlGuard("shared", 7)).toThrow("stopped this task");
  });

  it("does not transfer a guard to another session or a returned tab", async () => {
    const f = await fixture();
    expect(() => f.controller.controlGuard("another-session", 7)).toThrow("owned task tab");
    const check = f.controller.controlGuard("shared", 7);
    f.ctx.agentCreatedTabs.delete(7);
    expect(check).toThrow("control has ended");
  });
});

describe("shared-tab dispatch fences", () => {
  it("rejects a stale plan after a mistaken edit, then exposes the current field without recapturing the page", async () => {
    const f = await fixture();
    f.change({
      human: 1,
      fields: [{ label: "City", value: "Beijing" }],
      events: [{ sequence: 1, type: "keydown", label: "City" }],
    });
    expect(await f.act()).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
    f.advance();
    const fresh = await f.command("sync");
    expect(fresh).toMatchObject({ kind: "delta", changes: [{ value: "Beijing" }] });
    expect(handleSnapshot).toHaveBeenCalledTimes(1);
    await f.act(fresh.context_id);
    expect(f.native).toHaveBeenCalledTimes(1);
    await f.act(fresh.context_id);
    expect(f.native).toHaveBeenCalledTimes(1);
  });
  it("checks ownership after asynchronous attachment, immediately before native input", async () => {
    const f = await fixture();
    const attached = deferred();
    const proceed = deferred();
    f.beforeDispatch(async () => {
      attached.resolve();
      await proceed.promise;
    });
    const action = f.act();
    await attached.promise;
    f.change({ human: 1 });
    proceed.resolve();
    expect(await action).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("detects missed ownership notifications by reading renderer state before dispatch", async () => {
    const f = await fixture();
    f.change({ human: 1 }, false);
    expect(await f.act()).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("never admits two actions with one context while the first call is awaiting input", async () => {
    const f = await fixture();
    const ready = deferred();
    const proceed = deferred();
    f.beforeDispatch(async () => {
      ready.resolve();
      await proceed.promise;
    });
    const first = f.act();
    await ready.promise;
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    proceed.resolve();
    await first;
    expect(f.native).toHaveBeenCalledTimes(1);
  });
  it.each([
    { busy: true },
    { editing: true },
  ])("does not time out a live interaction lease %j", async (patch) => {
    const f = await fixture();
    f.change({ human: 1, ...patch });
    f.advance();
    expect(await f.command("wait")).toMatchObject({ ready: false });
    expect(await f.command("sync")).toMatchObject({ code: "permission_denied" });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("a late hand-back cannot override a newer explicit hold", async () => {
    const f = await fixture();
    const version = f.controller.view(7)!.revision;
    expect(await f.controller.control(7, version, "hold")).toMatchObject({ ok: true });
    expect(await f.controller.control(7, version, "resume")).toMatchObject({ ok: false });
    expect(f.controller.view(7)?.mode).toBe("held");
    expect(f.resumeFrames).not.toHaveBeenCalled();
  });
  it.each([
    "held",
    "editing",
  ] as const)("automatically resumes %s control on sync after an idle gap between tasks", async (mode) => {
    const f = await fixture();
    if (mode === "held") {
      await f.controller.control(7, f.controller.view(7)!.revision, "hold");
      expect(f.controller.view(7)?.mode).toBe("held");
    } else {
      f.change({
        human: 1,
        editing: true,
        lastInput: 10000,
        fields: [{ label: "City", value: "Beijing" }],
      });
      expect(f.controller.view(7)?.mode).toBe("human");
    }
    // After the user finishes manual edits between tasks and sends a new prompt,
    // a rejected stale action does not block the follow-up sync from resuming control.
    f.advance(5000);
    expect(await f.act()).toMatchObject({
      code: "permission_denied",
      data: { effect_state: "none" },
    });
    const synced = await f.command("sync");
    expect(synced).toMatchObject({
      context_id: expect.any(String),
      state: { mode: "ready" },
    });
    expect(f.resumeFrames).toHaveBeenCalledOnce();
    expect(f.controller.view(7)?.mode).toBe("ready");
    expect(await f.act(synced.context_id)).not.toHaveProperty("code");
    expect(f.native).toHaveBeenCalledOnce();
  });
  it("does not auto-resume on sync while the user is actively dragging or typing within the quiet window, then resumes once quiet", async () => {
    const f = await fixture();
    f.advance(5000);
    f.change({ human: 1, editing: true, lastInput: 14500 });
    expect(await f.command("sync")).toMatchObject({ code: "permission_denied" });
    expect(await f.command("wait")).toMatchObject({ ready: false });
    expect(f.resumeFrames).not.toHaveBeenCalled();
    f.advance(2000);
    expect(await f.command("sync")).toMatchObject({
      context_id: expect.any(String),
      state: { mode: "ready" },
    });
    expect(f.resumeFrames).toHaveBeenCalledOnce();
  });
  it("reports uncertain input and releases only the button pressed by that action", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", button: "left" });
      f.change({ human: 1 });
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseReleased", button: "left" });
      return {};
    });
    expect(result).toMatchObject({ data: { effect_state: "unknown" } });
    expect(f.native).toHaveBeenCalledTimes(2);
    await f.act();
    expect(f.native).toHaveBeenCalledTimes(2);
  });
  it("does not alias a context to a replacement reference map", async () => {
    const f = await fixture();
    f.ctx.refStore.replace([["e1", 999]]);
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("keeps an observed action on its original tab when the user changes the active tab", async () => {
    const f = await fixture();
    const original = { id: 7, windowId: 100, active: false };
    const active = { id: 8, windowId: 100, active: true };
    f.ctx.agentCreatedTabs.add(8);
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => (id === 7 ? original : active),
        query: async () => [active],
      },
    });
    const request = {
      id: "bound-action",
      method: "tool.click",
      params: { session_id: "shared", context_id: f.first.context_id },
    };
    const invoke = vi.fn(async () => ({}));
    await f.controller.run(request, f.cdp, f.abort.signal, invoke);
    expect(invoke).toHaveBeenCalledOnce();
    expect(request.params).toMatchObject({ tab_id: 7 });
  });
  it("preserves explicit cancellation even when an existing handler catches the guard error", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      f.abort.abort();
      try {
        await runner.send(7, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
      } catch {
        return { code: "cdp_failed", message: "wrapped by an existing handler" };
      }
    });
    expect(result).toMatchObject({ code: "cancelled", data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("distinguishes stopping the task from a temporary manual hold, including later requests", async () => {
    const f = await fixture();
    f.controller.stopSession("shared");
    expect(await f.command("wait")).toMatchObject({ code: "user_aborted" });
    expect(await f.command("sync")).toMatchObject({ code: "user_aborted" });
    expect(await f.command("enable")).toMatchObject({ code: "user_aborted" });
    expect(await f.act()).toMatchObject({ code: "user_aborted" });
    expect(await f.command("status")).toMatchObject({ ready: false, stopped: true });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("reports a mid-action stop as a user abort with uncertain effects", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", button: "left" });
      f.controller.stopSession("shared");
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseReleased", button: "left" });
      return {};
    });
    expect(result).toMatchObject({ code: "user_aborted", data: { effect_state: "unknown" } });
    expect(f.native).toHaveBeenCalledTimes(2);
  });
  it("preserves revocation even when an existing handler catches the guard error", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      f.change({ human: 1 });
      try {
        await runner.send(7, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
      } catch {
        return { code: "cdp_failed", message: "wrapped by an existing handler" };
      }
    });
    expect(result).toMatchObject({
      code: "permission_denied",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("rejects changed geometry between target resolution and the first native press", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      f.change({ structure: 1 });
      return runner.send(7, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        x: 4,
        y: 5,
      });
    });
    expect(result).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
  });
  it("keeps a newer hold when an older resume acknowledgement arrives late", async () => {
    const f = await fixture();
    const pending = deferred();
    f.resumeFrames.mockImplementationOnce(() => pending.promise);
    const resume = f.controller.control(7, f.controller.view(7)!.revision, "resume");
    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    pending.resolve();
    await resume;
    expect(f.controller.view(7)?.mode).toBe("held");
    expect(await f.command("wait")).toMatchObject({ ready: false });
  });
  it("falls back to a baseline on structure changes and lost document history", async () => {
    const f = await fixture();
    f.change({ document: "doc-b", structure: 1 });
    expect(await f.command("sync")).toMatchObject({ kind: "baseline", history_complete: false });
    expect(handleSnapshot).toHaveBeenCalledTimes(2);
  });
  it("retains collected human activity across navigation and does not mix document sequences", async () => {
    const f = await fixture();
    f.change({ human: 5, events: [{ sequence: 5, type: "pointerdown", label: "Apply" }] });
    await f.command("status");
    f.change({
      document: "doc-b",
      human: 1,
      events: [{ sequence: 1, type: "pointerdown", label: "Next" }],
    });
    const result = await f.command("sync");
    expect(result.activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ document: "doc-a", label: "Apply" }),
        expect.objectContaining({ document: "doc-b", label: "Next" }),
      ]),
    );
    expect(result.history_complete).toBe(false);
    expect((await f.command("sync")).activity).toEqual([]);
  });
  it("routes human help without an action context and preserves a newer manual hold", async () => {
    const f = await fixture();
    const request = { id: "help", method: "tool.request_help", params: { session_id: "shared" } };
    const result = await f.controller.run(request, f.cdp, f.abort.signal, async () => {
      expect(f.controller.view(7)?.mode).toBe("yielding");
      await f.controller.control(7, f.controller.view(7)!.revision, "hold");
      return { outcome: "continued" };
    });
    expect(result).toEqual({ outcome: "continued" });
    expect(request.params).toMatchObject({ tab_id: 7 });
    expect(f.controller.view(7)?.mode).toBe("held");
    expect(await f.act()).toMatchObject({ data: { effect_state: "none" } });
  });
  it.each([
    false,
    true,
  ])("checks the whole page unless the decision dependencies are explicit: %s", async (scoped) => {
    const scene = (notice: string): VomScene => ({
      viewport: { width: 800, height: 600 },
      nodes: [
        { id: 1, parentId: null, tag: "main", name: "", role: "main" },
        { id: 2, parentId: 1, tag: "form", name: "", role: "form" },
        { id: 4, parentId: 2, tag: "button", name: "Continue", role: "button" },
        { id: 5, parentId: 1, tag: "aside", name: notice, role: "region" },
      ].map((node) => ({
        ...node,
        backendNodeId: node.id,
        frameId: "frame",
        rect: { x: 0, y: 0, w: 20, h: 20 },
        paintOrder: 1,
        position: "static",
        pointerEvents: "auto",
      })),
    });
    vi.mocked(handleSnapshot).mockImplementationOnce(async (_m, _p, deps) => {
      deps!.onScene?.(scene("First notice"));
      return { text: "Continue", ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
      options?.onScene?.(scene("Second notice"));
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
    const f = await fixture();
    f.change({ structure: 5 });
    const result = await f.controller.run(
      {
        id: "noisy",
        method: "tool.click",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: f.first.context_id,
          ref: "e4",
          ...(scoped ? { depends_on: ["e4"] } : {}),
        },
      },
      f.cdp,
      f.abort.signal,
      (runner) => runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" }),
    );
    if (scoped) {
      expect(result).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject({
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
    }
    expect(resolveActionTarget).toHaveBeenCalled();
  });
  describe("self-changing page content", () => {
    // A clock (node 5) ticks on every observation; the action targets node 4.
    const scene = (clock: string, button = "Continue", extra = false): VomScene => ({
      viewport: { width: 800, height: 600 },
      nodes: [
        { id: 1, parentId: null, tag: "main", name: "", role: "main" },
        { id: 2, parentId: 1, tag: "form", name: "", role: "form" },
        { id: 4, parentId: 2, tag: "button", name: button, role: "button" },
        { id: 5, parentId: 1, tag: "span", name: "", text: clock },
        ...(extra ? [{ id: 6, parentId: 1, tag: "p", name: "", text: "Sold out" }] : []),
      ].map((node) => ({
        ...node,
        backendNodeId: node.id,
        frameId: "frame",
        rect: { x: 0, y: 0, w: 20, h: 20 },
        paintOrder: 1,
        position: "static",
        pointerEvents: "auto",
      })),
    });
    const live = (next: (tick: number) => VomScene) => {
      let tick = 0;
      vi.mocked(handleSnapshot).mockImplementation(async (_m, _p, deps) => {
        deps!.onScene?.(next(tick++));
        return { text: "Continue", ref_count: 1, tab_id: 7, truncated: false };
      });
      vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
        options?.onScene?.(next(tick++));
        return {} as Awaited<ReturnType<typeof captureVomObservation>>;
      });
    };
    const act = (f: Awaited<ReturnType<typeof fixture>>, context: string, dependsOn?: string[]) =>
      f.controller.run(
        {
          id: "live",
          method: "tool.click",
          params: {
            session_id: "shared",
            tab_id: 7,
            context_id: context,
            ref: "e4",
            ...(dependsOn ? { depends_on: dependsOn } : {}),
          },
        },
        f.cdp,
        f.abort.signal,
        (runner) => runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" }),
      ) as Promise<Record<string, any>>;
    // Every mutation of the live region also bumps the structure counter.
    const cycle = async (
      f: Awaited<ReturnType<typeof fixture>>,
      context: string,
      deps?: string[],
    ) => {
      f.change({ structure: f.controller.view(7)!.revision + 100 });
      return act(f, context, deps);
    };
    afterEach(() => {
      vi.mocked(handleSnapshot).mockReset();
      vi.mocked(captureVomObservation).mockReset();
      vi.mocked(resolveActionTarget).mockReset();
    });
    type Spec = [id: number, parent: number | null, role: string, extra?: Record<string, unknown>];
    // Builds a scene from compact node specs; `tick` drives the live text.
    const page = (specs: (tick: number) => Spec[]) => (tick: number) => ({
      viewport: { width: 800, height: 600 },
      nodes: specs(tick).map(([id, parentId, role, extra]) => ({
        id,
        parentId,
        backendNodeId: id,
        frameId: "frame",
        tag: role,
        role,
        name: "",
        rect: { x: 0, y: 0, w: 20, h: 20 },
        paintOrder: 1,
        position: "static",
        pointerEvents: "auto",
        ...extra,
      })),
    });
    // Resolves "eN" refs to backend node N.
    const refs = () =>
      vi.mocked(resolveActionTarget).mockImplementation(async (_c, _s, _t, params) => {
        const backendNodeId = Number((params as { ref?: string }).ref?.replace(/^@?e/, ""));
        return {
          backendNodeId,
          frameId: "frame",
          handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId },
          tab: { tabId: 7 },
        } as Awaited<ReturnType<typeof resolveActionTarget>>;
      });
    const run = (
      f: Awaited<ReturnType<typeof fixture>>,
      context: string,
      action: { ref?: string; dependsOn?: string[]; key?: string; to?: string },
    ) => {
      f.change({ structure: f.controller.view(7)!.revision + 100 });
      return f.controller.run(
        {
          id: "live",
          method: action.to ? "tool.drag" : action.key ? "tool.press" : "tool.click",
          params: {
            session_id: "shared",
            tab_id: 7,
            context_id: context,
            ...(action.to
              ? { source: { ref: action.ref }, target: { ref: action.to } }
              : action.ref
                ? { ref: action.ref }
                : {}),
            ...(action.key ? { key: action.key } : {}),
            ...(action.dependsOn ? { depends_on: action.dependsOn } : {}),
          },
        },
        f.cdp,
        f.abort.signal,
        (runner) => runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" }),
      ) as Promise<Record<string, any>>;
    };
    const changed = "The action's observed content changed; synchronize and replan";
    /** One learning refusal, then `attempts` fresh-sync actions all succeed. */
    const learnsThenActs = async (
      build: (tick: number) => VomScene,
      action: { ref?: string; dependsOn?: string[]; to?: string },
      attempts = 2,
    ) => {
      live(build);
      refs();
      const f = await fixture();
      expect((await run(f, f.first.context_id, action)).message).toContain("changed by itself");
      for (let attempt = 0; attempt < attempts; attempt++)
        expect(await run(f, (await f.command("sync")).context_id, action)).toEqual({});
      expect(f.native).toHaveBeenCalledTimes(attempts);
    };
    /** Every fresh-sync action keeps being refused without dispatching input. */
    const keepsRefusing = async (
      build: (tick: number) => VomScene,
      action: { ref?: string; dependsOn?: string[]; key?: string; to?: string },
    ) => {
      live(build);
      refs();
      const f = await fixture();
      for (let attempt = 0, context = f.first.context_id; attempt < 3; attempt++) {
        expect(await run(f, context, action)).toMatchObject({
          data: { reason: "cooperation_sync_required", effect_state: "none" },
        });
        context = (await f.command("sync")).context_id;
      }
      expect(f.native).not.toHaveBeenCalled();
    };
    const clock = (tick: number) => `10:00:0${tick}`;

    it("learns unrelated live text for a drag while protecting both endpoints", () =>
      learnsThenActs(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "region", { name: "Source" }],
          [3, 2, "button", { name: "Card" }],
          [5, 1, "region", { name: "Destination" }],
          [6, 5, "button", { name: "Drop here" }],
          [4, 1, "span", { text: clock(tick) }],
        ]),
        { ref: "e3", to: "e6" },
      ));
    it("keeps a drag destination exact when dependencies mention only its source", () =>
      keepsRefusing(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "region", { name: "Source" }],
          [3, 2, "button", { name: "Card" }],
          [5, 1, "region", { name: "Destination" }],
          [6, 5, "button", { name: "Drop here" }],
          [7, 5, "span", { text: clock(tick) }],
        ]),
        { ref: "e3", to: "e6", dependsOn: ["e3"] },
      ));

    it("tolerates a clock beside a button directly inside <main>", () =>
      learnsThenActs(
        page((tick) => [
          [1, null, "main"],
          [3, 1, "button", { name: "Buy" }],
          [4, 1, "span", { text: clock(tick) }],
        ]),
        { ref: "e3" },
      ));

    it("tolerates a clock on a page without any landmark", () =>
      learnsThenActs(
        page((tick) => [
          [1, null, "body"],
          [3, 1, "button", { name: "Buy" }],
          [4, 1, "span", { text: clock(tick) }],
        ]),
        { ref: "e3" },
      ));

    it("tolerates a clock that mirrors its time into aria-label and title", () =>
      learnsThenActs(
        page((tick) => [
          [1, null, "body"],
          [2, 1, "form"],
          [3, 2, "button", { name: "Continue" }],
          [
            4,
            1,
            "timer",
            { text: clock(tick), attrs: { "aria-label": clock(tick), title: clock(tick) } },
          ],
        ]),
        { ref: "e3" },
      ));

    it("lets declared dependencies coexist with a clock in the target's <main>", () =>
      learnsThenActs(
        page((tick) => [
          [1, null, "main"],
          [3, 1, "button", { name: "Buy" }],
          [4, 1, "span", { text: clock(tick) }],
          [5, null, "form"],
          [6, 5, "textbox", { name: "Quantity", value: "1" }],
        ]),
        { ref: "e3", dependsOn: ["e6"] },
      ));

    it("never learns text that changed alongside human input", async () => {
      live((tick) => scene(`10:00:0${tick}`));
      const f = await fixture();
      // The person acts on the page while the clock ticks.
      f.change({ human: 1, structure: 50 });
      expect(await act(f, f.first.context_id)).toMatchObject({
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
      // Nothing was learned: the next tick is reported as new page activity.
      const synced = await f.command("sync");
      expect((await cycle(f, synced.context_id)).message).toContain("changed by itself");
      expect(f.native).not.toHaveBeenCalled();
    });

    it("never tolerates key presses or other actions without a resolved target", () =>
      keepsRefusing(
        page((tick) => [
          [1, null, "main"],
          [3, 1, "button", { name: "Buy" }],
          [4, 1, "span", { text: clock(tick) }],
        ]),
        { key: "Enter" },
      ));

    it("keeps a learned node exact for a later key press on its form", async () => {
      // Clicking Continue in form A learns the price in form B; Enter on the
      // focused form B must still require the price observed at sync.
      live(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "form", { name: "A" }],
          [4, 2, "button", { name: "Continue" }],
          [6, 1, "form", { name: "B" }],
          [7, 6, "span", { text: `$${100 + tick}` }],
          [8, 6, "button", { name: "Pay" }],
        ]),
      );
      refs();
      const f = await fixture();
      expect((await run(f, f.first.context_id, { ref: "e4" })).message).toContain(
        "changed by itself",
      );
      expect(await run(f, (await f.command("sync")).context_id, { key: "Enter" })).toMatchObject({
        message: changed,
        data: { effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
    });

    it("never tolerates changes to the target or its contents", async () => {
      await keepsRefusing(
        page((tick) => [
          [1, null, "main"],
          [3, 1, "button", { name: `Buy for $${100 + tick}` }],
          [4, 1, "span", { text: clock(tick) }],
        ]),
        { ref: "e3" },
      );
      await keepsRefusing(
        page((tick) => [
          [1, null, "main"],
          [3, 1, "button", { name: "Buy" }],
          [4, 3, "span", { text: `$${100 + tick}` }],
        ]),
        { ref: "e3" },
      );
    });

    it("keeps a countdown inside the target's own form exact", () =>
      keepsRefusing(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "form"],
          [3, 2, "button", { name: "Pay" }],
          [4, 2, "span", { text: `Expires in 0:0${9 - tick}` }],
        ]),
        { ref: "e3" },
      ));

    it("keeps a learned node exact when it shares a card with a later target", async () => {
      // The price sits in an <article> card next to its Buy button.
      live(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "button", { name: "Refresh" }],
          [5, 1, "article"],
          [6, 5, "span", { text: `$${100 + tick}` }],
          [7, 5, "button", { name: "Buy" }],
        ]),
      );
      refs();
      const f = await fixture();
      expect((await run(f, f.first.context_id, { ref: "e2" })).message).toContain(
        "changed by itself",
      );
      expect(await run(f, (await f.command("sync")).context_id, { ref: "e2" })).toEqual({});
      expect(await run(f, (await f.command("sync")).context_id, { ref: "e7" })).toMatchObject({
        message: changed,
      });
      expect(f.native).toHaveBeenCalledOnce();
    });

    it("reports a ticking clock once instead of refusing every sync and action", async () => {
      live((tick) => scene(`10:00:0${tick}`));
      const f = await fixture();
      const refused = await cycle(f, f.first.context_id);
      expect(refused).toMatchObject({
        message: expect.stringContaining('"10:00:00" → "10:00:01"'),
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(refused.message).toContain("--depends-on");
      expect(f.native).not.toHaveBeenCalled();
      for (let attempt = 0; attempt < 3; attempt++) {
        const synced = await f.command("sync");
        expect(synced.context_id).toBeTruthy();
        expect(await cycle(f, synced.context_id)).toEqual({});
      }
      expect(f.native).toHaveBeenCalledTimes(3);
    });

    it("keeps refusing when the action's own region changes", async () => {
      live((tick) => scene("10:00:00", `Pay ${tick}`));
      const f = await fixture();
      for (let attempt = 0, context = f.first.context_id; attempt < 2; attempt++) {
        expect(await cycle(f, context)).toMatchObject({
          message: "The action's observed content changed; synchronize and replan",
        });
        context = (await f.command("sync")).context_id;
      }
      expect(f.native).not.toHaveBeenCalled();
    });

    it("still refuses new content beside a tolerated clock", async () => {
      live((tick) => scene(`10:00:0${tick}`, "Continue", tick >= 3));
      const f = await fixture();
      expect((await cycle(f, f.first.context_id)).message).toContain("changed by itself");
      const synced = await f.command("sync");
      expect(await cycle(f, synced.context_id)).toMatchObject({
        message: "The action's observed content changed; synchronize and replan",
      });
      expect(f.native).not.toHaveBeenCalled();
    });

    it("keeps explicit dependencies exact after learning page activity", async () => {
      live((tick) => scene(`10:00:0${tick}`));
      vi.mocked(resolveActionTarget).mockImplementation(async (_c, _s, _t, params) => {
        const backendNodeId = (params as { ref?: string }).ref === "e5" ? 5 : 4;
        return {
          backendNodeId,
          frameId: "frame",
          handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId },
          tab: { tabId: 7 },
        } as Awaited<ReturnType<typeof resolveActionTarget>>;
      });
      const f = await fixture();
      expect((await cycle(f, f.first.context_id)).message).toContain("changed by itself");
      const synced = await f.command("sync");
      expect(await cycle(f, synced.context_id, ["e5"])).toMatchObject({
        message: "The action's observed content changed; synchronize and replan",
      });
      expect(f.native).not.toHaveBeenCalled();
    });

    it.each([
      ["e5"],
      ["e4", "e5"],
      ["e5", "e4"],
    ])("keeps every untargeted key dependency exact after learning: %j", async (...dependsOn) => {
      live((tick) => scene(`10:00:0${tick}`));
      refs();
      const f = await fixture();
      expect((await run(f, f.first.context_id, { ref: "e4" })).message).toContain(
        "changed by itself",
      );
      expect(
        await run(f, (await f.command("sync")).context_id, {
          key: "Space",
          dependsOn,
        }),
      ).toMatchObject({ message: changed, data: { effect_state: "none" } });
      expect(f.native).not.toHaveBeenCalled();
    });

    it.each([
      "focused",
      "unobserved",
      "ambiguous",
    ])("protects %s keyboard recipients independently of declared dependencies", async (focus) => {
      live(
        page((tick) => [
          [1, null, "main"],
          [2, 1, "form"],
          [4, 2, "button", { name: "Pause" }],
          [6, 1, "form"],
          [7, 6, "span", { text: `$${100 + tick}` }],
          [8, 6, "button", { name: "Buy", focused: focus !== "unobserved" }],
          ...(focus === "ambiguous"
            ? [[9, 1, "button", { name: "Other", focused: true }] as Spec]
            : []),
        ]),
      );
      refs();
      const f = await fixture({ sync: false });
      f.change({ focus: "buy", focusIsDocument: false }, false);
      const synced = await f.command("sync");
      expect(await run(f, synced.context_id, { key: "Enter", dependsOn: ["e4"] })).toMatchObject({
        message: changed,
        data: { effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
    });

    it("checks untargeted scripts against their declared dependencies", async () => {
      live((tick) => scene(`10:00:0${tick}`));
      refs();
      const f = await fixture();
      f.change({ structure: 100 });
      const result = await f.controller.run(
        {
          id: "script",
          method: "tool.evaluate",
          params: {
            session_id: "shared",
            tab_id: 7,
            context_id: f.first.context_id,
            expression: "buy()",
            depends_on: ["e4"],
          },
        },
        f.cdp,
        f.abort.signal,
        (runner) => runner.send(7, "Runtime.evaluate", { expression: "buy()" }),
      );
      expect(result).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
    });

    it("does not let a refused context retry with newly learned tolerance", async () => {
      live((tick) => scene(`10:00:0${tick}`));
      const f = await fixture();
      expect((await cycle(f, f.first.context_id)).message).toContain("changed by itself");
      expect(await cycle(f, f.first.context_id)).toMatchObject({
        message: "This action requires the context returned by the latest cooperate sync",
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
      // The fresh observation activates the learned clock, preserving the loop fix.
      const synced = await f.command("sync");
      expect(await cycle(f, synced.context_id)).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
    });

    it("keeps a learned node exact when it belongs to a later action's region", async () => {
      // Form A holds Continue (4); form B holds a changing price (7) and Pay (8).
      const shop = (price: string): VomScene => ({
        viewport: { width: 800, height: 600 },
        nodes: [
          { id: 1, parentId: null, tag: "main", name: "", role: "main" },
          { id: 2, parentId: 1, tag: "form", name: "A", role: "form" },
          { id: 4, parentId: 2, tag: "button", name: "Continue", role: "button" },
          { id: 6, parentId: 1, tag: "form", name: "B", role: "form" },
          { id: 7, parentId: 6, tag: "span", name: "", text: price },
          { id: 8, parentId: 6, tag: "button", name: "Pay", role: "button" },
        ].map((node) => ({
          ...node,
          backendNodeId: node.id,
          frameId: "frame",
          rect: { x: 0, y: 0, w: 20, h: 20 },
          paintOrder: 1,
          position: "static",
          pointerEvents: "auto",
        })),
      });
      live((tick) => shop(`$${100 + tick}`));
      vi.mocked(resolveActionTarget).mockImplementation(async (_c, _s, _t, params) => {
        const backendNodeId = (params as { ref?: string }).ref === "e8" ? 8 : 4;
        return {
          backendNodeId,
          frameId: "frame",
          handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId },
          tab: { tabId: 7 },
        } as Awaited<ReturnType<typeof resolveActionTarget>>;
      });
      const click = (f: Awaited<ReturnType<typeof fixture>>, context: string, ref: string) => {
        f.change({ structure: f.controller.view(7)!.revision + 100 });
        return f.controller.run(
          {
            id: "shop",
            method: "tool.click",
            params: { session_id: "shared", tab_id: 7, context_id: context, ref },
          },
          f.cdp,
          f.abort.signal,
          (runner) => runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" }),
        ) as Promise<Record<string, any>>;
      };
      const f = await fixture();
      // Acting in form A learns the price in form B as page activity.
      expect((await click(f, f.first.context_id, "e4")).message).toContain("changed by itself");
      // Form A actions now tolerate the price...
      expect(await click(f, (await f.command("sync")).context_id, "e4")).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
      // ...but paying in form B still requires the price observed at sync.
      expect(await click(f, (await f.command("sync")).context_id, "e8")).toMatchObject({
        message: "The action's observed content changed; synchronize and replan",
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).toHaveBeenCalledOnce();
    });
  });
  it("uses updated field evidence after a delta when a later cosmetic mutation occurs", async () => {
    const scene = (value: string): VomScene => ({
      viewport: { width: 800, height: 600 },
      nodes: [
        {
          id: 1,
          parentId: null,
          backendNodeId: 1,
          frameId: "frame",
          tag: "input",
          role: "textbox",
          name: "City",
          value,
          rect: { x: 0, y: 0, w: 20, h: 20 },
          paintOrder: 1,
          position: "static",
          pointerEvents: "auto",
        },
      ],
    });
    vi.mocked(handleSnapshot).mockImplementationOnce(async (_m, _p, deps) => {
      deps!.onScene?.(scene("Shanghai"));
      return { text: "City Shanghai", ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
      options?.onScene?.(scene("Beijing"));
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
    const f = await fixture();
    f.change({ fields: [{ id: "1", label: "City", value: "Beijing" }] });
    const updated = await f.command("sync");
    expect(updated).toMatchObject({ kind: "delta", changes: [{ value: "Beijing" }] });
    expect(handleSnapshot).toHaveBeenCalledTimes(1);
    f.change({ structure: 1 });
    expect(await f.act(updated.context_id)).toEqual({});
    expect(f.native).toHaveBeenCalledOnce();
  });
  it("reobserves if structural content changes while preparing a field delta", async () => {
    const f = await fixture();
    f.change({ fields: [{ label: "City", value: "Beijing" }] });
    vi.mocked(captureVomObservation).mockImplementationOnce(async () => {
      f.change({ structure: 1 });
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
    expect(await f.command("sync")).toMatchObject({
      data: { reason: "cooperation_sync_required" },
    });
    expect(await f.command("sync")).toMatchObject({ kind: "baseline" });
  });
  it("does not misreport a document invalidation as human input", async () => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async () => {
      f.controller.invalidate(7);
      return { code: "cdp_failed", message: "document changed" };
    });
    expect(result).toMatchObject({
      message: "Page interaction coverage changed; wait and synchronize",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });
  it.each([
    "tool.navigate",
    "tool.navigate_back",
    "tool.navigate_forward",
    "tool.reload",
  ])("returns a completed %s receipt while invalidating its old context", async (method) => {
    const f = await fixture();
    const receipt = { tab_id: 7, final_url: "https://fixture.test/next", reached: "load" };
    const result = await f.act(
      f.first.context_id,
      async (runner) => {
        await runner.send(7, "Page.navigate", { url: receipt.final_url });
        // The completed navigation may replace media before the old document
        // disappears; that is its effect, not grounds to revoke its receipt.
        f.change({
          media: [
            { id: "next", src: "next.webm", currentSrc: "next.webm", srcObject: null, sources: [] },
          ],
        });
        f.controller.invalidate(7);
        f.change({ document: "doc-b" });
        return receipt;
      },
      method,
    );
    expect(result).toEqual(receipt);
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    expect(f.native).toHaveBeenCalledOnce();
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id)).toEqual({});
  });
  it.each([
    "before-release",
    "after-release",
  ])("preserves a completed click when navigation invalidates its document %s", async (navigation) => {
    const f = await fixture();
    const receipt = { tab_id: 7, used_ref: "e1", x: 4, y: 5 };
    const result = await f.act(f.first.context_id, async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        x: 4,
        y: 5,
      });
      if (navigation === "before-release") f.controller.invalidate(7);
      await runner.send(7, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        x: 4,
        y: 5,
      });
      if (navigation === "after-release") f.controller.invalidate(7);
      return receipt;
    });
    expect(result).toEqual(receipt);
    expect(f.native).toHaveBeenCalledTimes(2);
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id)).toEqual({});
  });
  it.each([
    "human",
    "hold",
    "stop",
    "cancel",
    "failed-release",
    "more-input",
  ])("does not hide %s after a navigating click", async (intervention) => {
    const f = await fixture();
    const result = await f.act(f.first.context_id, async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        x: 4,
        y: 5,
      });
      f.controller.invalidate(7);
      if (intervention === "human") f.change({ human: 1, lastInput: 10000 });
      if (intervention === "hold")
        await f.controller.control(7, f.controller.view(7)!.revision, "hold");
      if (intervention === "stop") f.controller.stopSession("shared");
      if (intervention === "cancel") f.abort.abort();
      if (intervention === "failed-release")
        return { code: "cdp_failed", message: "release failed" };
      await runner.send(7, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        x: 4,
        y: 5,
      });
      if (intervention === "more-input")
        await runner.send(7, "Input.insertText", { text: "stale" });
      return { tab_id: 7, x: 4, y: 5 };
    });
    expect(result).toMatchObject({
      code:
        intervention === "cancel"
          ? "cancelled"
          : intervention === "stop"
            ? "user_aborted"
            : "permission_denied",
      data: { effect_state: "unknown" },
    });
    expect(f.native).toHaveBeenCalledTimes(intervention === "failed-release" ? 1 : 2);
  });
  it("preserves a completed Enter submission after its document is replaced", async () => {
    const f = await fixture();
    const receipt = { tab_id: 7, key: "Enter", code: "Enter", modifiers: [] };
    const result = await f.act(
      f.first.context_id,
      async (runner) => {
        await runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter" });
        await runner.send(7, "Input.dispatchKeyEvent", { type: "char", key: "Enter", text: "\r" });
        f.controller.invalidate(7);
        await runner.send(7, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" });
        return receipt;
      },
      "tool.press",
    );
    expect(result).toEqual(receipt);
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id)).toEqual({});
  });
  it.each([
    "tool.drag",
    "tool.select",
  ])("preserves completed %s receipts after navigation", async (method) => {
    const f = await fixture();
    const receipt = { tab_id: 7 };
    const result = await f.act(
      f.first.context_id,
      async (runner) => {
        if (method === "tool.drag") {
          await runner.send(7, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            button: "left",
            x: 4,
            y: 5,
          });
          await runner.send(7, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            button: "left",
            x: 10,
            y: 5,
          });
        } else {
          await runner.beginDomMutation?.();
          await runner.send(7, "Runtime.callFunctionOn", {
            objectId: "select",
            functionDeclaration: "function() { this.dispatchEvent(new Event('change')); }",
          });
        }
        f.controller.invalidate(7);
        return receipt;
      },
      method,
    );
    expect(result).toEqual(receipt);
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id)).toEqual({});
  });
  it("still blocks input after a navigation invalidates the action's document", async () => {
    const f = await fixture();
    const result = await f.act(
      f.first.context_id,
      async (runner) => {
        await runner.send(7, "Page.navigate", { url: "https://fixture.test/next" });
        f.controller.invalidate(7);
        return runner.send(7, "Input.insertText", { text: "stale" });
      },
      "tool.navigate",
    );
    expect(result).toMatchObject({
      code: "permission_denied",
      data: { effect_state: "unknown" },
    });
    expect(f.native).toHaveBeenCalledOnce();
  });
  it.each([
    "human",
    "hold",
    "stop",
    "cancel",
  ])("does not treat a completed navigation as authority to ignore %s intervention", async (intervention) => {
    const f = await fixture();
    const result = await f.act(
      f.first.context_id,
      async (runner) => {
        await runner.send(7, "Page.navigate", { url: "https://fixture.test/next" });
        f.controller.invalidate(7);
        if (intervention === "human") f.change({ human: 1, lastInput: 10000 });
        if (intervention === "hold")
          await f.controller.control(7, f.controller.view(7)!.revision, "hold");
        if (intervention === "stop") f.controller.stopSession("shared");
        if (intervention === "cancel") f.abort.abort();
        return { tab_id: 7, final_url: "https://fixture.test/next", reached: "load" };
      },
      "tool.navigate",
    );
    expect(result).toMatchObject({
      code:
        intervention === "cancel"
          ? "cancelled"
          : intervention === "stop"
            ? "user_aborted"
            : "permission_denied",
      data: { effect_state: "unknown" },
    });
    expect(f.native).toHaveBeenCalledOnce();
  });
  it("reports loading frames as not ready and recovers on the next wait", async () => {
    const f = await fixture();
    f.readFrames.mockRejectedValueOnce(new Error("frame is loading"));
    expect(await f.command("wait")).toMatchObject({ ready: false, state: { mode: "unavailable" } });
    expect(await f.command("wait")).toMatchObject({ ready: true });
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
  });
  it.each([
    "loading",
    "frame_unobservable",
    "page_load_failed",
  ] as const)("returns a pre-execution read error when context refresh fails with %s", async (reason) => {
    const f = await fixture();
    const frames = [{ frame_id: 3, url: "https://frame.test" }];
    f.readFrames.mockRejectedValueOnce(
      reason === "loading"
        ? new Error("frame is loading")
        : new FrameCollectionError(reason, frames),
    );
    const invoke = vi.fn(async () => ({ scope: "current_dom" }));
    const request = {
      id: "read",
      method: "tool.read",
      params: { session_id: "shared", tab_id: 7, context_id: f.first.context_id },
    };
    expect(await f.controller.run(request, f.cdp, f.abort.signal, invoke)).toMatchObject({
      code: "permission_denied",
      data: {
        reason: reason === "loading" ? "control_context_invalid" : reason,
        effect_state: "none",
        ...(reason === "loading" ? { phase: "control" } : { frames }),
      },
    });
    expect(f.controller.view(7)?.mode).toBe("unavailable");
    expect(await f.controller.run(request, f.cdp, f.abort.signal, invoke)).toMatchObject({
      data: { reason: "control_context_invalid", effect_state: "none" },
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
    // A passive read remains possible, but cannot renew the revoked context.
    f.readFrames.mockClear();
    expect(
      await f.controller.run(
        { ...request, params: { session_id: "shared", tab_id: 7 } },
        f.cdp,
        f.abort.signal,
        invoke,
      ),
    ).toEqual({ scope: "current_dom" });
    expect(f.readFrames).not.toHaveBeenCalled();
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
  });
  it("keeps an explicit human hold visible while navigation makes collection unavailable", async () => {
    const f = await fixture();
    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    f.controller.invalidate(7);
    f.readFrames.mockRejectedValueOnce(new Error("frame is loading"));
    expect(await f.command("wait")).toMatchObject({ ready: false, state: { mode: "held" } });
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    expect(f.native).not.toHaveBeenCalled();
  });
  it.each([
    "frame_unobservable",
    "page_load_failed",
  ] as const)("returns %s immediately from sync, wait and actions without granting control", async (reason) => {
    const f = await fixture();
    f.readFrames.mockRejectedValue(
      new FrameCollectionError(reason, [{ frame_id: 3, url: "https://frame.test" }]),
    );
    for (const action of ["sync", "wait"] as const)
      expect(await f.command(action)).toMatchObject({
        code: "permission_denied",
        data: {
          reason,
          effect_state: "none",
          frames: [{ frame_id: 3, url: "https://frame.test" }],
        },
      });
    expect(await f.act()).toMatchObject({ data: { reason, effect_state: "none" } });
    expect(f.controller.view(7)?.mode).toBe("unavailable");
    expect(f.native).not.toHaveBeenCalled();
  });
  it("names a silent frame on action, sync and tab refusals while keeping them retryable", async () => {
    const f = await fixture();
    const collect = f.readFrames.getMockImplementation()!;
    const silent = { frame_id: 3, url: "https://frame.test/widget" };
    const retryable = {
      reason: "cooperation_sync_required",
      effect_state: "none",
      recovery: expect.stringContaining("stop the session, which also returns borrowed tabs"),
    };
    f.readFrames.mockRejectedValue(new FrameUnresponsiveError([silent]));
    expect(await f.act()).toMatchObject({ data: { effect_state: "none", frames: [silent] } });
    expect(await f.command("sync")).toMatchObject({
      code: "permission_denied",
      message: "A page frame is not responding: 3 (https://frame.test/widget)",
      data: { ...retryable, frames: [silent] },
    });
    // Unlike a permanent frame failure, wait keeps polling a frame that may be busy.
    expect(await f.command("wait")).toMatchObject({ ready: false, state: { mode: "unavailable" } });
    const invoke = vi.fn();
    expect(
      await f.controller.run(
        { id: "return", method: "tool.tab_return", params: { session_id: "shared", tab_id: 7 } },
        f.cdp,
        f.abort.signal,
        invoke,
      ),
    ).toMatchObject({
      code: "permission_denied",
      data: { ...retryable, frames: [{ tab_id: 7, ...silent }] },
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
    // A successful collection forgets the silent frame.
    f.readFrames.mockImplementation(collect);
    expect(await f.command("sync")).toHaveProperty("context_id");
    f.readFrames.mockRejectedValueOnce(new Error("frame is loading"));
    const loading = await f.command("sync");
    expect(loading).toMatchObject({ data: { reason: "cooperation_sync_required" } });
    expect(loading.data).not.toHaveProperty("frames");
  });
  it("exposes skipped frame gaps and leaves the policy unset until a successful sync", async () => {
    const f = await fixture({ sync: false });
    const collection = await f.readFrames();
    collection.gaps = [{ frame_id: 3, url: "http://127.0.0.1:9/ad", reason: "load_error" }];
    f.readFrames.mockImplementation(async () => structuredClone(collection));
    expect(await f.command("status")).toMatchObject({
      control_policy: null,
      frame_gaps: collection.gaps,
    });
    expect(await f.command("wait")).toMatchObject({ control_policy: null, ready: true });
    expect(await f.command("sync")).toMatchObject({
      control_policy: "strict",
      frame_gaps: collection.gaps,
      context_id: expect.any(String),
    });
    expect(await f.command("status")).toMatchObject({ control_policy: "strict" });
  });
  it("fails closed when any frame is inaccessible and preserves a page the person touched", async () => {
    const f = await fixture();
    f.change({ human: 1 });
    f.readFrames.mockRejectedValueOnce(new Error("missing frame"));
    expect(await f.act()).toMatchObject({ code: "permission_denied" });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(false);
    expect(f.ctx.observedTabs?.has(7)).toBe(true);
  });
  it("keeps passive reads free of background focus preparation", async () => {
    const f = await fixture();
    const invoke = vi.fn(async () => ({}));
    expect(await f.act(f.first.context_id, invoke, "tool.evaluate")).toEqual({});
    expect(invoke).toHaveBeenCalledOnce();
    await f.act(
      undefined,
      async (cdp) => {
        expect(cdp.acquireBackgroundExecution).toBeUndefined();
        return {};
      },
      "tool.snapshot",
    );
  });
});

describe("shared task routing and lifetime", () => {
  it("keeps wait, sync, observation and help on the task tab after a human switches tabs", async () => {
    const f = await fixture();
    const original = { id: 7, windowId: 100, active: false, url: "https://fixture.test" };
    const other = { id: 8, windowId: 100, active: true, url: "https://unrelated.test" };
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => (id === 7 ? original : other),
        query: async () => [other],
      },
    });
    for (const action of ["wait", "sync", "status"] as const) {
      const result = await f.controller.command(
        { session_id: "shared", action, timeout_ms: 0 },
        f.cdp,
        f.abort.signal,
      );
      expect(result).toMatchObject({ tab_id: 7 });
      expect(result).not.toHaveProperty("code");
    }
    for (const method of ["tool.snapshot", "tool.request_help"]) {
      const request = { id: method, method, params: { session_id: "shared" } };
      const invoke = vi.fn(async () => ({}));
      await f.controller.run(request, f.cdp, f.abort.signal, invoke);
      expect(invoke).toHaveBeenCalledOnce();
      expect(request.params).toMatchObject({ tab_id: 7 });
    }
  });

  it("never falls through to the active page when the shared task page closes", async () => {
    const f = await fixture();
    f.controller.releaseTab(7);
    f.sessions.forgetClosedTab(7);
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => {
          if (id === 7) throw new Error("No tab");
          return { id, windowId: 100 };
        },
        query: async () => [{ id: 8, windowId: 100, active: true }],
      },
    });
    expect(
      await f.controller.command({ session_id: "shared", action: "sync" }, f.cdp, f.abort.signal),
    ).toMatchObject({ code: "not_found" });
    const invoke = vi.fn();
    await f.controller.run(
      { id: "read", method: "tool.snapshot", params: { session_id: "shared" } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(await f.act()).toHaveProperty("code");
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", false);
    f.controller.release("shared");
    expect(f.controller.hasSession("shared")).toBe(false);
  });

  it("retains the session until its last live shared page ends and accepts an explicit replacement", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.add(8);
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id, windowId: 100, url: "https://fixture.test" }) },
    });
    await f.controller.command(
      { session_id: "shared", action: "enable", tab_id: 8 },
      f.cdp,
      f.abort.signal,
    );
    await f.controller.control(8, f.controller.view(8)!.revision, "hold");
    f.controller.releaseTab(7);
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", true);
    expect(
      await f.controller.command({ session_id: "shared", action: "status" }, f.cdp, f.abort.signal),
    ).toMatchObject({ tab_id: 8 });
    f.controller.stopSession("shared");
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", false);
    expect(
      await f.controller.command({ session_id: "shared", action: "sync" }, f.cdp, f.abort.signal),
    ).toMatchObject({ code: "user_aborted" });
    f.controller.release("shared");
    expect(f.controller.enabled(8)).toBe(false);
  });
});

describe("cooperation is the session default", () => {
  it("pins the initial tab at creation and begins collecting before the first sync", async () => {
    const f = await fixture({ sync: false });
    expect(f.controller.hasSession("shared")).toBe(true);
    expect(f.controller.enabled(7)).toBe(true);
    await f.controller.observeTab(7);
    expect(f.readFrames).toHaveBeenCalledOnce();
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
    f.change({ human: 1, editing: true, fields: [{ label: "City", value: "Beijing" }] });
    expect(await f.command("wait")).toMatchObject({ ready: false });
    const invoke = vi.fn();
    expect(
      await f.controller.run(
        { id: "click", method: "tool.click", params: { session_id: "shared", selector: "button" } },
        f.cdp,
        f.abort.signal,
        invoke,
      ),
    ).toMatchObject({ data: { reason: "cooperation_sync_required" } });
    expect(invoke).not.toHaveBeenCalled();
    f.change({ editing: false });
    f.advance();
    expect(await f.command("sync")).toMatchObject({
      kind: "baseline",
      context_id: expect.any(String),
    });
  });

  it("allows only the pristine blank tab's first navigation without a context", async () => {
    const f = await fixture({ url: "about:blank", sync: false });
    const request = { id: "navigate", method: "tool.navigate", params: { session_id: "shared" } };
    const navigate = (cdp: CdpRunner) =>
      cdp.send(7, "Page.navigate", { url: "https://fixture.test" });
    expect(await f.controller.run(request, f.cdp, f.abort.signal, navigate)).toEqual({});
    expect(f.native).toHaveBeenCalledOnce();
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(true);
    expect(await f.controller.run(request, f.cdp, f.abort.signal, navigate)).toMatchObject({
      data: { reason: "cooperation_sync_required" },
    });
    expect(f.native).toHaveBeenCalledOnce();
  });

  it.each([
    { expect: [{ target: "#ready", field: "exists", equals: true }] },
    { expect: [] },
    { observation_id: "unobserved" },
    { depends_on: ["#ready"] },
  ])("does not discard explicit bootstrap conditions %j", async (metadata) => {
    const f = await fixture({ url: "about:blank", sync: false });
    const invoke = vi.fn(async () => ({}));
    for (const method of ["tool.navigate", "tool.emulate", "tool.window_resize", "tool.tab_close"])
      expect(
        await f.controller.run(
          { id: "bootstrap", method, params: { session_id: "shared", ...metadata } },
          f.cdp,
          f.abort.signal,
          invoke,
        ),
      ).toMatchObject({
        code: "invalid_params",
        data: { phase: "precondition", effect_state: "none" },
      });
    expect(invoke).not.toHaveBeenCalled();
    expect(f.readFrames).not.toHaveBeenCalled();
    expect(
      await f.controller.run(
        { id: "navigate", method: "tool.navigate", params: { session_id: "shared" } },
        f.cdp,
        f.abort.signal,
        (runner) => runner.send(7, "Page.navigate", { url: "https://fixture.test" }),
      ),
    ).toEqual({});
    expect(f.native).toHaveBeenCalledOnce();
  });

  it.each([
    "about:blank",
    "",
  ])("keeps initial setup available while the blank page is committing (url=%s)", async (url) => {
    const f = await fixture({ url, sync: false });
    f.tab.pendingUrl = "about:blank";
    f.readFrames.mockRejectedValue(new Error("No observable document"));
    await f.controller.observeTab(7);
    expect(
      await f.controller.run(
        { id: "emulate", method: "tool.emulate", params: { session_id: "shared" } },
        f.cdp,
        f.abort.signal,
        (runner) =>
          runner.send(7, "Emulation.setDeviceMetricsOverride", { width: 390, height: 844 }),
      ),
    ).toEqual({});
    expect(f.readFrames).not.toHaveBeenCalled();
    expect(f.native).toHaveBeenCalledOnce();
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(true);
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
  });

  it("lets a never-navigated blank session expire without losing its pinned target", async () => {
    const f = await fixture({ url: "about:blank", sync: false });
    await f.controller.observeTab(7);
    expect(f.readFrames).not.toHaveBeenCalled();
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
    const other = { id: 8, windowId: 100, active: true, url: "https://other.test" };
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => (id === 7 ? f.tab : other), query: async () => [other] },
    });
    const request = { id: "read", method: "tool.snapshot", params: { session_id: "shared" } };
    await f.controller.run(request, f.cdp, f.abort.signal, async () => ({}));
    expect(request.params).toMatchObject({ tab_id: 7 });
  });

  it.each([
    "before",
    "prepare",
    "dispatch",
  ])("does not overwrite a human navigation at %s", async (phase) => {
    const f = await fixture({ url: "about:blank", sync: false });
    const moved = () => {
      f.tab.url = "https://human-progress.test";
      f.controller.invalidate(7);
    };
    if (phase === "before") moved();
    if (phase === "dispatch") f.beforeDispatch(async () => moved());
    const result = await f.controller.run(
      { id: "navigate", method: "tool.navigate", params: { session_id: "shared" } },
      f.cdp,
      f.abort.signal,
      async (runner) => {
        if (phase === "prepare") moved();
        return runner.send(7, "Page.navigate", { url: "https://old-plan.test" });
      },
    );
    expect(result).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.tab.url).toBe("https://human-progress.test");
  });

  it.each([
    false,
    true,
  ])("fences typed device setup when human navigation intervenes (partial=%s)", async (partial) => {
    const f = await fixture({ url: "about:blank", sync: false });
    const cdp = Object.assign(f.cdp, {
      setDeviceMetricsOverride: ChromiumCdp.prototype.setDeviceMetricsOverride,
      clearDeviceMetricsOverride: ChromiumCdp.prototype.clearDeviceMetricsOverride,
      setUserAgentOverride: ChromiumCdp.prototype.setUserAgentOverride,
      setTouchEmulationEnabled: ChromiumCdp.prototype.setTouchEmulationEnabled,
    });
    const params = {
      session_id: "shared",
      overrides: { width: 800, height: 600, user_agent: "fixture", touch: true },
    };
    f.beforeDispatch(async () => {
      if (f.native.mock.calls.length === (partial ? 1 : 0)) {
        f.tab.url = "https://human-progress.test";
        f.controller.invalidate(7);
      }
    });
    expect(
      await f.controller.run(
        { id: "device", method: "tool.emulate", params },
        cdp,
        f.abort.signal,
        (runner) => handleEmulate(f.sessions, params, { cdp: runner, tabsApi: chrome.tabs }),
      ),
    ).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: partial ? "unknown" : "none" },
    });
    expect(f.native).toHaveBeenCalledTimes(partial ? 1 : 0);
  });

  it.each([
    false,
    true,
  ])("keeps its own responsive layout changes within one device action (off=%s)", async (off) => {
    const f = await fixture();
    const cdp = Object.assign(f.cdp, {
      setDeviceMetricsOverride: ChromiumCdp.prototype.setDeviceMetricsOverride,
      clearDeviceMetricsOverride: ChromiumCdp.prototype.clearDeviceMetricsOverride,
      setUserAgentOverride: ChromiumCdp.prototype.setUserAgentOverride,
      setTouchEmulationEnabled: ChromiumCdp.prototype.setTouchEmulationEnabled,
    });
    f.native.mockImplementation(async () => {
      f.change({ structure: 1 });
      return {};
    });
    const params = {
      session_id: "shared",
      context_id: f.first.context_id,
      ...(off
        ? { off: true }
        : { overrides: { width: 390, height: 844, user_agent: "fixture", touch: true } }),
    };
    expect(
      await f.controller.run(
        { id: "responsive", method: "tool.emulate", params },
        cdp,
        f.abort.signal,
        (runner) => handleEmulate(f.sessions, params, { cdp: runner, tabsApi: chrome.tabs }),
      ),
    ).toMatchObject({ cleared: off });
    expect(f.native).toHaveBeenCalledTimes(3);
  });

  it.each([
    "start",
    "requests",
    "request",
    "performance",
    "replay",
    "rule_add",
  ])("keeps passive debug %s available without permitting network intervention", async (action) => {
    const f = await fixture();
    const invoke = vi.fn(async () => ({ action }));
    const result = await f.controller.run(
      { id: "debug", method: "tool.debug", params: { session_id: "shared", action } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
    if (["replay", "rule_add"].includes(action)) {
      expect(result).toMatchObject({ data: { reason: "cooperation_sync_required" } });
      expect(invoke).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ action });
      expect(invoke).toHaveBeenCalledOnce();
    }
  });

  it("does not overwrite a pending navigation from the initial blank tab", async () => {
    const f = await fixture({ url: "about:blank", sync: false });
    f.tab.pendingUrl = "https://human-progress.test";
    expect(
      await f.controller.run(
        { id: "navigate", method: "tool.navigate", params: { session_id: "shared" } },
        f.cdp,
        f.abort.signal,
        (runner) => runner.send(7, "Page.navigate", { url: "https://old-plan.test" }),
      ),
    ).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("does not promote a failed start into a shared session", async () => {
    const f = await fixture();
    f.controller.release("shared");
    expect(
      await f.controller.run(
        { id: "start", method: "tool.session_start", params: { session_id: "shared" } },
        f.cdp,
        f.abort.signal,
        async () => ({ code: "cancelled", message: "cancelled" }),
      ),
    ).toMatchObject({ code: "cancelled" });
    expect(f.controller.hasSession("shared")).toBe(false);
  });

  it("cannot use an explicit owned tab id to bypass default protection", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.add(8);
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id, windowId: 100, url: "https://second.test" }) },
    });
    const invoke = vi.fn();
    expect(
      await f.controller.run(
        { id: "click", method: "tool.click", params: { session_id: "shared", tab_id: 8 } },
        f.cdp,
        f.abort.signal,
        invoke,
      ),
    ).toMatchObject({ data: { reason: "cooperation_sync_required" } });
    expect(f.controller.enabled(8)).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    "tool.tab_create",
    "tool.tab_borrow",
    "tool.tab_select",
  ])("automatically protects the target returned by %s", async (method) => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.add(8);
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id, windowId: 100, url: "https://second.test" }) },
    });
    await f.controller.run(
      { id: "claim", method, params: { session_id: "shared", tab_id: 8 } },
      f.cdp,
      f.abort.signal,
      async (runner) => {
        expect(runner.acquireBackgroundExecution).toBeUndefined();
        return { tab_id: 8 };
      },
    );
    expect(f.controller.enabled(8)).toBe(true);
    expect(
      await f.controller.command({ session_id: "shared", action: "status" }, f.cdp, f.abort.signal),
    ).toMatchObject({ tab_id: 8 });
    expect(f.ctx.agentCreatedTabs.has(8)).toBe(true);
    expect(f.ctx.observedTabs?.has(8) ?? false).toBe(false);
  });

  it("keeps an unspecified new tab navigable without background focus emulation", async () => {
    const f = await fixture();
    f.cdp.acquireBackgroundExecution = vi.fn();
    const request = { id: "create", method: "tool.tab_create", params: { session_id: "shared" } };
    await f.controller.run(request, f.cdp, f.abort.signal, async (runner) => {
      expect(runner.acquireBackgroundExecution).toBeUndefined();
      expect(request.params).toMatchObject({ url: "about:blank" });
      return { code: "cancelled", message: "cancelled" };
    });
    expect(f.cdp.acquireBackgroundExecution).not.toHaveBeenCalled();
  });

  it("does not reacquire a returned tab while its readiness lookup is in flight", async () => {
    const f = await fixture();
    const lookup = deferred();
    vi.stubGlobal("chrome", {
      tabs: {
        get: async () => {
          await lookup.promise;
          return f.tab;
        },
      },
    });
    f.readFrames.mockClear();
    const ready = f.controller.observeTab(7);
    f.controller.releaseTab(7);
    f.ctx.observedTabs?.delete(7);
    lookup.resolve();
    await ready;
    expect(f.controller.enabled(7)).toBe(false);
    expect(f.readFrames).not.toHaveBeenCalled();
  });

  it("does not acquire a human-created tab from its ready announcement", async () => {
    const f = await fixture();
    f.readFrames.mockClear();
    await f.controller.observeTab(8);
    expect(f.controller.enabled(8)).toBe(false);
    expect(f.readFrames).not.toHaveBeenCalled();
  });
});

describe("legacy capabilities under default cooperation", () => {
  const nativeEffects = [
    ["tool.evaluate", "Runtime.evaluate", { expression: "document.title = 'done'" }],
    ["tool.upload", "DOM.setFileInputFiles", { files: ["/staged/example.txt"], backendNodeId: 4 }],
    ["tool.upload", "Input.dispatchDragEvent", { type: "drop", x: 4, y: 5, data: { items: [] } }],
    [
      "tool.download",
      "Input.dispatchMouseEvent",
      { type: "mousePressed", button: "left", x: 4, y: 5 },
    ],
    ["tool.emulate", "Emulation.setDeviceMetricsOverride", { width: 390, height: 844 }],
  ] as const;

  it.each(
    nativeEffects,
  )("runs %s (%s) without human input and consumes its context", async (tool, method, params) => {
    const f = await fixture();
    const invoke = (cdp: CdpRunner) => cdp.send(7, method, params);
    expect(await f.act(f.first.context_id, invoke, tool)).toEqual({});
    expect(f.native).toHaveBeenCalledOnce();
    expect(await f.act(f.first.context_id, invoke, tool)).toMatchObject({
      data: { effect_state: "none" },
    });
    expect(f.native).toHaveBeenCalledOnce();
  });

  it.each(
    nativeEffects,
  )("revokes %s (%s) after preparation but before native dispatch", async (tool, method, params) => {
    const f = await fixture();
    f.beforeDispatch(async () => f.change({ human: 1, lastInput: 10000 }));
    expect(
      await f.act(f.first.context_id, (cdp) => cdp.send(7, method, params), tool),
    ).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it.each([
    "tool.window_resize",
    "tool.tab_close",
    "tool.screenshot_full_page",
    "tool.debug",
  ])("fences browser API effects for %s after asynchronous handler validation", async (tool) => {
    const f = await fixture();
    const effect = vi.fn(async () => ({ done: true }));
    const invoke = async (cdp: CdpRunner) => {
      await Promise.resolve();
      f.change({ human: 1, lastInput: 10000 });
      return cdp.runBrowserMutation!(effect);
    };
    expect(await f.act(f.first.context_id, invoke, tool)).toMatchObject({
      data: { effect_state: "none" },
    });
    expect(effect).not.toHaveBeenCalled();
    f.advance();
    const fresh = await f.command("sync");
    expect(await f.act(fresh.context_id, (cdp) => cdp.runBrowserMutation!(effect), tool)).toEqual({
      done: true,
    });
    expect(effect).toHaveBeenCalledOnce();
  });

  it.each([
    false,
    true,
  ])("recaptures the observation after a dispatched window resize, even when it fails=%s", async (fails) => {
    const f = await fixture();
    const baseline = await f.command("sync");
    expect(baseline.kind).toBe("unchanged");
    await f.act(
      baseline.context_id,
      (cdp) =>
        cdp.runBrowserMutation!(async () =>
          fails
            ? { code: "protocol_error", message: "constrained" }
            : { window_id: 100, width: 1280, height: 800 },
        ),
      "tool.window_resize",
    );
    expect(await f.command("sync")).toMatchObject({ kind: "baseline", observation: { tab_id: 7 } });
  });

  it.each([
    false,
    true,
  ])("recaptures all window observations after a bootstrap resize, even when it fails=%s", async (fails) => {
    const f = await fixture({ url: "about:blank" });
    expect(await f.command("sync")).toMatchObject({ kind: "unchanged" });
    f.ctx.agentCreatedTabs.add(8);
    f.tab.id = 8;
    f.tab.url = "https://fixture.test";
    const syncPage = () =>
      f.controller.command(
        { session_id: "shared", tab_id: 8, action: "sync" },
        f.cdp,
        f.abort.signal,
      );
    expect(await syncPage()).toMatchObject({ kind: "baseline", tab_id: 8 });
    expect(await syncPage()).toMatchObject({ kind: "unchanged" });
    f.tab.id = 7;
    f.tab.url = "about:blank";
    await f.controller.run(
      {
        id: "bootstrap-resize",
        method: "tool.window_resize",
        params: { session_id: "shared", tab_id: 7 },
      },
      f.cdp,
      f.abort.signal,
      (cdp) =>
        cdp.runBrowserMutation!(async () =>
          fails
            ? { code: "protocol_error", message: "constrained" }
            : { window_id: 100, width: 1280, height: 800 },
        ),
    );
    expect(await f.command("sync")).toMatchObject({ kind: "baseline", tab_id: 7 });
    f.tab.id = 8;
    f.tab.url = "https://fixture.test";
    expect(await syncPage()).toMatchObject({ kind: "baseline", tab_id: 8 });
  });

  it("cancels a pending transfer when the person takes over and never repeats its effect", async () => {
    const f = await fixture();
    const started = deferred();
    let cancelled = false;
    const running = f.controller.run(
      {
        id: "download",
        method: "tool.download",
        params: { session_id: "shared", context_id: f.first.context_id },
      },
      f.cdp,
      f.abort.signal,
      async (cdp, signal) => {
        await cdp.runBrowserMutation!(async () => f.native());
        started.resolve();
        await new Promise<void>((resolve) =>
          signal!.addEventListener(
            "abort",
            () => {
              cancelled = true;
              resolve();
            },
            { once: true },
          ),
        );
        return { code: "cancelled", message: "transfer cancelled" };
      },
    );
    await started.promise;
    f.change({ human: 1, editing: true, lastInput: 10000 });
    expect(await running).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: "unknown" },
    });
    expect(cancelled).toBe(true);
    expect(f.native).toHaveBeenCalledOnce();
  });

  it.each([
    "stop",
    "close",
    "cancel",
  ])("keeps receipt collection alive after human input until %s", async (ending) => {
    const f = await fixture();
    const started = deferred();
    let inputSignal!: AbortSignal;
    let receiptSignal!: AbortSignal;
    const running = f.controller.run(
      {
        id: "download",
        method: "tool.download",
        params: { session_id: "shared", context_id: f.first.context_id },
      },
      f.cdp,
      f.abort.signal,
      async (cdp, input, completion) => {
        inputSignal = input!;
        receiptSignal = completion!;
        await cdp.send(7, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          button: "left",
          x: 4,
          y: 5,
        });
        started.resolve();
        await new Promise<void>((resolve) =>
          receiptSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { code: "cancelled", message: "download cancelled" };
      },
    );
    await started.promise;
    f.change({ human: 1, lastInput: 10000 });
    expect(inputSignal.aborted).toBe(true);
    expect(receiptSignal.aborted).toBe(false);
    if (ending === "stop") f.controller.stopSession("shared");
    else if (ending === "close") f.controller.releaseTab(7);
    else f.abort.abort();
    expect(receiptSignal.aborted).toBe(true);
    await running;
    expect(f.native).toHaveBeenCalledOnce();
  });

  it("reports an intervened script as uncertain even if its browser reply succeeds", async () => {
    const f = await fixture();
    expect(
      await f.act(
        f.first.context_id,
        async (cdp) => {
          await cdp.send(7, "Runtime.evaluate", { expression: "submit()" });
          f.change({ human: 1, lastInput: 10000 }, false);
          return { ok: true };
        },
        "tool.evaluate",
      ),
    ).toMatchObject({ data: { effect_state: "unknown" } });
    expect(f.native).toHaveBeenCalledOnce();
  });

  it("preserves a completed download receipt when human input arrives during final cleanup", async () => {
    const f = await fixture();
    const receipt = { browser_path: "/owned/download.bin", byte_size: 12, tab_id: 7 };
    expect(
      await f.act(
        f.first.context_id,
        async (cdp) => {
          await cdp.send(7, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            button: "left",
            x: 4,
            y: 5,
          });
          f.change({ human: 1, lastInput: 10000 });
          return receipt;
        },
        "tool.download",
      ),
    ).toEqual(receipt);
    expect(await f.act(f.first.context_id)).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).toHaveBeenCalledOnce();
  });

  it("keeps an upload's cleanup available after intervention without allowing more file assignment", async () => {
    const f = await fixture();
    const result = await f.act(
      f.first.context_id,
      async (cdp) => {
        await cdp.send(7, "Page.setInterceptFileChooserDialog", { enabled: true });
        f.change({ human: 1, lastInput: 10000 });
        await expect(
          cdp.send(7, "DOM.setFileInputFiles", { files: ["/staged/example.txt"] }),
        ).rejects.toThrow();
        await cdp.resourceCleanup!.send(7, "Runtime.callFunctionOn", {
          objectId: "own-probe",
          functionDeclaration: "function() { delete window.ownProbe; }",
        });
        await cdp.send(7, "Page.setInterceptFileChooserDialog", { enabled: false, cancel: true });
        expect(() => cdp.resourceCleanup!.send(7, "Input.insertText", { text: "late" })).toThrow();
        return {};
      },
      "tool.upload",
    );
    expect(result).toMatchObject({ data: { effect_state: "unknown" } });
    expect(f.native).toHaveBeenCalledTimes(3);
  });

  it("recaptures after a hover, whose CSS-only effects mutate no DOM", async () => {
    const f = await fixture();
    const move = (cdp: CdpRunner) =>
      cdp.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 5 });
    // Control: nothing was done, so the held observation still stands.
    const held = await f.command("sync");
    expect(held).toMatchObject({ kind: "unchanged" });
    expect(await f.act(held.context_id, move, "tool.hover")).toEqual({});
    // No frame reported a change, yet a `:hover` rule may have opened a menu.
    expect(await f.command("sync")).toMatchObject({ kind: "baseline" });
  });

  it("allows explicit hover observation with fresh context, and blocks stale probes", async () => {
    const f = await fixture();
    const run = (context: string) =>
      f.controller.run(
        {
          id: "probe",
          method: "tool.observe",
          params: { session_id: "shared", probe_hover: true, context_id: context },
        },
        f.cdp,
        f.abort.signal,
        (cdp) => cdp.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 5 }),
      );
    expect(await run(f.first.context_id)).toEqual({});
    const fresh = await f.command("sync");
    f.change({ human: 1, lastInput: 10000 });
    expect(await run(fresh.context_id)).toMatchObject({ data: { effect_state: "none" } });
    expect(f.native).toHaveBeenCalledOnce();
  });
});

it("retires late browser dispatch after a handler has settled", async () => {
  const f = await fixture();
  let late!: CdpRunner;
  await f.act(
    f.first.context_id,
    async (cdp) => {
      late = cdp;
      return {};
    },
    "tool.evaluate",
  );
  await expect(late.send(7, "Runtime.evaluate", { expression: "submit()" })).rejects.toThrow(
    "already settled",
  );
  expect(f.native).not.toHaveBeenCalled();
});

it("preserves passive reads of user tabs without enrolling or controlling them", async () => {
  const f = await fixture();
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) =>
        id === 8 ? { id: 8, windowId: 200, url: "https://user.test" } : f.tab,
    },
  });
  const invoke = vi.fn(async () => ({ text: "User page" }));
  const run = (method: string) =>
    f.controller.run(
      { id: "user-read", method, params: { session_id: "shared", tab_id: 8 } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
  expect(await run("tool.snapshot")).toEqual({ text: "User page" });
  expect(f.controller.enabled(8)).toBe(false);
  expect(await run("tool.evaluate")).toMatchObject({ code: "permission_denied" });
  expect(invoke).toHaveBeenCalledOnce();
});

it("keeps debug history readable after the task tab is closed", async () => {
  const f = await fixture();
  vi.stubGlobal("chrome", {
    tabs: {
      get: async () => {
        throw new Error("closed");
      },
    },
  });
  const invoke = vi.fn(async () => ({ requests: [] }));
  expect(
    await f.controller.run(
      { id: "history", method: "tool.debug", params: { session_id: "shared", action: "requests" } },
      f.cdp,
      f.abort.signal,
      invoke,
    ),
  ).toEqual({ requests: [] });
});

it("cancels pending work when its task tab closes", async () => {
  const f = await fixture();
  const started = deferred();
  const work = f.controller.run(
    {
      id: "closed-download",
      method: "tool.download",
      params: { session_id: "shared", context_id: f.first.context_id },
    },
    f.cdp,
    f.abort.signal,
    async (cdp, signal) => {
      await cdp.runBrowserMutation!(async () => f.native());
      started.resolve();
      await new Promise<void>((resolve) =>
        signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { code: "cancelled", message: "Transfer cancelled" };
    },
  );
  await started.promise;
  f.controller.releaseTab(7);
  expect(await work).toMatchObject({ data: { effect_state: "unknown" } });
  expect(f.native).toHaveBeenCalledOnce();
});

describe("tab management respects human control of the task window", () => {
  it.each([
    "held",
    "editing",
    "dragging",
    "recent input",
  ])("blocks activation while the person is %s", async (mode) => {
    const f = await fixture();
    if (mode === "held") await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    else
      f.change({
        human: 1,
        editing: mode === "editing",
        busy: mode === "dragging",
        lastInput: 10000,
      });
    const update = vi.fn(async () => f.tab);
    Object.assign(chrome.tabs, { update });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "select", method: "tool.tab_select", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) => handleTabSelect(f.sessions, params, { cdp, signal }),
      ),
    ).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    "hold",
    "missed input",
    "stop",
  ])("fences activation after an asynchronous tab lookup and %s", async (mode) => {
    const f = await fixture();
    const lookup = deferred();
    const proceed = deferred();
    const update = vi.fn(async () => f.tab);
    let lookups = 0;
    Object.assign(chrome.tabs, {
      update,
      get: async () => {
        if (++lookups === 1) {
          lookup.resolve();
          await proceed.promise;
        }
        return f.tab;
      },
    });
    const params = { session_id: "shared", tab_id: 7 };
    const action = f.controller.run(
      { id: "select", method: "tool.tab_select", params },
      f.cdp,
      f.abort.signal,
      (cdp, signal) => handleTabSelect(f.sessions, params, { cdp, signal }),
    );
    await lookup.promise;
    expect(await f.command("sync")).toMatchObject({ data: { effect_state: "none" } });
    if (mode === "hold") await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    else if (mode === "stop") f.controller.stopSession("shared");
    else f.change({ human: 1, lastInput: 10000 }, false);
    proceed.resolve();
    expect(await action).toMatchObject(
      mode === "stop" ? { code: "user_aborted" } : { data: { effect_state: "none" } },
    );
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    "tool.tab_create",
    "tool.tab_borrow",
    "tool.tab_select",
    "tool.tab_return",
  ])("blocks %s while another owned tab is held", async (method) => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.add(8);
    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    const invoke = vi.fn();
    expect(
      await f.controller.run(
        { id: "tabs", method, params: { session_id: "shared", tab_id: 8 } },
        f.cdp,
        f.abort.signal,
        invoke,
      ),
    ).toMatchObject({ data: { effect_state: "none" } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("allows a normal activation once and does not retain an unattended page", async () => {
    const f = await fixture();
    const update = vi.fn(async () => f.tab);
    Object.assign(chrome.tabs, { update });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "select", method: "tool.tab_select", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) => handleTabSelect(f.sessions, params, { cdp, signal }),
      ),
    ).toEqual({ tab_id: 7, window_id: 100 });
    expect(update).toHaveBeenCalledExactlyOnceWith(7, { active: true });
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(true);
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
  });

  it("fences creation at its browser API boundary", async () => {
    const f = await fixture();
    const create = vi.fn();
    Object.assign(chrome.tabs, { create });
    const params = { session_id: "shared" };
    expect(
      await f.controller.run(
        { id: "create", method: "tool.tab_create", params },
        f.cdp,
        f.abort.signal,
        async (cdp, signal) => {
          f.change({ human: 1, editing: true });
          return handleTabCreate(f.sessions, params, { cdp, signal });
        },
      ),
    ).toMatchObject({ data: { effect_state: "none" } });
    expect(create).not.toHaveBeenCalled();
  });

  it("rechecks human input after borrow approval without moving the user tab", async () => {
    const f = await fixture();
    const other = { id: 8, windowId: 200, index: 0, url: "https://other.test" };
    const move = vi.fn();
    Object.assign(chrome.tabs, { move, get: async (id: number) => (id === 7 ? f.tab : other) });
    const params = { session_id: "shared", tab_id: 8 };
    expect(
      await f.controller.run(
        { id: "borrow", method: "tool.tab_borrow", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) =>
          handleTabBorrow(f.sessions, params, {
            cdp,
            signal,
            approveBorrow: async () => {
              f.change({ human: 1, editing: true }, false);
              return true;
            },
          }),
      ),
    ).toMatchObject({ data: { effect_state: "none" } });
    expect(move).not.toHaveBeenCalled();
    expect(f.ctx.borrowedTabs.size).toBe(0);
  });

  it.each([false, true])("preserves return cleanup with fallback=%s", async (fallback) => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.delete(7);
    f.ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const move = vi.fn(async (_id: number, props: { windowId: number; index: number }) => {
      if (fallback && props.windowId === 200) throw new Error("Original window closed");
      f.controller.releaseTab(7);
      return { ...f.tab, windowId: props.windowId, index: props.index };
    });
    Object.assign(chrome.tabs, { move, sendMessage: vi.fn(async () => ({})) });
    Object.assign(chrome, {
      windows: {
        get: async () => ({ id: 200 }),
        getLastFocused: async () => ({ id: 300 }),
      },
    });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "return", method: "tool.tab_return", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) => handleTabReturn(f.sessions, params, { cdp, signal }),
      ),
    ).toMatchObject({ tab_id: 7, returned_to_window_id: fallback ? 300 : 200 });
    expect(move).toHaveBeenCalledTimes(fallback ? 2 : 1);
    expect(f.ctx.borrowedTabs.size).toBe(0);
    expect(f.controller.enabled(7)).toBe(false);
  });

  it("fences the fallback return when human input follows the first move failure", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.delete(7);
    f.ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const move = vi.fn(async () => {
      throw new Error("Original window closed");
    });
    Object.assign(chrome.tabs, { move });
    Object.assign(chrome, {
      windows: {
        get: async () => ({ id: 200 }),
        getLastFocused: async () => {
          f.change({ human: 1, editing: true }, false);
          return { id: 300 };
        },
      },
    });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "return", method: "tool.tab_return", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) => handleTabReturn(f.sessions, params, { cdp, signal }),
      ),
    ).toMatchObject({ data: { reason: "cooperation_sync_required", effect_state: "unknown" } });
    expect(move).toHaveBeenCalledTimes(1);
    expect(f.ctx.borrowedTabs.has(7)).toBe(true);
  });

  it("rolls back a completed borrow move if the user intervenes before activation", async () => {
    const f = await fixture();
    let other = { id: 8, windowId: 200, index: 0, url: "https://other.test" };
    const update = vi.fn();
    const move = vi.fn(async (_id: number, props: { windowId: number; index: number }) => {
      other = { ...other, ...props };
      if (props.windowId === 100) f.change({ human: 1, editing: true }, false);
      return other;
    });
    Object.assign(chrome.tabs, {
      move,
      update,
      get: async (id: number) => (id === 7 ? f.tab : other),
      sendMessage: vi.fn(async () => ({})),
    });
    Object.assign(chrome, { windows: { get: async () => ({ id: 200 }) } });
    const params = { session_id: "shared", tab_id: 8 };
    expect(
      await f.controller.run(
        { id: "borrow", method: "tool.tab_borrow", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) =>
          handleTabBorrow(f.sessions, params, { cdp, signal, approveBorrow: async () => true }),
      ),
    ).toMatchObject({ data: { reason: "cooperation_sync_required", effect_state: "unknown" } });
    expect(update).not.toHaveBeenCalled();
    expect(move.mock.calls.map(([, props]) => props.windowId)).toEqual([100, 200]);
    expect(f.ctx.borrowedTabs.size).toBe(0);
    expect(other.windowId).toBe(200);
  });

  it.each([
    "input",
    "hold",
  ] as const)("rechecks return after %s during the source tab lookup", async (intervention) => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.delete(7);
    f.ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const move = vi.fn(async (_id, props) => ({ ...f.tab, ...props }));
    const get = vi.fn(async () => {
      if (intervention === "input") f.change({ human: 1, editing: true, lastInput: 10000 });
      else await f.controller.control(7, f.controller.view(7)!.revision, "hold");
      return { ...f.tab } as chrome.tabs.Tab;
    });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "return", method: "tool.tab_return", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) =>
          handleTabReturn(f.sessions, params, {
            cdp,
            signal,
            tabs: { get, move, create: vi.fn(), remove: vi.fn(), update: vi.fn() },
            windows: {
              get: async () => ({ id: 200 }) as chrome.windows.Window,
              getLastFocused: async () => ({ id: 200 }) as chrome.windows.Window,
              create: vi.fn(),
              remove: vi.fn(),
            },
            agentOverlayReset: { resetAgentOverlays: async () => {} },
          }),
      ),
    ).toMatchObject({ data: { reason: "cooperation_sync_required", effect_state: "none" } });
    expect(get).toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(f.ctx.borrowedTabs.has(7)).toBe(true);
  });

  it("rechecks return after locating the original window", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.delete(7);
    f.ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    const move = vi.fn();
    Object.assign(chrome.tabs, { move });
    Object.assign(chrome, {
      windows: {
        get: async () => {
          f.change({ human: 1, editing: true }, false);
          return { id: 200 };
        },
      },
    });
    const params = { session_id: "shared", tab_id: 7 };
    expect(
      await f.controller.run(
        { id: "return", method: "tool.tab_return", params },
        f.cdp,
        f.abort.signal,
        (cdp, signal) => handleTabReturn(f.sessions, params, { cdp, signal }),
      ),
    ).toMatchObject({ data: { effect_state: "none" } });
    expect(move).not.toHaveBeenCalled();
    expect(f.ctx.borrowedTabs.has(7)).toBe(true);
  });
});

describe("default collaboration preserves the original unattended lifetime", () => {
  it("does not preserve pages for observation, DOM updates, navigation or agent input", async () => {
    const f = await fixture();
    expect(await f.act()).toEqual({});
    f.change({ fields: [{ label: "City", value: "Shanghai" }] });
    f.advance();
    await f.command("sync");
    f.change({ document: "new-document", human: 0 });
    await f.controller.observeTab(7);
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(true);
    expect(f.ctx.observedTabs?.has(7) ?? false).toBe(false);
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
  });

  it.each([true, false])("preserves real human input with notification=%s", async (notify) => {
    const f = await fixture();
    f.change({ human: 1 }, notify);
    if (!notify) await f.command("status");
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(false);
    expect(f.ctx.observedTabs?.has(7)).toBe(true);
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", true);
    f.advance();
    await f.command("sync");
    expect(f.ctx.observedTabs?.has(7)).toBe(true);
  });

  it("does not inherit previous lease input counters on first collection", async () => {
    const f = await fixture({ sync: false });
    f.change({ human: 8, lastInput: 0 }, false);
    await f.controller.observeTab(7);
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(true);
    expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", true);
    f.change({ human: 9 });
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", true);
  });

  it("hands an untouched task page back when the person moves it out of its window", async () => {
    const f = await fixture();
    f.controller.detachTab(7);
    // The background's existing detach listener relinquishes observed-page ownership.
    expect(f.sessions.releaseObservedTab(7)).toEqual(["shared"]);
    expect(f.ctx.agentCreatedTabs.has(7)).toBe(false);
    expect(f.sessions.findControllingSession(7)).toBeNull();
    expect(f.controller.enabled(7)).toBe(false);
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", false);
    expect(await f.act()).toMatchObject({ data: { effect_state: "none" } });
  });

  it("does not convert an agent tab-return into an observed-page claim", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.delete(7);
    f.ctx.borrowedTabs.set(7, { tabId: 7, originalWindowId: 200, originalIndex: 0 });
    f.controller.detachTab(7);
    expect(f.ctx.observedTabs?.has(7) ?? false).toBe(false);
    expect(f.ctx.borrowedTabs.has(7)).toBe(true);
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", false);
  });

  it("keeps protection only while a human-touched tab remains", async () => {
    const f = await fixture();
    f.ctx.agentCreatedTabs.add(8);
    Object.assign(chrome.tabs, { get: async (id: number) => ({ ...f.tab, id }) });
    await f.controller.observeTab(8);
    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    f.controller.releaseTab(7);
    expect(f.controller.enabled(8)).toBe(true);
    expect(f.ctx.agentCreatedTabs.has(8)).toBe(true);
    expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", false);
  });
});

describe.each([false, true])("selection action guards, explicit dependency=%s", (scoped) => {
  const scene = (attrs: Record<string, string>): VomScene => ({
    viewport: { width: 800, height: 600 },
    nodes: [
      { id: 1, parentId: null, tag: "main", role: "main", name: "" },
      { id: 4, parentId: 1, tag: "button", role: "button", name: "16:00", attrs },
    ].map((node) => ({
      ...node,
      backendNodeId: node.id,
      frameId: "frame",
      rect: { x: 0, y: 0, w: 20, h: 20 },
      paintOrder: 1,
      position: "static",
      pointerEvents: "auto",
    })),
  });
  const check = async (
    before: Record<string, string>,
    after: Record<string, string>,
    allowed: boolean,
  ) => {
    vi.mocked(handleSnapshot).mockImplementationOnce(async (_m, _p, options) => {
      options!.onScene?.(scene(before));
      return { text: "16:00", ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
      options?.onScene?.(scene(after));
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
    vi.mocked(resolveActionTarget).mockResolvedValue({
      backendNodeId: 4,
      frameId: "frame",
      handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId: 4 },
      tab: { tabId: 7, windowId: 100, active: true },
    });
    const f = await fixture();
    // Only attributes change: identity, text, structure and human input stay fixed.
    f.change({});
    const result = await f.controller.run(
      {
        id: "selection",
        method: "tool.click",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: f.first.context_id,
          ref: "e4",
          ...(scoped ? { depends_on: ["e4"] } : {}),
        },
      },
      f.cdp,
      f.abort.signal,
      (runner) => runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" }),
    );
    if (allowed) {
      expect(result).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject({
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
    }
  };

  it.each([
    ["class", "cell", "cell selected"],
    ["class", "cell", "cell is-selected"],
    ["data-selected", "false", "true"],
    ["data-state", "unselected", "selected"],
    ["aria-selected", "false", "true"],
  ])("rejects selection changes in %s (%s to %s and back)", async (key, before, after) => {
    await check({ [key]: before }, { [key]: after }, false);
    await check({ [key]: after }, { [key]: before }, false);
  });

  it.each([
    [{ class: "cell" }, { class: "cell hovered active" }],
    [{ class: "cell selected" }, { class: "hovered is-selected cell" }],
    [{ "data-selected": "true" }, { "data-state": "selected", class: "hovered" }],
    [
      { "aria-selected": "false", class: "selected" },
      { "aria-selected": "false", "data-selected": "true", class: "hovered" },
    ],
  ])("allows unchanged selection evidence: %j to %j", async (before, after) => {
    await check(before as Record<string, string>, after as Record<string, string>, true);
  });
});

describe("looping preview action guards", () => {
  type PreviewNode = Pick<
    VomNode,
    "id" | "parentId" | "tag" | "role" | "name" | "attrs" | "value" | "inForm"
  >;
  const previewScene = (seconds: number, range = false): VomScene => ({
    viewport: { width: 800, height: 600 },
    nodes: (
      [
        { id: 1, parentId: null, tag: "main", role: "main", name: "" },
        { id: 2, parentId: 1, tag: "form", role: "form", name: "Player controls" },
        { id: 4, parentId: 2, tag: "button", role: "button", name: "Pause" },
        {
          id: 6,
          parentId: 1,
          tag: "video",
          role: "Video",
          name: "Preview",
          attrs: { id: "video", src: "clip.webm" },
        },
        range
          ? {
              id: 5,
              parentId: 1,
              tag: "input",
              role: "slider",
              name: "Playback progress",
              inForm: false,
              value: String(seconds),
              attrs: { type: "range" },
            }
          : { id: 5, parentId: 1, tag: "aside", role: "region", name: `Playback time: ${seconds}` },
      ] as PreviewNode[]
    ).map((node) => ({
      ...node,
      backendNodeId: node.id,
      frameId: "frame",
      rect: { x: 0, y: 0, w: 20, h: 20 },
      paintOrder: 1,
      position: "static",
      pointerEvents: "auto",
    })),
  });
  it.each([
    {
      name: "untargeted Space is rejected by unrelated timer text",
      ref: false,
      deps: false,
      range: false,
      changes: true,
      allowed: false,
    },
    {
      name: "targeted Space with declared dependencies permits outside timer text",
      ref: true,
      deps: true,
      range: false,
      changes: true,
      allowed: true,
    },
    {
      name: "untargeted Space honors its declared dependencies",
      ref: false,
      deps: true,
      range: false,
      changes: true,
      allowed: true,
    },
    {
      name: "outside playback range does not revoke a scoped action",
      ref: true,
      deps: true,
      range: true,
      changes: true,
      allowed: true,
    },
    {
      name: "revision changes with unchanged semantics permit Space",
      ref: false,
      deps: false,
      range: false,
      changes: false,
      allowed: true,
    },
  ])("$name", async ({ ref, deps, range, changes, allowed }) => {
    vi.mocked(handleSnapshot).mockImplementationOnce(async (_m, _p, options) => {
      options!.onScene?.(previewScene(1, range));
      return { text: "Pause", ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
      options?.onScene?.(previewScene(changes ? 2 : 1, range));
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
    const f = await fixture();
    f.change({ structure: 1 });
    // A ready coordination state does not mean page semantics stopped changing.
    expect(await f.command("wait")).toMatchObject({ ready: true });
    const result = await f.controller.run(
      {
        id: "preview-space",
        method: "tool.press",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: f.first.context_id,
          key: "Space",
          ...(ref ? { ref: "e4" } : {}),
          ...(deps ? { depends_on: ["e4"] } : {}),
        },
      },
      f.cdp,
      f.abort.signal,
      (runner) => runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: " " }),
    );
    if (allowed) {
      expect(result).toEqual({});
      expect(f.native).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject({
        message: "The action's observed content changed; synchronize and replan",
        data: { reason: "cooperation_sync_required", effect_state: "none" },
      });
      expect(f.native).not.toHaveBeenCalled();
    }
    if (deps) expect(resolveActionTarget).toHaveBeenCalled();
    else if (!ref) expect(resolveActionTarget).not.toHaveBeenCalled();
  });
});

it.each([
  undefined,
  "media_progress" as const,
])("sync tolerates only classified media progress: %s", async (kind) => {
  const f = await fixture({ sync: false });
  const field = {
    id: "timeline",
    label: "Playback progress",
    value: "1",
    ...(kind ? { kind } : {}),
  };
  f.change({ fields: [field] }, false);
  vi.mocked(handleSnapshot).mockImplementationOnce(async () => {
    f.change({ fields: [{ ...field, value: "2" }] }, false);
    return { text: "Pause", ref_count: 1, tab_id: 7, truncated: false };
  });
  const result = await f.command("sync");
  if (kind) expect(result.context_id).toEqual(expect.any(String));
  else
    expect(result).toMatchObject({
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
});

it("rejects untargeted key dependencies that cannot be resolved", async () => {
  const f = await fixture();
  vi.mocked(resolveActionTarget).mockResolvedValueOnce({
    code: "not_found",
    message: "Dependency disappeared",
  });
  const result = await f.controller.run(
    {
      id: "key",
      method: "tool.press",
      params: {
        session_id: "shared",
        context_id: f.first.context_id,
        key: "Space",
        depends_on: ["#gone"],
      },
    },
    f.cdp,
    f.abort.signal,
    (runner) => runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: " " }),
  );
  expect(result).toMatchObject({ code: "not_found" });
  expect(f.native).not.toHaveBeenCalled();
});

it("does not retarget an untargeted key when page code changes focus", async () => {
  const f = await fixture();
  const result = await f.act(
    f.first.context_id,
    async (runner) => {
      f.change({ focus: "order-amount" }, false);
      return runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: " " });
    },
    "tool.press",
  );
  expect(result).toMatchObject({
    message: "The keyboard focus changed; synchronize before pressing a key",
    data: { reason: "cooperation_sync_required", effect_state: "none" },
  });
  expect(f.native).not.toHaveBeenCalled();
});

it("allows focus changes caused by a key that has already started", async () => {
  const f = await fixture();
  const result = await f.act(
    f.first.context_id,
    async (runner) => {
      await runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: " " });
      f.change({ focus: "next-field" }, false);
      await runner.send(7, "Input.dispatchKeyEvent", { type: "char", key: " ", text: " " });
      await runner.send(7, "Input.dispatchKeyEvent", { type: "keyUp", key: " " });
      return { ok: true };
    },
    "tool.press",
  );
  expect(result).toEqual({ ok: true });
  expect(f.native).toHaveBeenCalledTimes(3);
});

it("refreshes timeline evidence on a delta when that value is an explicit decision dependency", async () => {
  const scene = (value: string): VomScene => ({
    viewport: { width: 800, height: 600 },
    nodes: [
      {
        id: 4,
        parentId: null,
        backendNodeId: 4,
        frameId: "frame",
        tag: "input",
        role: "slider",
        name: "Playback progress",
        value,
        attrs: { type: "range" },
        rect: { x: 0, y: 0, w: 100, h: 20 },
        paintOrder: 1,
        position: "static",
        pointerEvents: "auto",
      },
    ],
  });
  const f = await fixture({ sync: false });
  const field = {
    id: "timeline",
    label: "Playback progress",
    kind: "media_progress" as const,
    value: "1",
  };
  f.change({ fields: [field] }, false);
  vi.mocked(handleSnapshot).mockImplementationOnce(async (_m, _p, deps) => {
    deps!.onScene?.(scene("1"));
    return { text: "Playback progress 1", ref_count: 1, tab_id: 7, truncated: false };
  });
  await f.command("sync");
  f.change({ fields: [{ ...field, value: "2" }] }, false);
  vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
    options?.onScene?.(scene("2"));
    return {} as Awaited<ReturnType<typeof captureVomObservation>>;
  });
  const synced = await f.command("sync");
  expect(synced).toMatchObject({
    kind: "delta",
    changes: [expect.objectContaining({ value: "2" })],
  });
  expect(captureVomObservation).toHaveBeenCalledOnce();
  f.change({ structure: 1 });
  const result = await f.controller.run(
    {
      id: "timeline-key",
      method: "tool.press",
      params: {
        session_id: "shared",
        context_id: synced.context_id,
        key: "ArrowRight",
        ref: "e4",
        depends_on: ["e4"],
      },
    },
    f.cdp,
    f.abort.signal,
    (runner) => runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowRight" }),
  );
  expect(result).toEqual({});
  expect(f.native).toHaveBeenCalledOnce();
});

it("revokes actions on media source changes even without DOM revision changes", async () => {
  const f = await fixture({ sync: false });
  const media = {
    id: "video",
    src: null,
    currentSrc: "one.webm",
    srcObject: null,
    sources: [{ id: "source", src: "one.webm", type: "video/webm", media: "" }],
  };
  f.change({ media: [media] }, false);
  const synced = await f.command("sync");
  // A browser source selection can change currentSrc without a DOM mutation.
  const rev = f.readFrames.mock.results.at(-1)!.value;
  const { frames } = await rev;
  f.change(
    { media: [{ ...media, currentSrc: "two.webm" }], revision: frames.get(0)!.revision },
    false,
  );
  expect(await f.act(synced.context_id)).toMatchObject({
    message: "The media source changed; synchronize and replan",
    data: { effect_state: "none" },
  });
  expect(f.native).not.toHaveBeenCalled();
});

it("requires a fresh sync when a media source changes during observation", async () => {
  const f = await fixture({ sync: false });
  f.change(
    {
      media: [
        { id: "video", src: "one.webm", currentSrc: "one.webm", srcObject: null, sources: [] },
      ],
    },
    false,
  );
  vi.mocked(handleSnapshot).mockImplementationOnce(async () => {
    f.change(
      {
        media: [
          { id: "video", src: "two.webm", currentSrc: "two.webm", srcObject: null, sources: [] },
        ],
      },
      false,
    );
    return { text: "Pause", ref_count: 1, tab_id: 7, truncated: false };
  });
  expect(await f.command("sync")).toMatchObject({
    message: "Page changed while synchronizing; sync again after it settles",
  });
});

it("does not revoke native input already started when that input switches the media", async () => {
  const f = await fixture();
  expect(
    await f.act(f.first.context_id, async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed" });
      f.change(
        {
          media: [
            { id: "next", src: "two.webm", currentSrc: "two.webm", srcObject: null, sources: [] },
          ],
        },
        false,
      );
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseReleased" });
      return { ok: true };
    }),
  ).toEqual({ ok: true });
});

it.each([
  "focus",
  "media",
])("consumes a context refused for %s even if the page restores the old state", async (kind) => {
  const f = await fixture();
  f.change(
    kind === "focus"
      ? { focus: "other" }
      : {
          media: [
            {
              id: "video",
              src: "other.webm",
              currentSrc: "other.webm",
              srcObject: null,
              sources: [],
            },
          ],
        },
    false,
  );
  expect(await f.act(f.first.context_id, undefined, "tool.press")).toMatchObject({
    data: { effect_state: "none" },
  });
  f.change({ focus: undefined, media: [] }, false);
  expect(await f.act(f.first.context_id, undefined, "tool.press")).toMatchObject({
    message: "This action requires the context returned by the latest cooperate sync",
  });
  expect(f.native).not.toHaveBeenCalled();
});

it.each([
  "focus",
  "media",
])("refreshes semantic evidence when %s changes before a delta sync", async (kind) => {
  vi.mocked(handleSnapshot).mockResolvedValue({
    text: "Pause",
    ref_count: 1,
    tab_id: 7,
    truncated: false,
  });
  const f = await fixture();
  vi.mocked(handleSnapshot).mockClear();
  f.change(
    kind === "focus"
      ? { focus: "pause", focusIsDocument: false }
      : {
          media: [{ id: "video", src: null, currentSrc: "two.webm", srcObject: null, sources: [] }],
        },
    false,
  );
  expect(await f.command("sync")).toHaveProperty("observation");
  expect(handleSnapshot).toHaveBeenCalledOnce();
});

it("rejects a document that becomes a specific keyboard recipient without changing its identity", async () => {
  const f = await fixture();
  f.change({ focusIsDocument: false }, false);
  expect(await f.act(f.first.context_id, undefined, "tool.press")).toMatchObject({
    message: "The keyboard focus changed; synchronize before pressing a key",
    data: { effect_state: "none" },
  });
  expect(f.native).not.toHaveBeenCalled();
});

describe("strict evidence around the action's own preparation", () => {
  type Spec = Partial<VomNode> & Pick<VomNode, "id" | "parentId" | "tag" | "role">;
  const build = (nodes: Spec[]): VomScene => ({
    viewport: { width: 800, height: 600 },
    nodes: nodes.map((node) => ({
      name: "",
      backendNodeId: node.id,
      frameId: "frame",
      rect: { x: 0, y: 0, w: 20, h: 20 },
      paintOrder: 1,
      position: "static",
      pointerEvents: "auto",
      ...node,
    })),
  });
  /** The sync observes `scene()`; every later capture observes it again. */
  const observe = (scene: () => VomScene) => {
    vi.mocked(handleSnapshot).mockImplementation(async (_m, _p, options) => {
      options!.onScene?.(scene());
      return { text: "Form", ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementation(async (_c, _t, _u, options) => {
      options?.onScene?.(scene());
      return {} as Awaited<ReturnType<typeof captureVomObservation>>;
    });
  };
  afterEach(() => {
    vi.mocked(handleSnapshot).mockReset();
    vi.mocked(captureVomObservation).mockReset();
    vi.mocked(resolveActionTarget).mockReset();
  });
  const target = (backendNodeId: number) =>
    vi.mocked(resolveActionTarget).mockResolvedValue({
      backendNodeId,
      frameId: "frame",
      handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId },
      tab: { tabId: 7 },
    } as Awaited<ReturnType<typeof resolveActionTarget>>);
  const run = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    ref: string,
    invoke: (runner: CdpRunner) => Promise<unknown>,
    params: Record<string, unknown> = {},
  ) =>
    f.controller.run(
      {
        id: "prepared",
        method,
        params: { session_id: "shared", tab_id: 7, context_id: f.first.context_id, ref, ...params },
      },
      f.cdp,
      f.abort.signal,
      invoke,
    ) as Promise<Record<string, any>>;
  // A title counter is visible only while the title is focused (#540).
  let titleFocused = true;
  let helper = false;
  let other = "";
  const editor = () =>
    build([
      { id: 1, parentId: null, tag: "form", role: "form" },
      {
        id: 2,
        parentId: 1,
        tag: "input",
        role: "textbox",
        name: "Title",
        value: "Chap",
        inForm: true,
        focused: titleFocused,
        attrs: { maxlength: "30" },
      },
      ...(titleFocused ? [{ id: 3, parentId: 1, tag: "span", role: "generic", text: "4/30" }] : []),
      { id: 4, parentId: 1, tag: "div", role: "textbox", name: "Body", value: "", inForm: true },
      { id: 5, parentId: 1, tag: "button", role: "button", name: "Publish" },
      ...(helper
        ? [{ id: 6, parentId: 1, tag: "div", role: "tooltip", text: "Publishes now" }]
        : []),
      {
        id: 7,
        parentId: 1,
        tag: "input",
        role: "textbox",
        name: "Tags",
        value: other,
        inForm: true,
      },
    ]);
  beforeEach(() => {
    titleFocused = true;
    helper = false;
    other = "";
  });

  it("does not refuse a fill because its own focus removed a neighbouring counter", async () => {
    observe(editor);
    target(4);
    const f = await fixture();
    const result = await run(f, "tool.fill", "e4", async (runner) => {
      await runner.send(7, "DOM.focus", { backendNodeId: 4 });
      titleFocused = false;
      f.change({ structure: 10 });
      await runner.send(7, "Input.insertText", { text: "Once upon a time" });
      return {};
    });
    expect(result).toEqual({});
    expect(f.native).toHaveBeenCalledTimes(2);
  });

  it("does not refuse a click because its own hover showed helper text", async () => {
    observe(editor);
    target(5);
    const f = await fixture();
    const result = await run(f, "tool.click", "e5", async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      helper = true;
      f.change({ structure: 10 });
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
      return {};
    });
    expect(result).toEqual({});
    expect(f.native).toHaveBeenCalledTimes(2);
  });

  it("still refuses a business-state change during preparation and says what changed", async () => {
    observe(editor);
    target(5);
    const f = await fixture();
    const result = await run(f, "tool.click", "e5", async (runner) => {
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      other = "private tag";
      f.change({ structure: 10 });
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
      return {};
    });
    expect(result).toMatchObject({
      message: "The action's observed content changed; synchronize and replan",
      data: {
        reason: "cooperation_sync_required",
        effect_state: "unknown",
        press_sent: false,
        observed_change: {
          phase: "preparation",
          scope: "target",
          part: "region",
          field: "value",
          name: "Tags",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("private tag");
    // Only the hover was sent.
    expect(f.native).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit text dependency exact after hovering", async () => {
    let price = "$100";
    observe(() =>
      build([
        { id: 1, parentId: null, tag: "main", role: "main" },
        { id: 2, parentId: 1, tag: "form", role: "form" },
        { id: 5, parentId: 2, tag: "button", role: "button", name: "Pay" },
        { id: 7, parentId: 1, tag: "section", role: "region" },
        { id: 8, parentId: 7, tag: "span", role: "generic", text: price },
      ]),
    );
    target(5);
    vi.mocked(resolveActionTarget).mockResolvedValueOnce({
      backendNodeId: 5,
      frameId: "frame",
      handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId: 5 },
      tab: { tabId: 7 },
    } as Awaited<ReturnType<typeof resolveActionTarget>>);
    vi.mocked(resolveActionTarget).mockResolvedValueOnce({
      backendNodeId: 8,
      frameId: "frame",
      handle: { tabId: 7, frameId: "frame", loaderId: "loader-1", backendNodeId: 8 },
      tab: { tabId: 7 },
    } as Awaited<ReturnType<typeof resolveActionTarget>>);
    const f = await fixture();
    const result = await run(
      f,
      "tool.click",
      "e5",
      async (runner) => {
        await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        price = "$1000";
        f.change({ structure: 10 });
        await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
        return {};
      },
      { depends_on: ["e8"] },
    );
    expect(result).toMatchObject({
      code: "permission_denied",
      data: { press_sent: false, observed_change: { phase: "preparation", scope: "dependency" } },
    });
    expect(f.native).toHaveBeenCalledTimes(1);
  });

  it.each(["name", "href", "modal text"])("protects %s after scrolling", async (field) => {
    let changed = false;
    observe(() =>
      build([
        { id: 1, parentId: null, tag: "form", role: "form" },
        {
          id: 5,
          parentId: 1,
          tag: field === "href" ? "a" : "button",
          role: field === "href" ? "link" : "button",
          name: changed && field === "name" ? "Delete" : "Save",
          attrs: field === "href" ? { href: changed ? "#bad" : "#good" } : {},
        },
        { id: 9, parentId: 1, tag: "div", role: "dialog", modal: true },
        {
          id: 10,
          parentId: 9,
          tag: "p",
          role: "generic",
          text: changed && field === "modal text" ? "Deleting 100 files" : "Deleting 1 file",
        },
      ]),
    );
    target(5);
    const f = await fixture();
    const result = await run(f, "tool.click", "e5", async (runner) => {
      await runner.send(7, "DOM.scrollIntoViewIfNeeded", { backendNodeId: 5 });
      changed = true;
      f.change({ structure: 10 });
      await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
      return {};
    });
    expect(result).toMatchObject({ code: "permission_denied", data: { press_sent: false } });
    expect(f.native).toHaveBeenCalledTimes(1);
  });

  it.each([
    "strict",
    "target",
  ] as const)("keeps a visual click's page exact after hovering (%s)", async (policy) => {
    let banner = false;
    observe(() =>
      build([
        { id: 1, parentId: null, tag: "main", role: "main" },
        { id: 5, parentId: 1, tag: "canvas", role: "Canvas" },
        ...(banner
          ? [{ id: 8, parentId: 1, tag: "aside", role: "generic", text: "Recipient changed" }]
          : []),
      ]),
    );
    const f = await fixture({ sync: false });
    const synced = (await f.controller.command(
      {
        session_id: "shared",
        tab_id: 7,
        action: "sync",
        timeout_ms: 0,
        control_policy: policy,
      },
      f.cdp,
      f.abort.signal,
    )) as Record<string, any>;
    const result = (await f.controller.run(
      {
        id: "visual",
        method: "tool.click",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: synced.context_id,
          observation_id: synced.observation_id,
          ref: "e5",
          capture_id: "capture",
          image_x: 1,
          image_y: 1,
        },
      },
      f.cdp,
      f.abort.signal,
      async (runner) => {
        await runner.send(7, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        banner = true;
        f.change({ structure: 10 });
        await runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
        return {};
      },
    )) as Record<string, any>;
    expect(result).toMatchObject({
      code: "permission_denied",
      data: {
        reason: policy === "strict" ? "cooperation_sync_required" : "observation_changed",
        press_sent: false,
        observed_change: { phase: "preparation", scope: "page" },
      },
    });
    expect(f.native).toHaveBeenCalledTimes(1);
  });

  it("keeps the full check after a read-only probe", async () => {
    observe(editor);
    const f = await fixture();
    const result = (await f.controller.run(
      {
        id: "probe",
        method: "tool.press",
        params: { session_id: "shared", tab_id: 7, context_id: f.first.context_id, key: "Enter" },
      },
      f.cdp,
      f.abort.signal,
      async (runner) => {
        await runner.send(7, "Runtime.callFunctionOn", { functionDeclaration: "() => 1" });
        helper = true;
        f.change({ structure: 10 });
        await runner.send(7, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter" });
        return {};
      },
    )) as Record<string, any>;
    expect(result).toMatchObject({
      data: {
        observed_change: { phase: "decision", scope: "page", part: "region", change: "added" },
      },
    });
    expect(f.native).toHaveBeenCalledTimes(1);
  });

  it("reports the first difference of a refused decision", async () => {
    let count = "4/30";
    observe(() =>
      build([
        { id: 1, parentId: null, tag: "form", role: "form" },
        { id: 3, parentId: 1, tag: "span", role: "generic", text: count },
        { id: 5, parentId: 1, tag: "button", role: "button", name: "Publish" },
      ]),
    );
    target(5);
    const f = await fixture();
    count = "5/30";
    f.change({ structure: 10 });
    const result = await run(f, "tool.click", "e5", (runner) =>
      runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }),
    );
    expect(result).toMatchObject({
      data: {
        effect_state: "none",
        observed_change: {
          phase: "decision",
          scope: "target",
          part: "region",
          change: "changed",
          field: "text",
          before: "4/30",
          after: "5/30",
        },
      },
    });
    expect(result.data).not.toHaveProperty("press_sent");
    expect(f.native).not.toHaveBeenCalled();
  });

  it("lets a targeted click through an identified media timeline without dependencies", async () => {
    let seconds = 1;
    const player = (range: { name: string; inForm: boolean }) => () =>
      build([
        { id: 1, parentId: null, tag: "main", role: "main" },
        { id: 2, parentId: 1, tag: "form", role: "form" },
        { id: 5, parentId: 2, tag: "button", role: "button", name: "Publish" },
        { id: 6, parentId: 1, tag: "video", role: "Video", attrs: { id: "v", src: "clip.mp4" } },
        {
          id: 8,
          parentId: range.inForm ? 2 : 1,
          tag: "input",
          role: "slider",
          name: range.name,
          inForm: range.inForm,
          value: String(seconds++),
          attrs: { type: "range" },
        },
      ]);
    for (const [range, allowed] of [
      [{ name: "Playback progress", inForm: false }, true],
      [{ name: "", inForm: false }, false],
      [{ name: "Playback progress", inForm: true }, false],
    ] as const) {
      observe(player(range));
      target(5);
      const f = await fixture();
      f.change({ structure: 10 });
      const result = await run(f, "tool.click", "e5", (runner) =>
        runner.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }),
      );
      if (allowed) expect(result).toEqual({});
      else
        expect(result).toMatchObject({
          data: { observed_change: { part: expect.any(String), field: "value" } },
        });
    }
  });
});

describe("tool.record_start cooperation guard", () => {
  it("rejects record_start when the task was stopped", async () => {
    const f = await fixture();
    f.controller.stopSession("shared");
    const invoke = vi.fn(async () => ({ tab_id: 7, recording: true }));
    const result = await f.controller.run(
      { id: "rec-stopped", method: "tool.record_start", params: { session_id: "shared" } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
    expect(result).toMatchObject({
      code: "user_aborted",
      data: { effect_state: "none" },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects record_start while the user is actively holding control", async () => {
    const f = await fixture();
    const view = f.controller.view(7)!;
    await f.controller.control(7, view.revision, "hold");
    const invoke = vi.fn(async () => ({ tab_id: 7, recording: true }));
    const result = await f.controller.run(
      { id: "rec-held", method: "tool.record_start", params: { session_id: "shared" } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
    expect(result).toMatchObject({
      code: "permission_denied",
      message: "The user is still operating this tab; wait for hand-back",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("invalidates prior control contexts when record_start begins on an owned tab", async () => {
    const f = await fixture();
    const invoke = vi.fn(async () => ({ tab_id: 7, recording: true }));
    const started = await f.controller.run(
      { id: "rec-ok", method: "tool.record_start", params: { session_id: "shared" } },
      f.cdp,
      f.abort.signal,
      invoke,
    );
    expect(started).toEqual({ tab_id: 7, recording: true });
    expect(invoke).toHaveBeenCalledOnce();

    const followUp = await f.act(f.first.context_id);
    expect(followUp).toMatchObject({
      code: "permission_denied",
      data: { effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("omits static guidance text from cooperate sync replies under both policies", async () => {
    for (const controlPolicy of ["strict", "target"] as const) {
      const f = await fixture({ sync: false });
      const synced = await f.controller.command(
        {
          session_id: "shared",
          action: "sync",
          control_policy: controlPolicy,
        },
        f.cdp,
        f.abort.signal,
      );
      expect(synced).toMatchObject({
        tab_id: 7,
        control_policy: controlPolicy,
      });
      expect(synced).not.toHaveProperty("guidance");
    }
  });

  it("remaps unchanged OOPIF @eN sessions across idle soft-detach and refreshes sync snapshot when an OOPIF changes or disappears", async () => {
    vi.useFakeTimers();
    type DebuggeeEvent = Parameters<CdpDebuggerApi["onEvent"]["addListener"]>[0];
    const listeners = new Set<DebuggeeEvent>();
    const onEvent = {
      addListener: (cb: DebuggeeEvent) => listeners.add(cb),
      removeListener: (cb: DebuggeeEvent) => listeners.delete(cb),
      fire: (...args: Parameters<DebuggeeEvent>) => {
        for (const cb of listeners) cb(...args);
      },
    };
    const detachListeners = new Set<(source: chrome.debugger.Debuggee, reason: string) => void>();
    const onDetach = {
      addListener: (cb: (source: chrome.debugger.Debuggee, reason: string) => void) =>
        detachListeners.add(cb),
      removeListener: (cb: (source: chrome.debugger.Debuggee, reason: string) => void) =>
        detachListeners.delete(cb),
    };

    let attachGen = 0;
    let oopifPresent = true;
    const activeChildSessions = new Set<string>();
    const api: CdpDebuggerApi = {
      attach: vi.fn(async () => {
        attachGen += 1;
        activeChildSessions.clear();
      }),
      detach: vi.fn(async () => {
        activeChildSessions.clear();
      }),
      sendCommand: vi.fn(async (target, method) => {
        if (target.sessionId && !activeChildSessions.has(target.sessionId)) {
          throw new Error(`Session with given id not found: ${target.sessionId}`);
        }
        if (!target.sessionId && method === "Target.setAutoAttach") {
          if (oopifPresent) {
            const childSession = `oopif-${attachGen}`;
            activeChildSessions.add(childSession);
            onEvent.fire({ tabId: 7 }, "Target.attachedToTarget", {
              sessionId: childSession,
              targetInfo: { type: "iframe", targetId: "child-t", url: "https://oopif.test/form" },
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          if (!target.sessionId) {
            return {
              frameTree: {
                frame: { id: "root", loaderId: "root-l1", url: "https://fixture.test" },
                ...(oopifPresent
                  ? {
                      childFrames: [
                        {
                          frame: { id: "child", parentId: "root", url: "https://oopif.test/form" },
                        },
                      ],
                    }
                  : {}),
              },
            };
          }
          return {
            frameTree: {
              frame: {
                id: "child",
                parentId: "root",
                loaderId: "child-l1",
                url: "https://oopif.test/form",
              },
            },
          };
        }
        if (method === "DOM.getDocument") {
          return { root: { backendNodeId: 1, documentURL: "https://fixture.test" } };
        }
        if (method === "DOM.resolveNode") {
          return { sessionId: target.sessionId };
        }
        return {};
      }),
      // biome-ignore lint/suspicious/noExplicitAny: minimal chrome.events.Event shim
      onEvent: onEvent as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal chrome.events.Event shim
      onDetach: onDetach as any,
    };

    const f = await fixture({ sync: false });
    const cdp = new ChromiumCdp(api, {
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
      onDocumentChanged: (tabId) => {
        f.sessions.invalidateTabRefs(tabId);
      },
      onChildFramesInvalidated: (tabId, stale) => {
        f.sessions.invalidateTabChildFrames(tabId, stale);
        f.controller.invalidateChildFrames(tabId);
      },
      onSoftDetached: (tabId) => {
        f.controller.markAccessibilityNeedsEnable(tabId);
      },
    });
    const runner = sessionCdpRunner(cdp, "shared", () => f.sessions.has("shared"));

    let snapshotCount = 0;
    vi.mocked(handleSnapshot).mockImplementation(async (_mgr, _params, deps) => {
      snapshotCount += 1;
      await deps!.cdp.send(7, "Accessibility.getFullAXTree", {});
      await vi.advanceTimersByTimeAsync(50);
      deps!.refStore?.replace(
        oopifPresent
          ? [
              ["e1", { backendNodeId: 10, tabId: 7, frameId: "root", loaderId: "root-l1" }],
              [
                "e2",
                {
                  backendNodeId: 20,
                  tabId: 7,
                  frameId: "child",
                  loaderId: "child-l1",
                },
              ],
            ]
          : [["e1", { backendNodeId: 10, tabId: 7, frameId: "root", loaderId: "root-l1" }]],
      );
      return {
        text: oopifPresent ? "Main [ref=@e1]; Child [ref=@e2]" : "Main [ref=@e1]",
        ref_count: oopifPresent ? 2 : 1,
        tab_id: 7,
        truncated: false,
      };
    });

    try {
      const initialSync = await f.controller.command(
        { session_id: "shared", tab_id: 7, action: "sync", timeout_ms: 0 },
        runner,
        f.abort.signal,
      );
      expect(initialSync).toMatchObject({ kind: "baseline" });
      expect(snapshotCount).toBe(1);
      expect(f.sessions.get("shared")?.refStore.resolve("e2", { tabId: 7 })).toBe(20);

      // 1. Soft-detach after 75s idle; OOPIF remains unchanged (`oopif-1` -> `oopif-2`).
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(7)).toBe(false);

      const unchanged = f.controller.command(
        { session_id: "shared", tab_id: 7, action: "sync", timeout_ms: 0 },
        runner,
        f.abort.signal,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(await unchanged).toMatchObject({ kind: "unchanged" });
      expect(snapshotCount).toBe(1);

      // Existing `@e2` FrameNodeHandle transparently routes to `oopif-2` without storing `cdpSessionId`!
      const e2Entry = f.sessions.get("shared")!.refStore.resolveEntry("e2");
      if (!e2Entry || e2Entry.kind !== "dom" || !e2Entry.handle) {
        throw new Error("expected e2 DOM FrameNodeHandle");
      }
      const resolved = await runner.sendToFrame!<{ sessionId: string }>(
        e2Entry.handle,
        "DOM.resolveNode",
        { backendNodeId: 20 },
      );
      expect(resolved.sessionId).toBe("oopif-2");

      // 2. Soft-detach again; OOPIF disappears while soft-detached -> `sync` MUST self-heal via full snapshot!
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_DETACH_MS);
      expect(cdp.isAttached(7)).toBe(false);
      oopifPresent = false;

      const healed = f.controller.command(
        { session_id: "shared", tab_id: 7, action: "sync", timeout_ms: 0 },
        runner,
        f.abort.signal,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(await healed).toMatchObject({
        kind: "baseline",
        observation: { text: "Main [ref=@e1]", ref_count: 1 },
      });
      expect(snapshotCount).toBe(2);
      expect(f.sessions.get("shared")?.refStore.resolve("e2", { tabId: 7 })).toBeNull();
      expect(f.sessions.get("shared")?.refStore.resolve("e1", { tabId: 7 })).toBe(10);
    } finally {
      cdp.dispose();
      vi.useRealTimers();
    }
  });

  it("tags strict-policy post-dispatch tool errors with effect_state unknown and bootstrap aborts with none", async () => {
    vi.mocked(handleSnapshot).mockImplementation(async () => ({
      text: "City: Shanghai; Submit [ref=@e1]",
      ref_count: 1,
      tab_id: 7,
      truncated: false,
    }));

    // 1. Strict policy: `fixture()` syncs under `strict` policy; fail AFTER `beginDomMutation` / guarded `sendToFrame`.
    const f = await fixture();
    expect(f.first.control_policy).toBe("strict");

    expect(
      await f.controller.run(
        {
          id: "strict-fill",
          method: "tool.fill",
          params: {
            session_id: "shared",
            tab_id: 7,
            ref: "@e1",
            value: "secret",
            context_id: f.first.context_id,
          },
        },
        f.cdp,
        f.abort.signal,
        async (runner) => {
          await runner.sendToFrame(
            toRootFrameHandle(7),
            "Input.insertText",
            { text: "secret" },
            { signal: f.abort.signal },
          );
          return {
            code: "permission_denied",
            message: "fill verification failed after write",
            data: { reason: "fill_value_mismatch" },
          };
        },
      ),
    ).toMatchObject({
      code: "permission_denied",
      data: {
        reason: "fill_value_mismatch",
        effect_state: "unknown",
        phase: "execution",
      },
    });

    // 2. Bootstrap initial blank-tab navigation cancelled BEFORE dispatch tags `effect_state: "none"`.
    const blank = await fixture({ url: "about:blank", sync: false });
    blank.abort.abort();
    expect(
      await blank.controller.run(
        {
          id: "bootstrap-nav-abort",
          method: "tool.navigate",
          params: { session_id: "shared", tab_id: 7, url: "https://example.test" },
        },
        blank.cdp,
        blank.abort.signal,
        async () => ({ tab_id: 7, url: "https://example.test" }),
      ),
    ).toMatchObject({
      code: "cancelled",
      data: {
        effect_state: "none",
        phase: "precondition",
      },
    });

    // 3. Strict-policy `depends_on` validation and pre-dispatch resolution failures carry `effect_state: "none"`.
    const strictDep = await fixture();
    expect(
      await strictDep.controller.run(
        {
          id: "strict-bad-dep",
          method: "tool.evaluate",
          params: {
            session_id: "shared",
            tab_id: 7,
            expression: "1",
            context_id: strictDep.first.context_id,
            depends_on: [""],
          },
        },
        strictDep.cdp,
        strictDep.abort.signal,
        async () => ({ ok: true }),
      ),
    ).toMatchObject({
      code: "invalid_params",
      data: {
        effect_state: "none",
        phase: "precondition",
      },
    });
    vi.mocked(resolveActionTarget).mockResolvedValueOnce({
      code: "cdp_failed",
      message: "DOM.querySelector failed",
    });
    expect(
      await strictDep.controller.run(
        {
          id: "strict-missing-dep",
          method: "tool.evaluate",
          params: {
            session_id: "shared",
            tab_id: 7,
            expression: "1",
            context_id: strictDep.first.context_id,
            depends_on: ["@e999"],
          },
        },
        strictDep.cdp,
        strictDep.abort.signal,
        async () => ({ ok: true }),
      ),
    ).toMatchObject({
      data: {
        effect_state: "none",
      },
    });

    // 4. `manageTabs` (`tool.tab_select`) stamps `effect_state` onto untagged RpcErrors.
    expect(
      await strictDep.controller.run(
        {
          id: "tab-select-err",
          method: "tool.tab_select",
          params: { session_id: "shared", tab_id: 7 },
        },
        strictDep.cdp,
        strictDep.abort.signal,
        async () => ({ code: "cdp_failed", message: "tab activation failed before mutation" }),
      ),
    ).toMatchObject({
      code: "cdp_failed",
      data: {
        effect_state: "none",
        phase: "precondition",
      },
    });
  });

  it("validates cooperate status/sync against CooperateResult and fails wait immediately when the tab closes", async () => {
    const f = await fixture();
    expect(validateToolResult("tool.cooperate", f.first)).toBeUndefined();
    const status = await f.command("status");
    expect(validateToolResult("tool.cooperate", status)).toBeUndefined();

    await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    const waiting = f.controller.command(
      { session_id: "shared", tab_id: 7, action: "wait", timeout_ms: 15000 },
      f.cdp,
      f.abort.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.controller.releaseTab(7);
    await expect(waiting).resolves.toMatchObject({
      code: "permission_denied",
      message: "Shared-tab control has ended",
      data: { effect_state: "none" },
    });
  });

  it("forwards default 15s wait budget to refresh and bounds post-action evaluate/upload refresh", async () => {
    const f = await fixture();
    f.readFrames.mockClear();
    const waitRes = await f.controller.command(
      { session_id: "shared", tab_id: 7, action: "wait" },
      f.cdp,
      f.abort.signal,
    );
    expect(waitRes).toMatchObject({ ready: true });
    const waitCall = (f.readFrames.mock.calls as unknown[][])[0];
    expect(waitCall?.[5]).toBeGreaterThan(14000);
    expect(waitCall?.[6]).toBe(f.abort.signal);

    f.readFrames.mockClear();
    const evalRes = await f.controller.run(
      {
        id: "eval-timeout-forward",
        method: "tool.evaluate",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: f.first.context_id,
          expression: "1 + 1",
          unverified: true,
          timeout_ms: 12000,
        },
      },
      f.cdp,
      f.abort.signal,
      async (cdp) => {
        await cdp.send(7, "Runtime.evaluate", { expression: "1 + 1" });
        return { ok: true, value: 2, tab_id: 7 };
      },
    );
    expect(evalRes).toMatchObject({ ok: true, value: 2 });
    const postActionCall = (f.readFrames.mock.calls as unknown[][]).at(-1);
    expect(postActionCall?.[5]).toBeGreaterThan(11000);
    expect(postActionCall?.[6]).toBe(f.abort.signal);
  });

  it("preserves pre-dispatch cooperation rejections inside withObjectGroup and withRemoteObject when no tab resources were owned yet", async () => {
    const f = await fixture();
    f.change({ human: 1, lastInput: 10000 });
    const groupOutcome = await f.act(f.first.context_id, async (cdp) =>
      withObjectGroup(cdp, toRootFrameHandle(7), "pre-dispatch", async (objectGroup) =>
        cdp.send(7, "Runtime.callFunctionOn", {
          objectId: "never-dispatched",
          objectGroup,
          functionDeclaration: "function() {}",
        }),
      ),
    );
    expect(groupOutcome).toMatchObject({
      code: "permission_denied",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });

    const remoteOutcome = await f.act(f.first.context_id, async (cdp) =>
      withRemoteObject(cdp, toRootFrameHandle(7), "never-owned-obj", async (objectId) =>
        cdp.send(7, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function() {}",
        }),
      ),
    );
    expect(remoteOutcome).toMatchObject({
      code: "permission_denied",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("evicts sessionCdpRunner entries on release, migrates default tab across replaceTab, and refuses local tab_close on unmanaged tabs", async () => {
    const f = await fixture();
    // 1) Evicting sessionRunners on release: before release, sessionCdpRunner returns the cached runner;
    //    after release(), a subsequent sessionCdpRunner call creates a brand-new wrapper instead of leaking the old one.
    const cachedBefore = sessionCdpRunner(f.cdp, "shared", () => true);
    expect(sessionCdpRunner(f.cdp, "shared", () => true)).toBe(cachedBefore);
    f.controller.release("shared");
    const createdAfter = sessionCdpRunner(f.cdp, "shared", () => true);
    expect(createdAfter).not.toBe(cachedBefore);

    // 2) replaceTab migrates defaultTabs and clears stale TabState on removedTabId.
    const f2 = await fixture();
    expect(f2.controller.view(7)).toBeDefined();
    f2.tab.id = 77;
    f2.sessions.replaceTab(77, 7);
    f2.controller.replaceTab(77, 7);
    expect(f2.controller.view(7)).toBeUndefined();
    const statusAfterReplace = await f2.controller.command(
      { session_id: "shared", action: "status" },
      f2.cdp,
      f2.abort.signal,
    );
    expect(statusAfterReplace).toMatchObject({ tab_id: 77 });

    // 3) Local tool.tab_close routed through CooperationController refuses an unmanaged user tab in Agent Window.
    const f3 = await fixture();
    const userTab = {
      id: 99,
      windowId: 100,
      active: false,
      url: "https://user-opened.example/",
      title: "User Tab",
    } as chrome.tabs.Tab;
    const tabsApi = {
      get: vi.fn(async (tabId: number) =>
        tabId === 99 ? userTab : ({ id: tabId, windowId: 100 } as chrome.tabs.Tab),
      ),
      query: vi.fn(async () => [userTab]),
      remove: vi.fn(async () => {}),
    };
    const closed = await f3.controller.run(
      {
        id: "close-unmanaged",
        method: "tool.tab_close",
        params: { session_id: "shared", tab_id: 99 },
      },
      f3.cdp,
      f3.abort.signal,
      () =>
        handleTabClose(
          f3.sessions,
          { session_id: "shared", tab_id: 99 },
          { tabs: tabsApi as never },
        ),
    );
    expect(closed).toMatchObject({
      code: "permission_denied",
      data: { effect_state: "none" },
    });
    expect(tabsApi.remove).not.toHaveBeenCalled();
    // Direct handleTabClose in a local session also enforces controlled-tab scope.
    const closedDirect = await handleTabClose(
      f3.sessions,
      { session_id: "shared", tab_id: 99 },
      { tabs: tabsApi as never },
    );
    expect(closedDirect).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope" },
    });
    expect(tabsApi.remove).not.toHaveBeenCalled();
  });

  it.each([
    "hold",
    "stop",
  ] as const)("preserves user %s authority across replaceTab while invalidating the old document context", async (decision) => {
    const f = await fixture();
    if (decision === "hold") {
      await f.controller.control(7, f.controller.view(7)!.revision, "hold");
    } else {
      f.controller.stopSession("shared");
    }
    expect(f.controller.view(7)).toMatchObject({ mode: "held" });
    f.sessionActivity.mockClear();

    // Chrome replaces tab 7 -> 77 (Memory Saver / prerender).
    f.tab.id = 77;
    f.sessions.replaceTab(77, 7);
    f.controller.replaceTab(77, 7);

    expect(f.controller.view(7)).toBeUndefined();
    expect(f.controller.view(77)).toMatchObject({ mode: "held" });
    if (decision === "hold") {
      // Replacing a held tab must keep idle_protected=true without any intermediate false drop.
      expect(f.sessionActivity).not.toHaveBeenCalledWith("shared", false);
      expect(f.sessionActivity).toHaveBeenLastCalledWith("shared", true);
    }

    // Agent must remain blocked on the replacement tab without bypassing user Hold/Stop.
    const blocked = await f.controller.run(
      {
        id: "post-replace-act",
        method: "tool.click",
        params: { session_id: "shared", tab_id: 77, context_id: f.first.context_id },
      },
      f.cdp,
      f.abort.signal,
      (runner) => runner.send(77, "Input.dispatchMouseEvent", { type: "mousePressed" }),
    );
    expect(blocked).toMatchObject({
      code: decision === "stop" ? "user_aborted" : "permission_denied",
      data: { effect_state: "none" },
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("re-verifies strict observation evidence when the viewport changes without DOM mutations", async () => {
    const sceneFor = (label: string): VomScene => ({
      viewport: { width: 900, height: 700 },
      rootFrameId: "root",
      nodes: [
        {
          id: 1,
          parentId: null,
          frameId: "root",
          tag: "body",
          role: "RootWebArea",
          rect: { x: 0, y: 0, w: 900, h: 700 },
          paintOrder: 0,
          position: "static",
          pointerEvents: "auto",
        },
        {
          id: 2,
          parentId: 1,
          frameId: "root",
          backendNodeId: 20,
          tag: "button",
          role: "button",
          name: label,
          rect: { x: 20, y: 20, w: 120, h: 36 },
          paintOrder: 1,
          position: "static",
          pointerEvents: "auto",
          referenceable: true,
        },
      ],
    });
    vi.mocked(handleSnapshot).mockImplementationOnce(async (_sessions, _params, opts) => {
      opts?.onScene?.(sceneFor("Desktop Publish"));
      return { text: '@e1 button "Desktop Publish"', ref_count: 1, tab_id: 7, truncated: false };
    });
    vi.mocked(captureVomObservation).mockImplementationOnce(async (_cdp, _tabId, _url, opts) => {
      opts?.onScene?.(sceneFor("Mobile Drawer Toggle"));
      return { text: '@e1 button "Mobile Drawer Toggle"', refs: [], truncated: false } as never;
    });

    const f = await fixture({ sync: false });
    f.change({ revision: 0, viewport: { width: 900, height: 700 } }, false);
    const synced = await f.command("sync");
    expect(synced.kind).toBe("baseline");

    // Narrow viewport with zero DOM mutations (revision stays unchanged).
    f.change({ revision: 0, viewport: { width: 500, height: 700 } }, true);

    const invoke = vi.fn(async () => ({ ok: true }));
    const res = await f.act(synced.context_id, invoke, "tool.press");
    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "cooperation_sync_required", effect_state: "none" },
    });
    expect(captureVomObservation).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("prevents stepped viewport height changes from drifting past the tolerance across unchanged syncs", async () => {
    const f = await fixture({ sync: false });
    f.change({ revision: 0, viewport: { width: 1000, height: 800 } }, false);
    const s1 = await f.command("sync");
    expect(s1.kind).toBe("baseline");

    // Shrink by 50px (within 60px tolerance): stays unchanged, but keeps 800px as viewportBaseline.
    f.change({ revision: 0, viewport: { width: 1000, height: 750 } }, true);
    const s2 = await f.command("sync");
    expect(s2.kind).toBe("unchanged");

    // Shrink another 50px (cumulative 100px > 60px from the last full capture): must force full re-capture.
    f.change({ revision: 0, viewport: { width: 1000, height: 700 } }, true);
    const s3 = await f.command("sync");
    expect(s3.kind).toBe("baseline");
    expect(s3.baseline_reason).toBe("structure_changed");
  });

  it("preserves the live default tab and its target context on background tab_create(active:false)", async () => {
    const f = await fixture({ sync: false });
    const session = f.sessions.get("shared")!;
    const synced = await f.controller.command(
      { session_id: "shared", action: "sync", control_policy: "target" },
      f.cdp,
      f.abort.signal,
    );
    expect(synced).toMatchObject({ tab_id: 7, control_policy: "target" });
    const ctxId = (synced as { context_id: string }).context_id;

    // Tab 7 is the current live default tab; creating background tab 8 must keep both
    // defaultTabs=7 and Tab 7's live control context intact.
    const bgCreate = await f.controller.run(
      {
        id: "tab-create-bg",
        method: "tool.tab_create",
        params: { session_id: "shared", url: "https://bg.test/", active: false },
      },
      f.cdp,
      f.abort.signal,
      async () => {
        session.agentCreatedTabs.add(8);
        return { tab_id: 8, window_id: session.agentWindowId, url: "https://bg.test/" };
      },
    );
    expect(bgCreate).toMatchObject({ tab_id: 8 });
    expect(f.controller.enabled(8)).toBe(true);

    // An omitted-tab_id click using Tab 7's pre-create target context must succeed on Tab 7
    // (never failing with `control_context_invalid` or routing to background tab 8).
    const obsId = (synced as { observation_id: string }).observation_id;
    let clickedTabId: number | undefined;
    const clickReq = {
      id: "click-omitted-tab",
      method: "tool.click" as const,
      params: { session_id: "shared", context_id: ctxId, observation_id: obsId },
    };
    const clickRes = await f.controller.run(clickReq, f.cdp, f.abort.signal, async () => {
      clickedTabId = (clickReq.params as { tab_id?: number }).tab_id;
      return { tab_id: clickedTabId, ok: true };
    });
    expect(clickRes).toMatchObject({ tab_id: 7, ok: true });
    expect(clickedTabId).toBe(7);

    // Foreground tab_create (default active: true) switches the default tab to 9.
    const fgCreate = await f.controller.run(
      {
        id: "tab-create-fg",
        method: "tool.tab_create",
        params: { session_id: "shared", url: "https://fg.test/" },
      },
      f.cdp,
      f.abort.signal,
      async () => {
        session.agentCreatedTabs.add(9);
        return { tab_id: 9, window_id: session.agentWindowId, url: "https://fg.test/" };
      },
    );
    expect(fgCreate).toMatchObject({ tab_id: 9 });
    expect(
      (f.controller as unknown as { defaultTabs: Map<string, number> }).defaultTabs.get("shared"),
    ).toBe(9);

    // When the current default tab (9) is closed, a subsequent background tab_create(active:false)
    // adopts the new tab (10) to match daemon `scopes.active_tab_id.is_none()`.
    f.sessions.forgetClosedTab(9);
    f.controller.releaseTab(9);
    const recoverCreate = await f.controller.run(
      {
        id: "tab-create-recover",
        method: "tool.tab_create",
        params: { session_id: "shared", url: "https://recover.test/", active: false },
      },
      f.cdp,
      f.abort.signal,
      async () => {
        session.agentCreatedTabs.add(10);
        return { tab_id: 10, window_id: session.agentWindowId, url: "https://recover.test/" };
      },
    );
    expect(recoverCreate).toMatchObject({ tab_id: 10 });
    expect(
      (f.controller as unknown as { defaultTabs: Map<string, number> }).defaultTabs.get("shared"),
    ).toBe(10);
  });

  it("forwards default 8s frame reply budget for sync and non-navigation actions when timeout_ms is omitted", async () => {
    const f = await fixture();
    f.readFrames.mockClear();
    const synced = (await f.controller.command(
      { session_id: "shared", tab_id: 7, action: "sync" },
      f.cdp,
      f.abort.signal,
    )) as { context_id?: string };
    const syncCall = (f.readFrames.mock.calls as unknown[][])[0];
    expect(syncCall?.[5]).toBeGreaterThanOrEqual(7500);
    expect(syncCall?.[5]).toBeLessThanOrEqual(8000);

    f.readFrames.mockClear();
    const res = await f.controller.run(
      {
        id: "default-action-budget",
        method: "tool.click",
        params: {
          session_id: "shared",
          tab_id: 7,
          context_id: synced.context_id,
          selector: "#btn",
        },
      },
      f.cdp,
      f.abort.signal,
      async (cdp) => {
        await cdp.send(7, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
        return { clicked: true, tab_id: 7 };
      },
    );
    expect(res).toMatchObject({ clicked: true });
    const actionCall = (f.readFrames.mock.calls as unknown[][])[0];
    expect(actionCall?.[5]).toBe(8000);
  });

  it("reports isUserHeld across hold, resume, stopSession, and session release", async () => {
    const f = await fixture();
    expect(f.controller.isUserHeld("shared")).toBe(false);
    expect(f.controller.isUserHeld("unknown")).toBe(false);

    const rev = f.controller.view(7)!.revision;
    await f.controller.control(7, rev, "hold");
    expect(f.controller.isUserHeld("shared")).toBe(true);

    const heldRev = f.controller.view(7)!.revision;
    await f.controller.control(7, heldRev, "resume");
    expect(f.controller.isUserHeld("shared")).toBe(false);

    f.controller.stopSession("unknown");
    expect(f.controller.isUserHeld("unknown")).toBe(false);

    f.controller.stopSession("shared");
    expect(f.controller.isUserHeld("shared")).toBe(true);

    // Closing the stopped controlled tab keeps the session marked user-held until release or syncSessions.
    f.controller.releaseTab(7);
    expect(f.controller.isUserHeld("shared")).toBe(true);

    f.sessions.release("shared");
    f.controller.syncSessions();
    expect(f.controller.isUserHeld("shared")).toBe(false);
  });

  it("populates live url and title on cooperate sync and status state views", async () => {
    const f = await fixture({ url: "https://shop.test/shoes", sync: false });
    const tab = {
      id: 7,
      windowId: 100,
      active: true,
      url: "https://shop.test/shoes",
      title: "Shoes — OneStopShop",
      pendingUrl: undefined as string | undefined,
    };
    vi.stubGlobal("chrome", { tabs: { get: async () => tab, query: async () => [tab] } });
    f.change({ url: "https://shop.test/shoes?page=2" });

    const synced = await f.command("sync");
    expect(validateToolResult("tool.cooperate", synced)).toBeUndefined();
    expect(synced.state).toMatchObject({
      mode: "ready",
      url: "https://shop.test/shoes?page=2",
      title: "Shoes — OneStopShop",
    });

    const status = await f.command("status");
    expect(validateToolResult("tool.cooperate", status)).toBeUndefined();
    expect(status.state).toMatchObject({
      url: "https://shop.test/shoes?page=2",
      title: "Shoes — OneStopShop",
    });
  });

  it("refuses unowned user tabs with agent_window_scope instead of cooperation_sync_required", async () => {
    const f = await fixture();
    const userTab = { id: 99, windowId: 1, active: true, url: "https://user.test/" };
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => (id === 99 ? userTab : f.tab),
        query: async () => [f.tab, userTab],
      },
    });

    const syncRes = await f.controller.command(
      { session_id: "shared", action: "sync", tab_id: 99 },
      f.cdp,
      f.abort.signal,
    );
    expect(syncRes).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope", effect_state: "none" },
    });

    const selectRes = await f.controller.run(
      { id: "sel", method: "tool.tab_select", params: { session_id: "shared", tab_id: 99 } },
      f.cdp,
      f.abort.signal,
      async () => ({ tab_id: 99 }),
    );
    expect(selectRes).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope", effect_state: "none" },
    });

    const clickRes = await f.controller.run(
      { id: "clk", method: "tool.click", params: { session_id: "shared", tab_id: 99 } },
      f.cdp,
      f.abort.signal,
      async () => ({ tab_id: 99 }),
    );
    expect(clickRes).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope", effect_state: "none" },
    });

    const helpRes = await f.controller.run(
      {
        id: "hlp",
        method: "tool.request_help",
        params: { session_id: "shared", tab_id: 99, prompt: "Help" },
      },
      f.cdp,
      f.abort.signal,
      async () => ({ outcome: "continued" }),
    );
    expect(helpRes).toMatchObject({
      code: "permission_denied",
      data: { reason: "agent_window_scope", effect_state: "none" },
    });
  });
});

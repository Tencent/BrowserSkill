import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  rootEventSource,
  StaleFrameHandleError,
  toFrameDocumentHandle,
} from "@/browser-driver/frame-handles";
import { pointerTargetValidator } from "@/cooperation/pointer-target";
import {
  INPUT_PASSTHROUGH,
  INPUT_PASSTHROUGH_TTL_MS,
  type InputPassthroughMessage,
} from "@/lib/input-passthrough-bridge";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { withInputReady } from "../input-readiness";
import {
  handleBlur,
  handleClick,
  handleFill,
  handleFocus,
  handleHover,
  handlePress,
  handleSelect,
  modifiersBitfield,
  parseKeySpec,
  resolveKeyDescriptor,
} from "../interaction";

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  return {
    create: vi.fn(async () => {
      const id = ids[i++];
      if (id === undefined) throw new Error("ran out of fake ids");
      return { windowId: id, initialTabIds: [] };
    }),
    remove: vi.fn(async () => {}),
    ensureActiveTab: vi.fn(async () => 1),
  };
}

function makeFakeCdp(
  handlers: Record<string, (params: unknown) => unknown>,
  visibility: () => string = () => "visible",
  rendered: () => boolean | Promise<boolean> = () => true,
) {
  const sent: Array<{ tabId: number; method: string; params?: object }> = [];
  const overlayHit = vi.fn(async () => ({ result: { value: "clear" } }));
  const sendImpl = async (tabId: number, method: string, params?: object) => {
    sent.push({ tabId, method, params });
    if (
      method === "Runtime.evaluate" &&
      (params as { expression?: string })?.expression === "document.visibilityState"
    )
      return { result: { value: visibility() } };
    if (method === "Page.captureScreenshot") return { data: (await rendered()) ? "pixel" : "" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
    if (
      method === "Runtime.evaluate" &&
      String((params as { expression?: string })?.expression).includes("requestAnimationFrame")
    )
      return { result: { value: await rendered() } };
    if (
      method === "Runtime.evaluate" &&
      String((params as { expression?: string })?.expression).includes('return "absent"')
    )
      return overlayHit();
    const h = handlers[method];
    if (!h && method === "Accessibility.getPartialAXTree") return { nodes: [] };
    if (!h && method === "Page.getLayoutMetrics") {
      return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
    }
    if (!h) throw new Error(`unexpected CDP call ${method}`);
    return h(params);
  };
  const send = vi.fn(sendImpl);
  const cdp: CdpRunner = createStubCdpRunner({
    send: send as unknown as <T = unknown>(
      tabId: number,
      method: string,
      params?: object,
    ) => Promise<T>,
    trackSessionTab: vi.fn(),
  });
  const tabsApi = {
    get: vi.fn(
      async (tabId: number) => ({ id: tabId, windowId: 100, active: true }) as chrome.tabs.Tab,
    ),
    query: vi.fn(async () => [{ id: 4, windowId: 100, active: true } as chrome.tabs.Tab]),
  };
  return { cdp, tabsApi, sent, overlayHit };
}

describe("modifiersBitfield", () => {
  it("matches CDP's expected bit layout", () => {
    expect(modifiersBitfield([])).toBe(0);
    expect(modifiersBitfield(["alt"])).toBe(1);
    expect(modifiersBitfield(["ctrl"])).toBe(2);
    expect(modifiersBitfield(["meta"])).toBe(4);
    expect(modifiersBitfield(["shift"])).toBe(8);
    expect(modifiersBitfield(["ctrl", "shift"])).toBe(2 | 8);
    expect(modifiersBitfield(["alt", "ctrl", "meta", "shift"])).toBe(15);
  });
  it("de-duplicates repeats", () => {
    expect(modifiersBitfield(["ctrl", "ctrl"])).toBe(2);
  });
});

describe("handleClick", () => {
  it("rejects when neither ref nor selector is given", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handleClick(
      sm,
      { session_id: "aa11" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params" });
  });

  it("rejects when both ref AND selector are given", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e1", selector: ".btn" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      message: /both ref and selector/i,
    });
  });

  it("returns not_found when ref doesn't resolve in the session", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e99" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "not_found", data: { reason: "ref_not_found" } });
  });

  it("returns not_found when ref belongs to another tab", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({});
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e3", tab_id: 5 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "not_found", data: { reason: "ref_not_found" } });
    expect(fake.cdp.send).not.toHaveBeenCalled();
  });

  it("double-clicks by ref with two consecutive native press/release pairs", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      // Quads are arrays of 8 doubles forming the four corners of the rect.
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      "Input.dispatchMouseEvent": () => ({}),
    });
    const res = await handleClick(
      sm,
      {
        session_id: "aa11",
        ref: "@e3",
        button: "left",
        click_count: 2,
        modifiers: ["ctrl", "shift"],
      },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.tab_id).toBe(4);
    expect(res.used_ref).toBe("e3");
    expect(res.used_selector).toBeUndefined();
    expect(res.x).toBeCloseTo(60); // (10 + 110) / 2
    expect(res.y).toBeCloseTo(40); // (20 + 60) / 2
    const mouse = fake.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(mouse.map((event) => event.params)).toEqual([
      { type: "mouseMoved", x: 60, y: 40, modifiers: 2 | 8 },
      ...[1, 2].flatMap((clickCount) => [
        { type: "mousePressed", x: 60, y: 40, button: "left", clickCount, modifiers: 2 | 8 },
        { type: "mouseReleased", x: 60, y: 40, button: "left", clickCount, modifiers: 2 | 8 },
      ]),
    ]);
  });

  it.each([
    "cancel",
    "overlay",
  ])("stops the second DOM press after %s interrupts the first", async (reason) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const controller = new AbortController();
    let released = false;
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      "Runtime.evaluate": () => ({
        result: { value: released && reason === "overlay" ? "covered" : "absent" },
      }),
      "Input.dispatchMouseEvent": (params) => {
        if ((params as { type?: string })?.type === "mouseReleased") {
          released = true;
          if (reason === "cancel") controller.abort();
        }
        return {};
      },
    });
    fake.overlayHit.mockImplementation(async () => ({
      result: { value: released && reason === "overlay" ? "covered" : "absent" },
    }));
    const result = await handleClick(
      sm,
      { session_id: "aa11", ref: "e3", click_count: 2 },
      {
        cdp: fake.cdp,
        tabsApi: fake.tabsApi,
        signal: controller.signal,
      },
    );
    expect(result).toMatchObject({ code: reason === "cancel" ? "cancelled" : "cdp_failed" });
    expect(
      fake.sent.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params),
    ).toMatchObject([
      { type: "mouseMoved" },
      { type: "mousePressed", clickCount: 1 },
      { type: "mouseReleased", clickCount: 1 },
    ]);
  });

  it("resolves frame refs in their CDP session and dispatches input in top coordinates", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, {
      tabId: 4,
      frameId: "child-frame",
      loaderId: "child-loader",
    });
    const fake = makeFakeCdp({
      "Input.dispatchMouseEvent": () => ({}),
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getBoxModel": () => ({
        model: { content: [204, 306, 604, 306, 604, 506, 204, 506] },
      }),
    });
    fake.cdp.getFrameDocuments = vi.fn(async () => ({
      rootFrameId: "main",
      frames: [
        {
          handle: toFrameDocumentHandle(4, { frameId: "main", loaderId: "main-loader" }),
          frameId: "main",
          loaderId: "main-loader",
          processKey: "root",
          isOutOfProcess: false,
        },
        {
          handle: toFrameDocumentHandle(4, { frameId: "child-frame", loaderId: "child-loader" }),
          frameId: "child-frame",
          parentFrameId: "main",
          ownerBackendNodeId: 99,
          loaderId: "child-loader",
          processKey: "oopif:child-frame",
          isOutOfProcess: true,
        },
      ],
    }));
    const targetCalls: Array<{ frameId?: string; method: string }> = [];
    fake.cdp.sendToFrame = vi.fn(async (handle, method, params) => {
      if (handle.frameId !== "child-frame") {
        return fake.cdp.send(handle.tabId, method, params);
      }
      targetCalls.push({ frameId: handle.frameId, method });
      if (method === "Accessibility.getPartialAXTree") return { nodes: [] };
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getContentQuads") {
        return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] };
      }
      if (method === "Runtime.evaluate") return { result: { value: { width: 200, height: 100 } } };
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 200, clientHeight: 100 } };
      }
      throw new Error(`unexpected child CDP call ${method}`);
    }) as CdpRunner["sendToFrame"];

    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    // The iframe content box starts at (204, 306) after its border and is scaled 2x.
    expect(res).toMatchObject({ x: 324, y: 386 });
    expect(targetCalls).toEqual([
      { frameId: "child-frame", method: "DOM.scrollIntoViewIfNeeded" },
      { frameId: "child-frame", method: "DOM.getBoxModel" },
      { frameId: "child-frame", method: "DOM.getContentQuads" },
      { frameId: "child-frame", method: "Page.getLayoutMetrics" },
      { frameId: "child-frame", method: "Runtime.evaluate" },
    ]);
    expect(fake.sent.filter((call) => call.method === "Input.dispatchMouseEvent")).toHaveLength(3);
  });

  it.each([
    "clear",
    "absent",
    "bypass-only",
    "covered",
    "press-fails",
    "cancel-after-move",
    "cancel-during-begin",
    "still-covered",
    "begin-fails",
    "lost-ack",
    "restore-fails",
    "probe-throws",
    "probe-invalid",
    "verify-throws",
    "late-covered",
    "late-unknown",
    "known-late-unknown",
  ])("scopes click passthrough without changing a retained hover bypass: %s", async (mode) => {
    const order: string[] = [];
    const controller = new AbortController();
    let bypassCount = 1; // A hover owns this reference throughout the click helper.
    const bypassOverlay = vi.fn(async (_tab: number, enabled: boolean) => {
      order.push(enabled ? "bypass-begin" : "bypass-end");
      bypassCount += enabled ? 1 : -1;
    });
    let passthrough = false;
    const sendInputPassthrough = vi.fn(async (_tab: number, message: InputPassthroughMessage) => {
      order.push(message.phase);
      if (message.phase === "begin" && mode === "begin-fails") throw new Error("No receiver");
      passthrough = message.phase === "begin";
      if (passthrough && mode === "cancel-during-begin") controller.abort();
      if (passthrough && mode === "lost-ack") throw new Error("Response lost after application");
      if (!passthrough && mode === "restore-fails") throw new Error("Tab closed");
      return { type: INPUT_PASSTHROUGH, ok: true };
    });
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      "Input.dispatchMouseEvent": (params) => {
        const { type } = params as { type: string };
        order.push(type);
        if (type === "mouseMoved" && mode === "cancel-after-move") controller.abort();
        if (type === "mousePressed" && mode === "press-fails") throw new Error("Input failed");
        return {};
      },
    });
    const initiallyClear = [
      "clear",
      "absent",
      "probe-throws",
      "probe-invalid",
      "late-covered",
      "late-unknown",
    ].includes(mode);
    fake.overlayHit.mockImplementation(async () => {
      order.push("probe");
      if (mode === "probe-throws" || (mode === "verify-throws" && passthrough))
        throw new Error("Renderer unavailable");
      if (mode === "probe-invalid") return { exceptionDetails: {} } as never;
      if (order.includes("mouseMoved") && ["late-unknown", "known-late-unknown"].includes(mode))
        return {} as never;
      const hit =
        mode === "absent"
          ? "absent"
          : mode === "late-covered" && order.includes("mouseMoved")
            ? "covered"
            : mode === "bypass-only" && bypassCount === 2
              ? "clear"
              : initiallyClear || (passthrough && mode !== "still-covered")
                ? "clear"
                : "covered";
      return { result: { value: hit } };
    });
    const result = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e3" },
      {
        ...fake,
        sendInputPassthrough,
        bypassOverlay,
        signal: controller.signal,
      },
    );
    const beforeMoveFailure = [
      "still-covered",
      "begin-fails",
      "verify-throws",
      "cancel-during-begin",
    ].includes(mode);
    const noPress =
      beforeMoveFailure ||
      ["cancel-after-move", "late-covered", "known-late-unknown"].includes(mode);
    const mouse = order.filter((step) => step.startsWith("mouse"));
    expect(mouse).toEqual(
      beforeMoveFailure
        ? []
        : noPress
          ? ["mouseMoved"]
          : ["mouseMoved", "mousePressed", "mouseReleased"],
    );
    if (noPress || mode === "press-fails") {
      expect(result).toHaveProperty(
        "code",
        mode.startsWith("cancel-") ? "cancelled" : "cdp_failed",
      );
      if (
        [
          "still-covered",
          "begin-fails",
          "verify-throws",
          "late-covered",
          "known-late-unknown",
        ].includes(mode)
      )
        expect(result).toMatchObject({
          data: {
            reason: "input_not_ready",
            effect_state: "none",
            pointer_moved: ["late-covered", "known-late-unknown"].includes(mode),
          },
        });
    } else expect(result).toMatchObject({ tab_id: 4, used_ref: "e3", x: 60, y: 40 });
    if (initiallyClear || mode === "bypass-only") {
      expect(sendInputPassthrough).not.toHaveBeenCalled();
    } else {
      const messages = sendInputPassthrough.mock.calls.map(([, message]) => message);
      expect(messages).toEqual([
        { type: INPUT_PASSTHROUGH, phase: "begin", id: expect.any(String) },
        { type: INPUT_PASSTHROUGH, phase: "end", id: messages[0].id },
      ]);
      if (mouse.length) expect(order.indexOf("begin")).toBeLessThan(order.indexOf("mouseMoved"));
      if (mouse.includes("mouseReleased"))
        expect(order.indexOf("end")).toBeGreaterThan(order.indexOf("mouseReleased"));
      expect(order.slice(-2)).toEqual(["end", "bypass-end"]);
    }
    if (mode === "clear" || mode === "absent")
      expect(order).toEqual(["probe", "mouseMoved", "probe", "mousePressed", "mouseReleased"]);
    if (mode === "covered")
      expect(order).toEqual([
        "probe",
        "bypass-begin",
        "probe",
        "begin",
        "probe",
        "mouseMoved",
        "probe",
        "mousePressed",
        "mouseReleased",
        "end",
        "bypass-end",
      ]);
    expect(bypassCount).toBe(1);
    if (initiallyClear) expect(bypassOverlay).not.toHaveBeenCalled();
    else
      expect(bypassOverlay.mock.calls).toEqual([
        [4, true],
        [4, false],
      ]);
  });

  it.each([
    ["begin", INPUT_PASSTHROUGH_TTL_MS],
    ["move", INPUT_PASSTHROUGH_TTL_MS],
    ["press", INPUT_PASSTHROUGH_TTL_MS],
    ["release", INPUT_PASSTHROUGH_TTL_MS],
    ["clear-slow", INPUT_PASSTHROUGH_TTL_MS],
    ["begin", 4_000],
    ["move", 4_000],
    ["probe", 4_000],
    ["move", 3_999],
    ["press", 4_500],
    ["release", 4_500],
  ] as const)("handles %s delayed by %i ms without retrying input", async (phase, elapsed) => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
      const ctx = await manager.start("expiry");
      ctx.refStore.set("e1", 100, { tabId: 4 });
      const mouse: string[] = [];
      let passthrough = false;
      const sendInputPassthrough = vi.fn(async (_tab: number, message: InputPassthroughMessage) => {
        passthrough = message.phase === "begin";
        if (passthrough && phase === "begin") now += elapsed;
      });
      const bypassOverlay = vi.fn(async () => {});
      const fake = makeFakeCdp({
        "DOM.scrollIntoViewIfNeeded": () => ({}),
        "DOM.getContentQuads": () => ({ quads: [[0, 0, 40, 0, 40, 20, 0, 20]] }),
        "Input.dispatchMouseEvent": (params) => {
          const type = (params as { type: string }).type;
          mouse.push(type);
          if (
            (phase === "move" && type === "mouseMoved") ||
            (["press", "clear-slow"].includes(phase) && type === "mousePressed") ||
            (phase === "release" && type === "mouseReleased")
          )
            now += elapsed;
          return {};
        },
      });
      // Another concurrent lease may keep the point clear after ours has expired.
      fake.overlayHit.mockImplementation(async () => {
        if (phase === "probe" && mouse.length > 0) now += elapsed;
        return { result: { value: passthrough || phase === "clear-slow" ? "clear" : "covered" } };
      });
      const result = await handleClick(
        manager,
        { session_id: "expiry", ref: "e1" },
        { ...fake, bypassOverlay, sendInputPassthrough },
      );
      const blockedBeforePress = ["begin", "move", "probe"].includes(phase) && elapsed >= 4_000;
      if (phase === "clear-slow" || (!blockedBeforePress && elapsed < INPUT_PASSTHROUGH_TTL_MS)) {
        expect(result).not.toHaveProperty("code");
      } else {
        expect(result).toMatchObject({
          data: {
            reason: blockedBeforePress ? "input_not_ready" : "input_outcome_unknown",
            effect_state: blockedBeforePress ? "none" : "unknown",
          },
        });
      }
      if (phase === "clear-slow") expect(sendInputPassthrough).not.toHaveBeenCalled();
      else {
        expect(sendInputPassthrough.mock.calls.map(([, m]) => m.phase)).toEqual(["begin", "end"]);
        expect(bypassOverlay.mock.calls).toHaveLength(2);
      }
      expect(mouse).toEqual(
        blockedBeforePress && phase === "begin"
          ? []
          : blockedBeforePress
            ? ["mouseMoved"]
            : ["mouseMoved", "mousePressed", "mouseReleased"],
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves disabled click behavior to the browser without an AX preflight", async () => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await manager.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[0, 0, 40, 0, 40, 20, 0, 20]] }),
      "Input.dispatchMouseEvent": () => ({}),
      "Accessibility.getPartialAXTree": () => ({
        nodes: [
          { backendDOMNodeId: 100, properties: [{ name: "disabled", value: { value: true } }] },
        ],
      }),
    });
    expect(await handleClick(manager, { session_id: "aa11", ref: "e1" }, fake)).not.toHaveProperty(
      "code",
    );
    expect(fake.sent.some((c) => c.method === "Accessibility.getPartialAXTree")).toBe(false);
    expect(fake.sent.filter((c) => c.method.startsWith("Input."))).toHaveLength(3);
  });

  it("rejects click_count=0", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
    });

    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "@e3", click_count: 0 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({
      code: "invalid_params",
      message: "click_count must be a positive integer",
      data: { effect_state: "none" },
    });
    expect(res).not.toHaveProperty("data.reason");
    expect(fake.sent.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);
  });

  it("falls back to DOM.getBoxModel when quads are missing", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [] }),
      "DOM.getBoxModel": () => ({ model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } }),
      "Input.dispatchMouseEvent": () => ({}),
    });
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.x).toBeCloseTo(20);
    expect(res.y).toBeCloseTo(10);
  });

  it("returns permission_denied when the element has no visible box", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [] }),
      "DOM.getBoxModel": () => {
        throw new Error("Could not compute box model.");
      },
    });
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "permission_denied",
      message: /not visible/i,
      data: { reason: "element_not_visible" },
    });
  });

  it("clicks by selector and reports used_selector in the result", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
      "DOM.querySelector": (p) => {
        expect(p).toMatchObject({ nodeId: 1, selector: ".btn-go" });
        return { nodeId: 99 };
      },
      "DOM.describeNode": () => ({ node: { backendNodeId: 7777 } }),
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[0, 0, 50, 0, 50, 50, 0, 50]] }),
      "Input.dispatchMouseEvent": () => ({}),
    });
    const res = await handleClick(
      sm,
      { session_id: "aa11", selector: ".btn-go" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.used_selector).toBe(".btn-go");
    expect(res.used_ref).toBeUndefined();
  });

  it("falls back to Element.scrollIntoView when DOM.scrollIntoViewIfNeeded fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => {
        throw new Error("method not found");
      },
      "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
      "Runtime.callFunctionOn": () => ({ result: { type: "undefined" } }),
      "DOM.getContentQuads": () => ({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }),
      "Input.dispatchMouseEvent": () => ({}),
    });

    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    const fallback = fake.sent.find((c) => c.method === "Runtime.callFunctionOn");
    expect(fallback?.params).toMatchObject({ objectId: "obj-1" });
  });

  it("returns not_found when DOM.querySelector returns nodeId=0", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
      "DOM.querySelector": () => ({ nodeId: 0 }),
    });
    const res = await handleClick(
      sm,
      { session_id: "aa11", selector: ".missing" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "not_found", data: { reason: "selector_not_found" } });
  });

  it("reports a selector Chrome cannot parse as invalid_params, not a CDP failure", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      "DOM.getDocument": () => ({ root: { nodeId: 1 } }),
      "DOM.querySelector": () => {
        // The text chrome.debugger reports for a selector syntax error.
        throw new Error('{"code":-32000,"message":"DOM Error while querying"}');
      },
    });
    const res = await handleClick(
      sm,
      { session_id: "aa11", selector: 'button:has-text("Go")' },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      message: 'Invalid CSS selector: button:has-text("Go")',
    });
  });

  it("respects the AbortSignal", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const abort = new AbortController();
    abort.abort();
    const fake = makeFakeCdp({});
    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );
    expect(res).toMatchObject({ code: "cancelled" });
  });

  it("stops dispatching mouse events after a mid-click abort", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }),
      "Input.dispatchMouseEvent": (p) => {
        if ((p as { type?: string }).type === "mouseMoved") abort.abort();
        return {};
      },
    });

    const res = await handleClick(
      sm,
      { session_id: "aa11", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.sent.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(1);
  });
});

describe("click input readiness", () => {
  async function fixture(
    options: {
      visibility?: () => string;
      rendered?: () => boolean | Promise<boolean>;
      defaultTimeoutMs?: number;
      /** Return a promise to hold that command's reply. */
      onCommand?: (method: string, params: Record<string, unknown>) => unknown;
      ownsBackgroundExecution?: boolean;
      restoreBackgroundExecution?: () => void | Promise<void>;
    } = {},
  ) {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await manager.start("aa11");
    ctx.refStore.set("e1", 1234, { tabId: 4 });
    const handler = (method: string, value: object) => (params: unknown) =>
      options.onCommand?.(method, params as Record<string, unknown>) ?? value;
    const fake = makeFakeCdp(
      {
        "DOM.scrollIntoViewIfNeeded": handler("scroll", {}),
        "DOM.getContentQuads": handler("quads", { quads: [[0, 0, 40, 0, 40, 20, 0, 20]] }),
        "DOM.getBoxModel": handler("box", { model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } }),
        "Emulation.setFocusEmulationEnabled": handler("focus", {}),
        "Input.dispatchMouseEvent": handler("mouse", {}),
      },
      options.visibility ?? (() => "hidden"),
      options.rendered,
    );
    let attachmentId: string | undefined = "original";
    fake.cdp.getAttachmentId = () => attachmentId;
    if (options.ownsBackgroundExecution !== undefined) {
      fake.cdp.ownsBackgroundExecution = vi.fn(() => options.ownsBackgroundExecution as boolean);
    }
    const restore = options.restoreBackgroundExecution;
    if (restore) {
      fake.cdp.restoreBackgroundExecution = vi.fn(async () => {
        fake.sent.push({ tabId: 4, method: "restoreBackgroundExecution" });
        await restore();
      });
    }
    return {
      ...fake,
      ctx,
      replaceAttachment: (id?: string) => {
        attachmentId = id;
      },
      click: (signal?: AbortSignal, timeout_ms?: number) =>
        handleClick(
          manager,
          { session_id: "aa11", ref: "e1", timeout_ms },
          { ...fake, signal, defaultTimeoutMs: options.defaultTimeoutMs },
        ),
      press: (signal?: AbortSignal, timeout_ms?: number) =>
        handlePress(
          manager,
          { session_id: "aa11", key: "Enter", timeout_ms },
          { ...fake, signal, defaultTimeoutMs: options.defaultTimeoutMs },
        ),
      focusCommands: () =>
        fake.sent.filter((c) => c.method === "Emulation.setFocusEmulationEnabled"),
      mouseCommands: () => fake.sent.filter((c) => c.method === "Input.dispatchMouseEvent"),
    };
  }

  it("leaves visible pages and an existing focus override alone", async () => {
    const f = await fixture({ visibility: () => "visible" });
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.focusCommands()).toEqual([]);
    expect(f.mouseCommands()).toHaveLength(3);
  });

  it("samples visibility without changing an existing persistent background lease", async () => {
    const f = await fixture({
      ownsBackgroundExecution: true,
      visibility: () => "visible",
    });
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.cdp.ownsBackgroundExecution).toHaveBeenCalledWith("aa11", 4);
    expect(
      f.sent.some(
        (c) =>
          c.method === "Runtime.evaluate" &&
          (c.params as { expression?: string }).expression === "document.visibilityState",
      ),
    ).toBe(true);
    expect(f.focusCommands()).toEqual([]);
    expect(f.sent.some((c) => c.method === "Page.captureScreenshot")).toBe(false);
    expect(f.mouseCommands()).toHaveLength(3);
  });

  it("rejects hidden leased input before dispatch without toggling its focus override", async () => {
    const f = await fixture({ ownsBackgroundExecution: true, visibility: () => "hidden" });
    expect(await f.click()).toMatchObject({
      code: "cdp_failed",
      data: { reason: "input_not_ready", effect_state: "none" },
    });
    expect(f.focusCommands()).toEqual([]);
    expect(f.sent.some((c) => c.method === "Page.captureScreenshot")).toBe(false);
    expect(f.mouseCommands()).toEqual([]);
  });

  it("restores a hidden leased target through its owner and waits for a frame", async () => {
    let visibility = "hidden";
    const f = await fixture({
      ownsBackgroundExecution: true,
      visibility: () => visibility,
      restoreBackgroundExecution: () => {
        visibility = "visible";
      },
    });
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.cdp.restoreBackgroundExecution).toHaveBeenCalledWith("aa11", 4);
    expect(f.focusCommands()).toEqual([]);
    const expression = (c: { params?: object }) =>
      String((c.params as { expression?: string } | undefined)?.expression);
    const steps = f.sent.map((c) =>
      c.method === "Runtime.evaluate" && expression(c) === "document.visibilityState"
        ? "visibility"
        : c.method === "Runtime.evaluate" && expression(c).includes("requestAnimationFrame")
          ? "frames"
          : c.method,
    );
    const restored = steps.indexOf("restoreBackgroundExecution");
    expect(steps.slice(0, restored)).toEqual(["visibility"]);
    expect(steps.slice(restored, restored + 5)).toEqual([
      "restoreBackgroundExecution",
      "visibility",
      "Page.getFrameTree",
      "Page.createIsolatedWorld",
      "frames",
    ]);
    expect(f.sent[restored + 4]?.params).toHaveProperty("contextId", 3);
    expect(steps.indexOf("Input.dispatchMouseEvent")).toBeGreaterThan(restored + 4);
    expect(steps).not.toContain("Page.captureScreenshot");
    expect(steps).not.toContain("Page.bringToFront");
    expect(f.mouseCommands()).toHaveLength(3);
  });

  it.each([
    ["stays hidden", () => {}, "not visible"],
    [
      "fails",
      () => {
        throw new Error("resend failed");
      },
      "resend failed",
    ],
  ])("reports input_not_ready before dispatch when a restored lease %s", async (_case, restore, message) => {
    const f = await fixture({
      ownsBackgroundExecution: true,
      visibility: () => "hidden",
      restoreBackgroundExecution: restore,
    });
    const result = await f.click();
    expect(result).toMatchObject({
      code: "cdp_failed",
      data: { reason: "input_not_ready", effect_state: "none" },
    });
    expect((result as { message: string }).message).toContain(message);
    expect(f.cdp.restoreBackgroundExecution).toHaveBeenCalledOnce();
    expect(f.focusCommands()).toEqual([]);
    expect(f.mouseCommands()).toEqual([]);
  });

  it("reports input_not_ready when a restored lease produces no frame", async () => {
    let visibility = "hidden";
    const f = await fixture({
      ownsBackgroundExecution: true,
      visibility: () => visibility,
      rendered: () => false,
      restoreBackgroundExecution: () => {
        visibility = "visible";
      },
    });
    const result = await f.click();
    expect(result).toMatchObject({
      code: "cdp_failed",
      data: { reason: "input_not_ready", effect_state: "none" },
    });
    expect((result as { message: string }).message).toContain("did not produce a frame");
    expect(f.focusCommands()).toEqual([]);
    expect(f.mouseCommands()).toEqual([]);
  });

  it("cancels a pending lease restore without dispatching input", async () => {
    const controller = new AbortController();
    const f = await fixture({
      ownsBackgroundExecution: true,
      visibility: () => "hidden",
      restoreBackgroundExecution: () => {
        controller.abort();
        return new Promise<void>(() => {});
      },
    });
    const result = await f.click(controller.signal);
    expect(result).toMatchObject({ code: "cancelled", data: { effect_state: "none" } });
    expect(result).not.toHaveProperty("data.reason");
    expect(f.focusCommands()).toEqual([]);
    expect(f.mouseCommands()).toEqual([]);
  });

  it("wakes even an active-but-hidden page before geometry, then restores after release", async () => {
    const f = await fixture();
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.focusCommands().map((c) => c.params)).toEqual([{ enabled: true }, { enabled: false }]);
    const names = f.sent.map((c) => c.method);
    expect(names.indexOf("Emulation.setFocusEmulationEnabled")).toBeLessThan(
      names.indexOf("DOM.scrollIntoViewIfNeeded"),
    );
    expect(names.at(-1)).toBe("Emulation.setFocusEmulationEnabled");
    expect(f.mouseCommands().at(-1)?.params).toMatchObject({ type: "mouseReleased" });
    expect(f.cdp.trackSessionTab).toHaveBeenCalledWith("aa11", 4);
    expect(names).not.toContain("Page.bringToFront");
  });

  it.each([
    "before",
    "visibility",
    "enable",
    "mouseMoved",
    "mousePressed",
  ])("cleans up cancellation at %s without repeating the click", async (step) => {
    const controller = new AbortController();
    if (step === "before") controller.abort();
    const f = await fixture({
      visibility: () => {
        if (step === "visibility") controller.abort();
        return "hidden";
      },
      onCommand: (method, params) => {
        if (
          (method === "focus" && params.enabled && step === "enable") ||
          (method === "mouse" && params.type === step)
        )
          controller.abort();
      },
    });
    const result = await f.click(controller.signal);
    expect(result).toMatchObject({
      code: "cancelled",
      data: { effect_state: step === "mousePressed" ? "unknown" : "none" },
    });
    if (step !== "mousePressed") expect(result).not.toHaveProperty("data.reason");
    const enabled = !["before", "visibility"].includes(step);
    expect(f.focusCommands().map((c) => c.params)).toEqual(
      enabled ? [{ enabled: true }, { enabled: false }] : [],
    );
    const events = f.mouseCommands().map((c) => (c.params as { type: string }).type);
    expect(events).toEqual(
      step === "mousePressed"
        ? ["mouseMoved", "mousePressed", "mouseReleased"]
        : step === "mouseMoved"
          ? ["mouseMoved"]
          : [],
    );
  });

  it.each(["enable", "geometry", "press"])("restores focus after a %s failure", async (step) => {
    const f = await fixture({
      onCommand: (method, params) => {
        if (
          (step === "enable" && method === "focus" && params.enabled) ||
          (step === "geometry" && ["quads", "box"].includes(method)) ||
          (step === "press" && method === "mouse" && params.type === "mousePressed")
        )
          throw new Error("injected failure");
      },
    });
    const result = await f.click();
    expect(result).toMatchObject({
      data: { effect_state: step === "press" ? "unknown" : "none" },
    });
    if (step === "geometry") expect(result).not.toHaveProperty("data.reason", "input_not_ready");
    expect(f.focusCommands().map((c) => c.params)).toEqual([{ enabled: true }, { enabled: false }]);
    if (step === "press")
      expect(f.mouseCommands().at(-1)?.params).toMatchObject({ type: "mouseReleased" });
    else expect(f.mouseCommands()).toHaveLength(0);
  });

  it("restores the tab-scoped override after navigation in the same attachment", async () => {
    const f = await fixture({
      onCommand: (method, params) => {
        if (method === "mouse" && params.type === "mouseReleased") f.replaceAttachment("original");
      },
    });
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
  });

  it.each([
    undefined,
    "replacement",
  ])("does not reattach or alter a replaced attachment (%s)", async (id) => {
    const f = await fixture({
      onCommand: (method, params) => {
        if (method === "mouse" && params.type === "mouseReleased") f.replaceAttachment(id);
      },
    });
    expect(await f.click()).not.toHaveProperty("code");
    expect(f.focusCommands().map((c) => c.params)).toEqual([{ enabled: true }]);
  });

  it("rejects a document replaced during readiness before any pointer event", async () => {
    const f = await fixture({
      rendered: () => {
        f.ctx.refStore.invalidateTab(4);
        return true;
      },
    });
    expect(await f.click()).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found", effect_state: "none" },
    });
    expect(f.mouseCommands()).toEqual([]);
    expect(f.focusCommands().map((c) => c.params)).toEqual([{ enabled: true }, { enabled: false }]);
  });

  it("cancels a pending renderer frame and consumes its late reply without clicking", async () => {
    const controller = new AbortController();
    let complete!: (value: boolean) => void;
    const f = await fixture({
      rendered: () =>
        new Promise<boolean>((resolve) => {
          complete = resolve;
          controller.abort();
        }),
    });
    expect(await f.click(controller.signal)).toMatchObject({
      code: "cancelled",
      data: { effect_state: "none" },
    });
    complete(true);
    await Promise.resolve();
    expect(f.mouseCommands()).toEqual([]);
    expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
  });

  it("does not click when rendering fails to become ready", async () => {
    const f = await fixture({ rendered: () => false });
    expect(await f.click()).toMatchObject({ code: "cdp_failed", data: { effect_state: "none" } });
    expect(f.mouseCommands()).toHaveLength(0);
    expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
  });

  it("cancels a hung render wait and restores focus without waiting for the page", async () => {
    const controller = new AbortController();
    const f = await fixture({
      rendered: () => {
        controller.abort();
        return new Promise(() => {});
      },
    });
    expect(await f.click(controller.signal)).toMatchObject({ code: "cancelled" });
    expect(f.mouseCommands()).toHaveLength(0);
    expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
  });

  it("bounds a hung render wait independently of the page timers", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture({ rendered: () => new Promise(() => {}) });
      const click = f.click();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await click).toMatchObject({ code: "timeout", data: { effect_state: "none" } });
      expect(f.mouseCommands()).toHaveLength(0);
      expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports cleanup failure without retrying a completed click", async () => {
    const f = await fixture({
      onCommand: (method, params) => {
        if (method === "focus" && !params.enabled) throw new Error("cleanup failed");
      },
    });
    expect(await f.click()).toMatchObject({
      code: "cdp_failed",
      data: { effect_state: "unknown", cleanup_error: "cleanup failed" },
    });
    expect(f.mouseCommands()).toHaveLength(3);
  });

  describe("when the focus cleanup reply takes longer than a second", () => {
    /** Click a hidden page and hold the reply that turns focus emulation off. */
    async function clickWithHeldCleanup(status: "loading" | "complete", rendered = true) {
      let resolve!: (reply: object) => void;
      let reject!: (error: Error) => void;
      const f = await fixture({
        rendered: () => rendered,
        onCommand: (method, params) =>
          method === "focus" && !params.enabled
            ? new Promise((...settle) => {
                [resolve, reject] = settle;
              })
            : undefined,
      });
      f.tabsApi.get.mockImplementation(
        async (id) => ({ id, windowId: 100, active: true, status }) as chrome.tabs.Tab,
      );
      const detach = vi.fn(async () => {});
      f.cdp.detach = detach;
      const click = f.click();
      await vi.advanceTimersByTimeAsync(1000);
      return { ...f, result: await click, detach, resolve, reject };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps a click whose navigation is still waiting for a response", async () => {
      const f = await clickWithHeldCleanup("loading");
      expect(f.result).not.toHaveProperty("code");
      expect(f.mouseCommands()).toHaveLength(3);
      f.resolve({});
      await vi.runAllTimersAsync();
      expect(f.detach).not.toHaveBeenCalled();
    });

    it("fences the attachment if the late reply is an error", async () => {
      const f = await clickWithHeldCleanup("loading");
      expect(f.result).not.toHaveProperty("code");
      f.reject(new Error("command lost"));
      await vi.runAllTimersAsync();
      expect(f.detach).toHaveBeenCalledExactlyOnceWith(4, "original");
    });

    it("keeps the primary error of input that a loading page never received", async () => {
      const f = await clickWithHeldCleanup("loading", false);
      expect(f.result).toMatchObject({
        code: "cdp_failed",
        data: { reason: "input_not_ready", effect_state: "none" },
      });
      expect(f.result).not.toHaveProperty("data.cleanup_error");
      expect(f.mouseCommands()).toEqual([]);
      expect(f.detach).not.toHaveBeenCalled();
    });

    it("still reports and fences a page that is not loading", async () => {
      const f = await clickWithHeldCleanup("complete");
      expect(f.result).toMatchObject({
        code: "cdp_failed",
        data: {
          reason: "input_cleanup_failed",
          effect_state: "unknown",
          cleanup_error: "Timed out disabling focus emulation after input",
        },
      });
      expect(f.detach).toHaveBeenCalledExactlyOnceWith(4, "original");
    });

    it("keeps a click when pendingUrl or documentRevision already advanced at cleanup timeout", async () => {
      let resolve!: (reply: object) => void;
      const f = await fixture({
        onCommand: (method, params) =>
          method === "focus" && !params.enabled
            ? new Promise((r) => {
                resolve = r;
              })
            : undefined,
      });
      f.tabsApi.get.mockImplementation(
        async (id) =>
          ({
            id,
            windowId: 100,
            active: true,
            status: "complete",
            pendingUrl: "https://example.test/next",
          }) as chrome.tabs.Tab,
      );
      const detach = vi.fn(async () => {});
      f.cdp.detach = detach;
      const click = f.click();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await click).not.toHaveProperty("code");
      resolve({});
      await vi.runAllTimersAsync();
      expect(detach).not.toHaveBeenCalled();

      // Also when a fast navigation already bumped documentRevision before the cleanup reply arrived.
      const f2 = await fixture({
        onCommand: (method, params) => {
          if (method === "focus" && !params.enabled) {
            f2.ctx.refStore.invalidateTab(4);
            return new Promise((r) => {
              resolve = r;
            });
          }
          return undefined;
        },
      });
      f2.tabsApi.get.mockImplementation(
        async (id) => ({ id, windowId: 100, active: true, status: "complete" }) as chrome.tabs.Tab,
      );
      const click2 = f2.click();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await click2).not.toHaveProperty("code");
      resolve({});
      await vi.runAllTimersAsync();
    });

    it("treats a detached attachment during non-timeout focus cleanup as benign navigation teardown", async () => {
      let currentAttachment = "original";
      const f = await fixture({
        onCommand: (method, params) => {
          if (method === "focus" && !params.enabled) {
            currentAttachment = "replaced";
            return Promise.reject(new Error("Target closed"));
          }
          return undefined;
        },
      });
      f.cdp.getAttachmentId = () => currentAttachment;
      expect(await f.click()).not.toHaveProperty("code");
    });
  });

  it("does not classify an exception from a ready action as renderer unreadiness", async () => {
    const f = await fixture();
    const result = await withInputReady(f.ctx, 4, { cdp: f.cdp }, async () => {
      throw new Error("action geometry query failed");
    });
    expect(result).toMatchObject({
      code: "cdp_failed",
      message: "action geometry query failed",
      data: { effect_state: "none" },
    });
    expect(result).not.toHaveProperty("data.reason");
  });

  it("preserves the diagnostic message while warning about an attempted input", async () => {
    const f = await fixture();
    const result = await withInputReady(f.ctx, 4, { cdp: f.cdp }, async (input) => {
      input.markSent();
      return {
        code: "not_found" as const,
        message: "visual target changed after the first click",
        data: { reason: "visual_capture_stale" as const },
      };
    });
    expect(result).toEqual({
      code: "not_found",
      message: "visual target changed after the first click",
      data: { reason: "input_outcome_unknown", effect_state: "unknown" },
    });
  });

  it.each([
    "click",
    "press",
  ] as const)("uses the configured %s timeout unless the caller overrides it", async (tool) => {
    vi.useFakeTimers();
    try {
      for (const timeout_ms of [undefined, 200]) {
        const f = await fixture({ defaultTimeoutMs: 80, rendered: () => new Promise(() => {}) });
        let finished = false;
        const pending = f[tool](undefined, timeout_ms).then((result) => {
          finished = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync((timeout_ms ?? 80) - 1);
        expect(finished).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(finished).toBe(true);
        expect(await pending).toMatchObject({
          code: "timeout",
          data: { reason: "input_not_ready", effect_state: "none" },
        });
        expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the caller's remaining deadline for a hung readiness step", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture({
        onCommand: (method, params) => {
          if (method === "focus" && params.enabled) vi.advanceTimersByTime(60);
        },
        rendered: () => new Promise(() => {}),
      });
      const click = f.click(undefined, 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await click).toMatchObject({
        code: "timeout",
        data: { reason: "input_not_ready", effect_state: "none" },
      });
      expect(f.mouseCommands()).toEqual([]);
      expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not press after geometry consumes the input deadline", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture({
        onCommand: (method) => {
          if (method === "quads") vi.advanceTimersByTime(100);
        },
      });
      expect(await f.click(undefined, 50)).toMatchObject({
        code: "timeout",
        data: { effect_state: "none" },
      });
      expect(
        f.mouseCommands().some((c) => (c.params as { type: string }).type === "mousePressed"),
      ).toBe(false);
      expect(f.focusCommands().at(-1)?.params).toEqual({ enabled: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the primary error when cleanup also fails", async () => {
    const f = await fixture({
      onCommand: (method, params) => {
        if (method === "focus")
          throw new Error(params.enabled ? "enable failed" : "cleanup failed");
      },
    });
    expect(await f.click()).toMatchObject({
      code: "cdp_failed",
      message: "enable failed",
      data: { effect_state: "none", cleanup_error: "cleanup failed" },
    });
    expect(f.mouseCommands()).toHaveLength(0);
  });

  it("enables focus emulation before unselecting a shared Linux tab, releases tab-creation barrier before clicking, and keeps failed temporary tabs off default routing", async () => {
    const { waitForTabCreation } = await import("@/session-manager/tab-creation");
    const { resolveTargetTab } = await import("../shared");
    const events: string[] = [];
    let activeTabId = 4;
    let tempAlive = false;
    let failCleanup = false;
    const tabsState = () => [
      {
        id: 4,
        windowId: 100,
        active: activeTabId === 4,
        url: "https://app.test/",
        lastAccessed: 10,
      },
      ...(tempAlive
        ? [
            {
              id: 99,
              windowId: 100,
              active: activeTabId === 99,
              url: "about:blank",
              lastAccessed: 20,
            },
          ]
        : []),
    ];
    const prevChrome = globalThis.chrome;
    vi.stubGlobal("chrome", {
      runtime: { getPlatformInfo: vi.fn(async () => ({ os: "linux" })) },
      windows: { get: vi.fn(async () => ({ id: 100, focused: false })) },
      tabs: {
        get: vi.fn(async (id: number) => {
          const found = tabsState().find((t) => t.id === id);
          if (!found) throw new Error("no tab");
          return found;
        }),
        query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
          tabsState().filter((t) => (q.active === undefined ? true : t.active === q.active)),
        ),
        create: vi.fn(async () => {
          events.push("tabs.create:99");
          tempAlive = true;
          return { id: 99, windowId: 100, active: false, url: "about:blank" };
        }),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => {
          if (failCleanup && id === 4) throw new Error("restore active failed");
          events.push(`tabs.update:${id}:${props.active}`);
          if (props.active) activeTabId = id;
          return { id, windowId: 100, active: Boolean(props.active) };
        }),
        remove: vi.fn(async (id: number) => {
          if (failCleanup) throw new Error("remove temp failed");
          events.push(`tabs.remove:${id}`);
          if (id === 99) tempAlive = false;
        }),
      },
    });
    try {
      let focusEmulated = false;
      const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
      const ctx = await manager.start("linux-shared");
      // Make tab 4 the sole controlled tab so a temporary blank tab must be created.
      ctx.agentCreatedTabs.clear();
      ctx.agentCreatedTabs.add(4);
      ctx.refStore.set("e1", 1234, { tabId: 4 });
      let barrierResolvedDuringClick = false;
      const fake = makeFakeCdp(
        {
          "DOM.scrollIntoViewIfNeeded": () => ({}),
          "DOM.getContentQuads": () => ({ quads: [[0, 0, 40, 0, 40, 20, 0, 20]] }),
          "Emulation.setFocusEmulationEnabled": (params: unknown) => {
            const enabled = Boolean((params as { enabled?: boolean }).enabled);
            focusEmulated = enabled;
            events.push(`focus:${enabled}`);
            return {};
          },
          "Input.dispatchMouseEvent": (params: unknown) => {
            const type = String((params as { type?: string }).type);
            if (type === "mousePressed") {
              events.push(
                `mousePressed:active=${activeTabId}:claimed=${ctx.agentCreatedTabs.has(99)}`,
              );
              void waitForTabCreation(ctx).then(() => {
                barrierResolvedDuringClick = true;
              });
            }
            return {};
          },
        },
        () => (activeTabId === 4 || focusEmulated ? "visible" : "hidden"),
      );

      expect(
        await handleClick(
          manager,
          { session_id: "linux-shared", ref: "e1" },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).not.toHaveProperty("code");
      await Promise.resolve();
      expect(barrierResolvedDuringClick).toBe(true);
      // Focus emulation enabled BEFORE unselecting tab 4 (no premature blur on shared tab),
      // mousePressed ran while tab 99 was active and claimed, then tab 4 restored & tab 99 removed.
      expect(events).toEqual([
        "focus:true",
        "tabs.create:99",
        "tabs.update:99:true",
        "mousePressed:active=99:claimed=true",
        "tabs.update:4:true",
        "tabs.remove:99",
        "focus:false",
      ]);
      expect(ctx.agentCreatedTabs.has(99)).toBe(false);

      // Now simulate cleanup failure on both update(4) and remove(99):
      // temporary tab 99 stays claimed (never leaked to user windows) and never becomes default target.
      events.length = 0;
      failCleanup = true;
      const cleanupFailed = await handleClick(
        manager,
        { session_id: "linux-shared", ref: "e1" },
        { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
      );
      expect(cleanupFailed).toMatchObject({
        code: "cdp_failed",
        data: { reason: "input_cleanup_failed", effect_state: "unknown" },
      });
      expect(ctx.agentCreatedTabs.has(99)).toBe(true);
      const resolvedDefault = await resolveTargetTab(
        manager,
        ctx,
        undefined,
        globalThis.chrome.tabs,
      );
      expect(resolvedDefault).toMatchObject({ tabId: 4 });
    } finally {
      vi.stubGlobal("chrome", prevChrome);
    }
  });

  it("unselects a leased Linux tab before sampling visibility so a lost focus override triggers restoreLeasedInput, and covers drag/upload/download", async () => {
    const { handleDrag } = await import("../drag");
    const { handleUpload } = await import("../upload");
    const { handleDownload } = await import("../download");
    let activeTabId = 4;
    let leaseOverrideIntact = false;
    const unselectedDuringPress: string[] = [];
    const tabsState = () => [
      { id: 1, windowId: 100, active: activeTabId === 1, url: "about:blank" },
      { id: 4, windowId: 100, active: activeTabId === 4, url: "https://app.test/" },
    ];
    const prevChrome = globalThis.chrome;
    vi.stubGlobal("chrome", {
      runtime: { getPlatformInfo: vi.fn(async () => ({ os: "linux" })) },
      windows: { get: vi.fn(async () => ({ id: 100, focused: false })) },
      tabs: {
        get: vi.fn(async (id: number) => tabsState().find((t) => t.id === id)!),
        query: vi.fn(async (q: chrome.tabs.QueryInfo) =>
          tabsState().filter((t) => (q.active === undefined ? true : t.active === q.active)),
        ),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => {
          if (props.active) activeTabId = id;
          return { id, windowId: 100, active: Boolean(props.active) };
        }),
        create: vi.fn(),
        remove: vi.fn(),
      },
    });
    try {
      const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
      const ctx = await manager.start("linux-leased");
      ctx.agentCreatedTabs.add(1);
      ctx.agentCreatedTabs.add(4);
      ctx.refStore.set("e1", 1234, { tabId: 4 });
      ctx.refStore.set("e2", 5678, { tabId: 4 });

      let currentTool = "click";
      const fake = makeFakeCdp(
        {
          "Page.enable": () => ({}),
          "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main" } } }),
          "DOM.enable": () => ({}),
          "Page.setInterceptFileChooserDialog": () => ({}),
          "DOM.scrollIntoViewIfNeeded": () => ({}),
          "DOM.describeNode": () => ({
            node: {
              nodeId: 10,
              backendNodeId: 1234,
              nodeName: "INPUT",
              attributes: ["type", "file"],
            },
          }),
          "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
          "DOM.getNodeForLocation": () => ({ backendNodeId: 1234, frameId: "main" }),
          "Runtime.callFunctionOn": () => ({ result: { value: true } }),
          "Runtime.releaseObjectGroup": () => ({}),
          "DOM.setFileInputFiles": () => ({}),
          "DOM.getContentQuads": () => ({ quads: [[0, 0, 40, 0, 40, 20, 0, 20]] }),
          "DOM.getBoxModel": () => ({ model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } }),
          "Input.dispatchMouseEvent": (params: unknown) => {
            if ((params as { type?: string }).type === "mousePressed") {
              unselectedDuringPress.push(`${currentTool}:${activeTabId}`);
              if (currentTool === "upload") {
                cdpListener?.(rootEventSource(4), "Page.fileChooserOpened", {
                  mode: "selectSingle",
                  backendNodeId: 1234,
                });
              }
              if (currentTool === "download") {
                queueMicrotask(() => {
                  const completedItem = {
                    id: 77,
                    state: "complete",
                    filename: "/tmp/bsk-dl/report.csv",
                    url: "https://app.test/report.csv",
                    finalUrl: "https://app.test/report.csv",
                    mime: "text/csv",
                    danger: "safe",
                    bytesReceived: 4,
                    totalBytes: 4,
                    fileSize: 4,
                    exists: true,
                    incognito: false,
                    paused: false,
                    canResume: false,
                    startTime: new Date().toISOString(),
                  } as chrome.downloads.DownloadItem;
                  cdpListener?.(rootEventSource(4), "Page.downloadWillBegin", {
                    url: "https://app.test/report.csv",
                    suggestedFilename: "report.csv",
                  });
                  determiningFilename?.(completedItem, () => {});
                  downloadCreated?.(completedItem);
                });
              }
            }
            return {};
          },
        },
        // Active tab in unfocused X11 window reports "visible" even when override was lost,
        // and only turns "hidden" once unselected to tab 1!
        () => (activeTabId === 4 || leaseOverrideIntact ? "visible" : "hidden"),
      );
      let cdpListener: Parameters<CdpRunner["onEvent"]>[1] | undefined;
      fake.cdp.onEvent = (_tabId, fn) => {
        cdpListener = fn;
        return { dispose: () => {} };
      };
      fake.cdp.ownsBackgroundExecution = vi.fn(() => true);
      fake.cdp.restoreBackgroundExecution = vi.fn(async () => {
        leaseOverrideIntact = true;
      });

      // 1. Click: unselects tab 4 -> sees "hidden" -> calls restoreBackgroundExecution -> clicks -> restores tab 4.
      expect(
        await handleClick(
          manager,
          { session_id: "linux-leased", ref: "e1" },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).not.toHaveProperty("code");
      expect(fake.cdp.restoreBackgroundExecution).toHaveBeenCalledOnce();
      expect(activeTabId).toBe(4);

      // 2. Drag: also passes preserveWindowFocus: true -> unselects tab 4 before mousePressed.
      currentTool = "drag";
      expect(
        await handleDrag(
          manager,
          {
            session_id: "linux-leased",
            source: { ref: "e1" },
            delta: { x: 20, y: 0 },
            duration_ms: 16,
          },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).not.toHaveProperty("code");
      expect(activeTabId).toBe(4);

      // 3. Upload (input mode): passes preserveWindowFocus: true -> unselects tab 4 before mousePressed.
      currentTool = "upload";
      expect(
        await handleUpload(
          manager,
          {
            session_id: "linux-leased",
            ref: "e1",
            mode: "input",
            files: [{ transfer_id: "tx-1", staged_path: "/tmp/a.txt", name: "a.txt" }],
          },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).not.toHaveProperty("code");
      expect(activeTabId).toBe(4);

      // 4. Download: passes preserveWindowFocus: true -> unselects tab 4 before mousePressed.
      currentTool = "download";
      let downloadCreated: ((item: chrome.downloads.DownloadItem) => void) | undefined;
      let determiningFilename:
        | ((
            item: chrome.downloads.DownloadItem,
            suggest: (suggestion?: chrome.downloads.DownloadFilenameSuggestion) => void,
          ) => void | true)
        | undefined;
      const noop = { addListener: () => {}, removeListener: () => {} };
      expect(
        await handleDownload(
          manager,
          { session_id: "linux-leased", ref: "e1", browser_relative_dir: "bsk-dl" },
          {
            cdp: fake.cdp,
            tabsApi: globalThis.chrome.tabs,
            navigationTargets: {
              onCreatedNavigationTarget: noop,
            },
            downloads: {
              onCreated: {
                addListener: (fn) => {
                  downloadCreated = fn;
                },
                removeListener: () => {},
              },
              onChanged: noop,
              onDeterminingFilename: {
                addListener: (fn) => {
                  determiningFilename = fn;
                },
                removeListener: () => {},
              },
              search: async () => [
                {
                  id: 77,
                  state: "complete",
                  filename: "/tmp/bsk-dl/report.csv",
                  url: "https://app.test/report.csv",
                  finalUrl: "https://app.test/report.csv",
                  mime: "text/csv",
                  danger: "safe",
                  bytesReceived: 4,
                  totalBytes: 4,
                  fileSize: 4,
                  exists: true,
                } as chrome.downloads.DownloadItem,
              ],
              cancel: async () => {},
              removeFile: async () => {},
            },
          },
        ),
      ).not.toHaveProperty("code");
      expect(activeTabId).toBe(4);

      expect(unselectedDuringPress).toEqual(["click:1", "drag:1", "upload:1", "download:1"]);

      // 5. If selecting the reused home tab (1) fails transiently, home is not left poisoned in temporaryInputTabs.
      vi.mocked(globalThis.chrome.tabs.update).mockRejectedValueOnce(
        new Error("select home failed"),
      );
      expect(
        await handleClick(
          manager,
          { session_id: "linux-leased", ref: "e1" },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).toMatchObject({ code: "cdp_failed", data: { effect_state: "none" } });
      expect(ctx.temporaryInputTabs?.has(1) ?? false).toBe(false);
      expect(
        await handleClick(
          manager,
          { session_id: "linux-leased", ref: "e1" },
          { cdp: fake.cdp, tabsApi: globalThis.chrome.tabs },
        ),
      ).not.toHaveProperty("code");
      expect(globalThis.chrome.tabs.create).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("chrome", prevChrome);
    }
  });
});

describe("handleHover", () => {
  it("keeps overlay bypass enabled after a successful hover when requested", async () => {
    const bypassOverlay = vi.fn().mockResolvedValue(undefined);
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      "Runtime.evaluate": (params: unknown) => {
        const expr = String((params as { expression?: string })?.expression ?? "");
        if (expr.includes("overlayHostPresent") && !expr.includes("hitIndex")) {
          return { result: { value: { overlayHostPresent: true, overlayHostConnected: true } } };
        }
        if (expr.includes("hitIndex")) {
          return {
            result: {
              value: { overlayHostPresent: true, overlayHostConnected: true, hitIndex: 0 },
            },
          };
        }
        throw new Error(`unexpected Runtime.evaluate: ${expr.slice(0, 80)}`);
      },
      "Input.dispatchMouseEvent": () => ({}),
    });

    const res = await handleHover(
      sm,
      { session_id: "aa11", ref: "@e3", settle_ms: 0 },
      {
        cdp: fake.cdp,
        tabsApi: fake.tabsApi,
        bypassOverlay,
        keepOverlayBypassAfterHover: true,
      },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toMatchObject({ tab_id: 4, used_ref: "e3", x: 60, y: 40 });
    expect(bypassOverlay).toHaveBeenCalledTimes(1);
    expect(bypassOverlay).toHaveBeenCalledWith(4, true);
  });

  it("rejects an occluded target via verifyPointerTarget before moving the pointer", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main" } } }),
      "DOM.getNodeForLocation": () => ({ backendNodeId: 9999 }),
      "DOM.resolveNode": (params: unknown) => ({
        object: {
          objectId:
            (params as { backendNodeId?: number }).backendNodeId === 1234 ? "target" : "blocker",
        },
      }),
      "Runtime.callFunctionOn": () => ({ result: { value: false } }),
      "Runtime.releaseObjectGroup": () => ({}),
      "Input.dispatchMouseEvent": () => ({}),
    });
    fake.cdp.verifyPointerTarget = pointerTargetValidator(fake.cdp);

    const res = await handleHover(
      sm,
      { session_id: "aa11", ref: "@e3", settle_ms: 0 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({
      code: "permission_denied",
      data: { reason: "target_covered", effect_state: "none" },
    });
    expect(fake.sent.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);
  });

  it("wakes a hidden tab with preserveWindowFocus and maps StaleFrameHandleError to ref_not_found", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4, frameId: "child", loaderId: "old-loader" });
    const fake = makeFakeCdp(
      {
        "Emulation.setFocusEmulationEnabled": () => ({}),
        "DOM.scrollIntoViewIfNeeded": () => {
          throw new StaleFrameHandleError({ tabId: 4, frameId: "child" });
        },
      },
      () => "hidden",
    );

    const res = await handleHover(
      sm,
      { session_id: "aa11", ref: "@e3", settle_ms: 0 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found" },
    });
    expect(
      fake.sent
        .filter((c) => c.method === "Emulation.setFocusEmulationEnabled")
        .map((c) => c.params),
    ).toEqual([{ enabled: true }, { enabled: false }]);
  });
});

describe("handleFocus and handleBlur", () => {
  it("focuses a ref and verifies the deep active element", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.focus": () => ({}),
      "DOM.resolveNode": () => ({ object: { objectId: "focus-target" } }),
      "Runtime.callFunctionOn": () => ({ result: { value: true } }),
    });

    const res = await handleFocus(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toMatchObject({ tab_id: 4, used_ref: "e3", focused: true });
    expect(fake.sent.map((call) => call.method)).toEqual([
      "DOM.scrollIntoViewIfNeeded",
      "DOM.resolveNode",
      "DOM.focus",
      "Runtime.callFunctionOn",
      "Runtime.releaseObject",
    ]);
  });

  it("focuses an OOPIF ref in its CDP session", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, {
      tabId: 4,
      frameId: "child-frame",
      loaderId: "child-loader",
    });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
    });
    fake.cdp.getFrameDocuments = vi.fn(async () => ({
      rootFrameId: "main",
      frames: [
        {
          handle: toFrameDocumentHandle(4, { frameId: "main", loaderId: "main-loader" }),
          frameId: "main",
          loaderId: "main-loader",
          processKey: "root",
          isOutOfProcess: false,
        },
        {
          handle: toFrameDocumentHandle(4, { frameId: "child-frame", loaderId: "child-loader" }),
          frameId: "child-frame",
          parentFrameId: "main",
          ownerBackendNodeId: 99,
          loaderId: "child-loader",
          processKey: "oopif:child-frame",
          isOutOfProcess: true,
        },
      ],
    }));
    const targetCalls: Array<{ frameId?: string; method: string }> = [];
    fake.cdp.sendToFrame = vi.fn(async (handle, method, params) => {
      if (handle.frameId !== "child-frame") {
        return fake.cdp.send(handle.tabId, method, params);
      }
      targetCalls.push({ frameId: handle.frameId, method });
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.focus" || method === "Runtime.releaseObject") return {};
      if (method === "DOM.resolveNode") return { object: { objectId: "focus-target" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: true } };
      throw new Error(`unexpected child CDP call ${method}`);
    }) as CdpRunner["sendToFrame"];

    const res = await handleFocus(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.focused).toBe(true);
    expect(targetCalls).toEqual([
      { frameId: "child-frame", method: "DOM.scrollIntoViewIfNeeded" },
      { frameId: "child-frame", method: "DOM.resolveNode" },
      { frameId: "child-frame", method: "DOM.focus" },
      { frameId: "child-frame", method: "Runtime.callFunctionOn" },
      { frameId: "child-frame", method: "Runtime.releaseObject" },
    ]);
  });

  it("does not focus after cancellation during scrolling", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => {
        abort.abort();
        return {};
      },
    });

    const res = await handleFocus(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.sent.some((call) => call.method === "DOM.focus")).toBe(false);
  });

  it("blurs a ref and returns its previous focus state", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "focus-target" } }),
      "Runtime.callFunctionOn": vi
        .fn()
        .mockResolvedValueOnce({ result: { value: { ok: true, was_focused: true } } })
        .mockResolvedValueOnce({ result: { value: false } }),
    });

    const res = await handleBlur(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res).toMatchObject({
      tab_id: 4,
      used_ref: "e3",
      was_focused: true,
      focused: false,
    });
    expect(fake.sent.map((call) => call.method)).toEqual([
      "DOM.resolveNode",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
      "Runtime.releaseObject",
    ]);
  });

  it("rejects a target that does not implement blur", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e3", 1234, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "focus-target" } }),
      "Runtime.callFunctionOn": () => ({
        result: { value: { ok: false, was_focused: false, focused: false } },
      }),
    });

    const res = await handleBlur(
      sm,
      { session_id: "aa11", ref: "@e3" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({ code: "invalid_params", message: /does not support blur/ });
  });
});

function successfulFillScript(params: unknown) {
  const script = params as { arguments?: Array<{ value: unknown }>; functionDeclaration: string };
  const args = script.arguments ?? [];
  if (script.functionDeclaration.startsWith("async function(value, clearBefore")) {
    const expected = String(args[0]?.value ?? "");
    const clearBefore = Boolean(args[1]?.value ?? true);
    return {
      result: {
        value: {
          before: "",
          expected,
          write: "insert",
          native: true,
          supportsSelection: true,
          isSensitive: false,
          focused: true,
          hasFocus: true,
          cleared: clearBefore,
          readyForInsert: true,
        },
      },
    };
  }
  if (script.functionDeclaration.startsWith("async function(notifyInput, expected")) {
    const expected = String(args[1]?.value ?? "");
    return {
      result: {
        value: {
          connected: true,
          matches: true,
          valueLength: expected.length,
          sensitive: false,
          actualValue: expected,
          formatted: false,
        },
      },
    };
  }
  return {
    result: {
      value: "ready",
    },
  };
}

describe("handleFill", () => {
  it("returns not_found for unknown ref", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e99", value: "hello" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "not_found", data: { reason: "ref_not_found" } });
    expect(fake.cdp.send).not.toHaveBeenCalled();
  });

  it("rejects non-fillable elements as invalid_params", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "obj-btn" } }),
      "Runtime.callFunctionOn": () => ({
        result: {
          value: {
            reason: "target_not_fillable",
            error:
              "fill requires an enabled text input, textarea, date/time control, or contenteditable editing host",
          },
        },
      }),
      "Runtime.releaseObject": () => ({}),
    });
    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "hi" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      message: /text input|not fillable/i,
      data: { reason: "target_not_fillable" },
    });
  });

  it("fills an <input> via Runtime.callFunctionOn + Input.insertText", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
      "Runtime.callFunctionOn": successfulFillScript,
      "Runtime.releaseObject": () => ({}),
      "Input.insertText": () => ({}),
    });
    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "hello" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.value_length).toBe(5);
    expect(res.tab_id).toBe(4);
    expect(res.used_ref).toBe("e1");
    const insert = fake.sent.find((c) => c.method === "Input.insertText");
    expect(insert?.params).toEqual({ text: "hello" });
    // Optimistic 3-step fast path runs Step 1 prepare + Step 3 verify (2 script calls).
    const callFns = fake.sent.filter((c) => c.method === "Runtime.callFunctionOn");
    expect(callFns).toHaveLength(2);
  });

  it("passes clear_before=false to preparation and verifies the result", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 1, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "obj-2" } }),
      "Runtime.callFunctionOn": (p) => {
        const script = p as { arguments?: Array<{ value: unknown }>; functionDeclaration: string };
        if (script.functionDeclaration.startsWith("async function(value, clearBefore")) {
          expect(script.arguments?.[1].value).toBe(false);
        }
        return successfulFillScript(p);
      },
      "Runtime.releaseObject": () => ({}),
      "Input.insertText": () => ({}),
    });
    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "x", clear_before: false },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.value_length).toBe(1);
  });

  it("treats contenteditable=true as fillable", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 7, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "obj-3" } }),
      "Runtime.callFunctionOn": successfulFillScript,
      "Runtime.releaseObject": () => ({}),
      "Input.insertText": () => ({}),
    });
    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "rich" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect("code" in res).toBe(false);
  });

  it("stops before Input.insertText when abort fires after clearing", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.resolveNode": () => ({ object: { objectId: "obj-1" } }),
      "Runtime.callFunctionOn": () => {
        abort.abort();
        return { result: { type: "undefined" } };
      },
      "Runtime.releaseObject": () => ({}),
      "Input.insertText": () => ({}),
    });

    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "hello" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.sent.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("stops before focus when abort fires after fill scroll", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4, frameId: "subframe-1" });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => {
        abort.abort();
        return {};
      },
      "DOM.focus": () => ({}),
      "DOM.resolveNode": () => ({ object: { objectId: "fill-target" } }),
      "Runtime.callFunctionOn": successfulFillScript,
      "Runtime.releaseObject": () => ({}),
    });
    fake.cdp.getFrameDocuments = async () => ({
      rootFrameId: "root",
      frames: [
        {
          handle: toFrameDocumentHandle(4, { frameId: "root", loaderId: "" }),
          frameId: "root",
          loaderId: "",
          processKey: "root",
          isOutOfProcess: false,
        },
        {
          handle: toFrameDocumentHandle(4, { frameId: "subframe-1", loaderId: "" }),
          frameId: "subframe-1",
          loaderId: "",
          parentFrameId: "root",
          ownerBackendNodeId: 900,
          processKey: "root",
          isOutOfProcess: false,
        },
      ],
    });

    const res = await handleFill(
      sm,
      { session_id: "aa11", ref: "e1", value: "hello" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.sent.some((c) => c.method === "DOM.focus")).toBe(false);
    expect(fake.sent.some((c) => c.method === "DOM.resolveNode")).toBe(false);
  });
});

describe("parseKeySpec", () => {
  it("splits compound expressions into modifiers + base key", () => {
    expect(parseKeySpec("Ctrl+A")).toEqual({ key: "A", modifiers: ["ctrl"] });
    expect(parseKeySpec("Meta+Shift+P")).toEqual({
      key: "P",
      modifiers: ["meta", "shift"],
    });
  });
  it("treats single keys as no-modifier presses", () => {
    expect(parseKeySpec("Enter")).toEqual({ key: "Enter", modifiers: [] });
    expect(parseKeySpec("a")).toEqual({ key: "a", modifiers: [] });
    expect(parseKeySpec("+")).toEqual({ key: "+", modifiers: [] });
  });
  it("normalises modifier casing", () => {
    expect(parseKeySpec("CONTROL+SHIFT+P")).toEqual({
      key: "P",
      modifiers: ["ctrl", "shift"],
    });
  });
  it.each([
    { spec: "Ctrl++", modifiers: ["ctrl"] },
    { spec: "Ctrl+Shift++", modifiers: ["ctrl", "shift"] },
    { spec: "Cmd++", modifiers: ["meta"] },
    { spec: "Shift++", modifiers: ["shift"] },
    { spec: " cOnTrOl + + ", modifiers: ["ctrl"] },
  ])("preserves the plus key in $spec", ({ spec, modifiers }) => {
    expect(parseKeySpec(spec)).toEqual({ key: "+", modifiers });
  });
  it.each([
    { spec: "Crtl++", key: "Crtl++", modifiers: [] },
    { spec: "Ctrl+Bogus++", key: "Bogus", modifiers: ["ctrl"] },
    { spec: "Ctrl+A++", key: "A", modifiers: ["ctrl"] },
  ])("does not replace the existing key in $spec", ({ spec, key, modifiers }) => {
    expect(parseKeySpec(spec)).toEqual({ key, modifiers });
  });
});

describe("resolveKeyDescriptor", () => {
  it("maps Enter to key/code/text", () => {
    expect(resolveKeyDescriptor("Enter")).toEqual({
      key: "Enter",
      code: "Enter",
      text: "\r",
      windowsVirtualKeyCode: 13,
    });
  });
  it("maps single lowercase letters", () => {
    expect(resolveKeyDescriptor("a")).toMatchObject({ key: "a", code: "KeyA", text: "a" });
  });
  it("maps single uppercase letters with the right CDP code", () => {
    expect(resolveKeyDescriptor("A")).toMatchObject({ key: "A", code: "KeyA", text: "A" });
  });
  it("maps digits", () => {
    expect(resolveKeyDescriptor("3")).toMatchObject({ key: "3", code: "Digit3", text: "3" });
  });
  it.each([
    ["a", "A", "KeyA", 65],
    ["A", "A", "KeyA", 65],
    ["1", "!", "Digit1", 49],
    ["0", ")", "Digit0", 48],
    [";", ":", "Semicolon", 186],
    ["\\", "|", "Backslash", 220],
    ["?", "?", "Slash", 191],
  ])("with shift, %s carries the shifted character %s on the same physical key", (key, typed, code, vk) => {
    expect(resolveKeyDescriptor(key, true)).toEqual({
      key: typed,
      code,
      text: typed,
      windowsVirtualKeyCode: vk,
    });
  });
  it("leaves named keys alone with shift", () => {
    expect(resolveKeyDescriptor("Tab", true)).toEqual(resolveKeyDescriptor("Tab"));
  });
  it("recognises arrow keys", () => {
    expect(resolveKeyDescriptor("ArrowLeft")).toMatchObject({ code: "ArrowLeft" });
  });
  it("returns null for unknown keys", () => {
    expect(resolveKeyDescriptor("UnknownKey")).toBeNull();
  });
  it("maps special keys without requiring CDP casing", () => {
    expect(resolveKeyDescriptor("enter")).toEqual(resolveKeyDescriptor("Enter"));
    expect(resolveKeyDescriptor("ESCAPE")).toEqual(resolveKeyDescriptor("Escape"));
    expect(resolveKeyDescriptor("arrowdown")).toMatchObject({ code: "ArrowDown" });
    expect(resolveKeyDescriptor("space")).toMatchObject({ key: " ", code: "Space" });
  });
  // A code-less descriptor makes Chromium report `code: ""`/`keyCode: 0`,
  // so `Ctrl+/` never reaches a handler that keys off `event.code`.
  it("maps common punctuation to its physical code and virtual key code", () => {
    expect(resolveKeyDescriptor("/")).toEqual({
      key: "/",
      code: "Slash",
      text: "/",
      windowsVirtualKeyCode: 191,
    });
    expect(resolveKeyDescriptor("-")).toMatchObject({ code: "Minus", windowsVirtualKeyCode: 189 });
    expect(resolveKeyDescriptor("=")).toMatchObject({ code: "Equal", windowsVirtualKeyCode: 187 });
    expect(resolveKeyDescriptor(";")).toMatchObject({
      code: "Semicolon",
      windowsVirtualKeyCode: 186,
    });
    // Shifted glyphs live on the same physical key.
    expect(resolveKeyDescriptor("?")).toEqual({
      key: "?",
      code: "Slash",
      text: "?",
      windowsVirtualKeyCode: 191,
    });
    expect(resolveKeyDescriptor(":")).toMatchObject({ code: "Semicolon" });
  });
});

// PressResult also has a `code` field (the CDP keyboard code), so
// `"code" in res` is not enough to distinguish from an RpcError. The
// helper below narrows by checking for `key`/`tab_id` and asserts
// success without dropping the structural type information.
import type { PressResult, RpcError } from "@/transport/types";

function expectPressOk(res: PressResult | RpcError): asserts res is PressResult {
  if (!("tab_id" in res) || "message" in res) {
    throw new Error(`unexpected press response: ${JSON.stringify(res)}`);
  }
}

describe("handlePress", () => {
  it("returns not_found for unknown ref", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handlePress(
      sm,
      { session_id: "aa11", ref: "@e99", key: "Enter" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "not_found", data: { reason: "ref_not_found" } });
    expect(fake.cdp.send).not.toHaveBeenCalled();
  });

  it("dispatches rawKeyDown + char + keyUp for a printable letter", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      "Input.dispatchKeyEvent": () => ({}),
    });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "a" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    expect(res.key).toBe("a");
    expect(res.code).toBe("KeyA");
    expect(res.modifiers).toEqual([]);
    const calls = fake.sent.filter((c) => c.method === "Input.dispatchKeyEvent");
    expect(calls.map((c) => (c.params as { type?: string }).type)).toEqual([
      "rawKeyDown",
      "char",
      "keyUp",
    ]);
    expect(calls[0].params).not.toHaveProperty("text");
    expect(calls[1].params).toMatchObject({ text: "a" });
  });

  it("dispatches Enter keydown and text atomically before releasing the key", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const result = await handlePress(sm, { session_id: "aa11", key: "Enter" }, fake);
    expectPressOk(result);
    expect(
      fake.sent.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params),
    ).toEqual([
      {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        modifiers: 0,
        text: "\r",
      },
      { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0 },
    ]);
  });

  it("handles compound expressions and folds modifiers", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Ctrl+A" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    expect(res.modifiers).toEqual(["ctrl"]);
    expect(res.code).toBe("KeyA");
    const keyDown = fake.sent.find(
      (c) =>
        c.method === "Input.dispatchKeyEvent" &&
        (c.params as { type?: string }).type === "rawKeyDown",
    );
    expect(keyDown?.params).toMatchObject({ modifiers: 2, key: "A", code: "KeyA" });
    expect(keyDown?.params).not.toHaveProperty("text");
  });

  it("dispatches Ctrl++ like a plus key with an explicit ctrl modifier", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const events: unknown[][] = [];
    for (const key of ["Ctrl++", "+"]) {
      const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
      const res = await handlePress(
        sm,
        { session_id: "aa11", key, ...(key === "+" ? { modifiers: ["ctrl" as const] } : {}) },
        { cdp: fake.cdp, tabsApi: fake.tabsApi },
      );
      expectPressOk(res);
      expect(res).toMatchObject({ key: "+", modifiers: ["ctrl"] });
      const dispatched = fake.sent
        .filter((call) => call.method === "Input.dispatchKeyEvent")
        .map((call) => call.params);
      expect(dispatched).toMatchObject([
        { type: "rawKeyDown", key: "+", modifiers: 2 },
        { type: "keyUp", key: "+", modifiers: 2 },
      ]);
      events.push(dispatched);
    }
    expect(events[0]).toEqual(events[1]);
  });

  it.each([
    "Crtl++",
    "Ctrl+Bogus++",
  ])("rejects an unknown prefix in %s without dispatching keys", async (key) => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handlePress(
      sm,
      { session_id: "aa11", key },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params" });
    expect(fake.sent.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("keeps the existing base key in Ctrl+A++", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Ctrl+A++" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    expect(res).toMatchObject({ key: "A", code: "KeyA", modifiers: ["ctrl"] });
    const keyDown = fake.sent.find(
      (call) =>
        call.method === "Input.dispatchKeyEvent" &&
        (call.params as { type?: string }).type === "rawKeyDown",
    );
    expect(keyDown?.params).toMatchObject({ key: "A", code: "KeyA", modifiers: 2 });
  });

  it("dispatches Ctrl+/ with a Slash code and key code", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Ctrl+/" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    expect(res).toMatchObject({ key: "/", code: "Slash", modifiers: ["ctrl"] });
    const keyDown = fake.sent.find(
      (call) =>
        call.method === "Input.dispatchKeyEvent" &&
        (call.params as { type?: string }).type === "rawKeyDown",
    );
    expect(keyDown?.params).toMatchObject({
      key: "/",
      code: "Slash",
      windowsVirtualKeyCode: 191,
      modifiers: 2,
    });
    expect(keyDown?.params).not.toHaveProperty("text");
  });

  it("focuses an optional target before dispatch", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.focus": () => ({}),
      "Input.dispatchKeyEvent": () => ({}),
    });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Enter", ref: "@e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    const focus = fake.sent.find((c) => c.method === "DOM.focus");
    expect(focus?.params).toEqual({ backendNodeId: 555 });
    expect(res.key).toBe("Enter");
  });

  it.each([
    "focus",
    "key",
    "cancel",
  ])("preserves press outcome knowledge after %s failure", async (step) => {
    const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await manager.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.focus": () => {
        if (step === "focus") throw new Error("focus failed");
        return {};
      },
      "Input.dispatchKeyEvent": (params) => {
        if ((params as { type: string }).type === "keyDown") {
          if (step === "key") throw new Error("key acknowledgement lost");
          if (step === "cancel") abort.abort();
        }
        return {};
      },
    });
    const result = await handlePress(
      manager,
      { session_id: "aa11", key: "Enter", ref: "e1" },
      { ...fake, signal: abort.signal },
    );
    expect(result).toMatchObject({
      code: step === "cancel" ? "cancelled" : "cdp_failed",
      data: {
        effect_state: step === "focus" ? "none" : "unknown",
        ...(step === "focus" ? {} : { reason: "input_outcome_unknown" }),
      },
    });
    if (step === "focus") {
      expect(fake.sent.some((c) => c.method.startsWith("Input."))).toBe(false);
      expect(result).not.toHaveProperty("data.reason");
    }
    if (step === "cancel") expect(fake.sent.at(-1)?.params).toMatchObject({ type: "keyUp" });
  });

  it("stops before focus when abort fires after press scroll", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.scrollIntoViewIfNeeded": () => {
        abort.abort();
        return {};
      },
      "DOM.focus": () => ({}),
    });

    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Enter", ref: "@e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(fake.sent.some((c) => c.method === "DOM.focus")).toBe(false);
  });

  it("presses Enter when the key name is lowercase", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "ctrl+enter" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expectPressOk(res);
    expect(res.key).toBe("Enter");
    expect(res.code).toBe("Enter");
    expect(res.modifiers).toEqual(["ctrl"]);
  });

  it("returns invalid_params for an unknown key", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({});
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "TotallyMadeUpKey" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params" });
  });

  it("holds the key for hold_ms between keyDown and keyUp", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const start = Date.now();
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Enter", hold_ms: 50 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    const elapsed = Date.now() - start;
    expectPressOk(res);
    expect(elapsed).toBeGreaterThanOrEqual(40); // generous lower bound
  });

  it("stops holding at the command deadline instead of reporting success late", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const start = Date.now();
    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Enter", hold_ms: 5_000, timeout_ms: 150 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    const elapsed = Date.now() - start;
    // A hold that outlives `--timeout` must not answer 5s later with success.
    expect(res).toMatchObject({ code: "timeout" });
    expect(elapsed).toBeLessThan(2_000);
    expect(
      fake.sent
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => (c.params as { type?: string }).type),
    ).toEqual(["keyDown", "keyUp"]);
  }, 8_000);

  it("returns cancelled after hold_ms abort while still sending keyUp", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const abort = new AbortController();
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    const pressP = handlePress(
      sm,
      { session_id: "aa11", key: "Escape", hold_ms: 50 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    setTimeout(() => abort.abort(), 5);
    const res = await pressP;
    expect(res).toMatchObject({ code: "cancelled" });
    expect(
      fake.sent
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => (c.params as { type?: string }).type),
    ).toEqual(["rawKeyDown", "keyUp"]);
  });

  it("releases keyUp in finally when char dispatch throws and preserves the original error if keyUp fails", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      "Input.dispatchKeyEvent": (params) => {
        const type = (params as { type?: string }).type;
        if (type === "char") throw new Error("char lost context");
        if (type === "keyUp") throw new Error("cleanup disconnect");
        return {};
      },
    });

    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "a" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({
      code: "cdp_failed",
      message: expect.stringContaining("char lost context"),
    });
    expect(
      fake.sent
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => (c.params as { type?: string }).type),
    ).toEqual(["rawKeyDown", "char", "keyUp"]);
  });

  it("maps StaleFrameHandleError during target focus to ref_not_found", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4, frameId: "child", loaderId: "old-loader" });
    const fake = makeFakeCdp({
      "DOM.focus": () => {
        throw new StaleFrameHandleError({ tabId: 4, frameId: "child" });
      },
    });

    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "Enter", ref: "e1" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    expect(res).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found" },
    });
  });

  it("bounds a stalled rawKeyDown on abort and releases keyUp in finally", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const abort = new AbortController();
    const types: string[] = [];
    const fake = makeFakeCdp({
      "Input.dispatchKeyEvent": (params) => {
        const type = String((params as { type?: string }).type);
        types.push(type);
        if (type === "rawKeyDown") {
          queueMicrotask(() => abort.abort());
          return new Promise<never>(() => {});
        }
        return {};
      },
    });

    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "a", timeout_ms: 500 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );

    expect(res).toMatchObject({ code: "cancelled" });
    expect(types).toEqual(["rawKeyDown", "keyUp"]);
  });

  it("aborts a queued char event on local timeout so it cannot fire after keyUp cleanup", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const dispatched: string[] = [];
    let releaseChar!: () => void;
    const queuedChar = new Promise<void>((resolve) => {
      releaseChar = resolve;
    });
    const fake = makeFakeCdp({ "Input.dispatchKeyEvent": () => ({}) });
    fake.cdp.sendToFrame = vi.fn(
      async (
        _handle,
        method: string,
        params?: object,
        guard?: { signal?: AbortSignal; onDispatch?: () => void },
      ) => {
        if (method === "Input.dispatchKeyEvent" && (params as { type?: string })?.type === "char") {
          await queuedChar;
          if (guard?.signal?.aborted) throw new DOMException("aborted", "AbortError");
        }
        guard?.onDispatch?.();
        if (method === "Input.dispatchKeyEvent") {
          dispatched.push(String((params as { type?: string })?.type));
        }
        return fake.cdp.send(4, method, params) as never;
      },
    ) as CdpRunner["sendToFrame"];

    const res = await handlePress(
      sm,
      { session_id: "aa11", key: "a", timeout_ms: 20 },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    releaseChar();
    await new Promise((r) => setTimeout(r, 10));

    expect(res).toMatchObject({ code: "timeout" });
    expect(dispatched).toEqual(["rawKeyDown"]);
    expect(
      fake.sent
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => (c.params as { type?: string }).type),
    ).toEqual(["rawKeyDown", "keyUp"]);
  });
});

describe("handleSelect", () => {
  const selectHandlers = (mutation: {
    ok: boolean;
    reason?: string;
    missing?: string;
    multiple?: boolean;
    selected_values?: string[];
    selected_labels?: string[];
  }) => ({
    "DOM.describeNode": () => ({
      node: {
        backendNodeId: 555,
        nodeName: "SELECT",
        attributes: mutation.multiple ? ["multiple", ""] : [],
      },
    }),
    "DOM.scrollIntoViewIfNeeded": () => ({}),
    "DOM.focus": () => ({}),
    "DOM.resolveNode": () => ({ object: { objectId: "obj-sel" } }),
    "Runtime.callFunctionOn": () => ({ result: { value: mutation } }),
  });

  it.each([
    { name: "disabled during focus", markup: "<select></select>", disabled: true },
    { name: "enabled", markup: "<select></select>", disabled: false },
  ])("respects the disabled state of a $name select", async ({ markup, disabled }) => {
    const host = document.createElement("div");
    host.innerHTML = markup;
    const select = host.querySelector("select")!;
    select.innerHTML =
      '<option value="us">United States</option><option value="ca">Canada</option>';
    const events: string[] = [];
    select.addEventListener("input", () => events.push("input"));
    select.addEventListener("change", () => events.push("change"));
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true }),
      "DOM.focus": () => {
        select.disabled = disabled;
        return {};
      },
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });

    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["ca"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );

    if (disabled) {
      expect(res).toMatchObject({
        code: "invalid_params",
        message: "select requires an enabled <select>",
      });
      expect(select.value).toBe("us");
      expect(events).toEqual([]);
    } else {
      expect(res).toMatchObject({ selected_values: ["ca"] });
      expect(select.value).toBe("ca");
      expect(events).toEqual(["input", "change"]);
    }
  });

  it("rejects non-select elements as target_not_select", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 100, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.describeNode": () => ({
        node: { backendNodeId: 100, nodeName: "DIV", attributes: [] },
      }),
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["a"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      data: { reason: "target_not_select" },
    });
  });

  it("sets multiple values on a <select multiple>", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp(
      selectHandlers({
        ok: true,
        multiple: true,
        selected_values: ["us", "ca"],
        selected_labels: ["United States", "Canada"],
      }),
    );
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["us", "ca"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.multiple).toBe(true);
    expect(res.selected_values).toEqual(["us", "ca"]);
    expect(res.selected_labels).toEqual(["United States", "Canada"]);
    // Validation (commit=false) runs before scrolling and focusing; the write follows.
    expect(
      fake.sent
        .filter((c) => c.method === "Runtime.callFunctionOn")
        .map((c) => (c.params as { arguments: unknown }).arguments),
    ).toEqual([
      [{ value: ["us", "ca"] }, { value: false }],
      [{ value: ["us", "ca"] }, { value: true }],
    ]);
  });

  it("sets a single value on a single-select <select>", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp(
      selectHandlers({
        ok: true,
        multiple: false,
        selected_values: ["us"],
        selected_labels: ["United States"],
      }),
    );
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["us"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.multiple).toBe(false);
    expect(res.selected_values).toEqual(["us"]);
  });

  it("returns option_not_found when a value is missing", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp(
      selectHandlers({
        ok: false,
        reason: "option_not_found",
        missing: "zz",
      }),
    );
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["zz"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      // Matching runs before any option changes, so the select was not written.
      data: { reason: "option_not_found", effect_state: "none", phase: "precondition" },
    });
  });

  it("rejects a missing option before scrolling or focusing the select", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp(
      selectHandlers({ ok: false, reason: "option_not_found", missing: "zz" }),
    );
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["zz"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      data: { reason: "option_not_found", effect_state: "none", phase: "precondition" },
    });
    // Focusing can blur another field and run its handlers, so a pre-write
    // rejection must come before any scroll or focus.
    expect(fake.sent.map((c) => c.method)).not.toContain("DOM.focus");
    expect(fake.sent.map((c) => c.method)).not.toContain("DOM.scrollIntoViewIfNeeded");
  });

  it("keeps an unknown effect when the select becomes disabled after focus", async () => {
    const select = document.createElement("select");
    select.innerHTML = '<option value="us">US</option><option value="ca">Canada</option>';
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true }),
      "DOM.focus": () => {
        select.disabled = true;
        return {};
      },
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["ca"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params", data: { reason: "target_disabled" } });
    expect((res as { data?: { effect_state?: string } }).data?.effect_state).toBeUndefined();
    expect(select.value).toBe("us");
  });

  it("reports a disabled select as a pre-write failure", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp(selectHandlers({ ok: false, reason: "target_disabled" }));
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["us"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      data: { effect_state: "none", phase: "precondition" },
    });
  });

  it.each([
    {
      name: "an explicit option label with no text",
      options: '<option value="us" label="United States"></option>',
      values: ["us"],
      selectedValues: ["us"],
      labels: ["United States"],
    },
    {
      name: "option text when the label is absent",
      options: '<option value="ca">Canada</option>',
      values: ["ca"],
      selectedValues: ["ca"],
      labels: ["Canada"],
    },
    {
      name: "option text when the label is empty",
      options: '<option value="ca" label="">Canada</option>',
      values: ["ca"],
      selectedValues: ["ca"],
      labels: ["Canada"],
    },
    {
      name: "mixed labels in selected-value order",
      options:
        '<option value="us" label="United States">US</option><option value="ca">Canada</option>',
      values: ["ca", "us"],
      selectedValues: ["us", "ca"],
      labels: ["United States", "Canada"],
    },
  ])("returns $name", async ({ options, values, selectedValues, labels }) => {
    const select = document.createElement("select");
    select.multiple = values.length > 1;
    select.innerHTML = options;
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true, multiple: select.multiple }),
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      selected_values: selectedValues,
      selected_labels: labels,
    });
  });

  it("delivers input to listeners outside a select's shadow root", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML =
      '<select><option value="us">US</option><option value="ca">Canada</option></select>';
    const select = root.querySelector("select")!;
    const listener = vi.fn();
    host.addEventListener("input", listener);
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true }),
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });
    try {
      expect(
        await handleSelect(
          sm,
          { session_id: "aa11", ref: "e1", values: ["ca"] },
          { cdp: fake.cdp, tabsApi: fake.tabsApi },
        ),
      ).toMatchObject({ selected_values: ["ca"] });
      expect(listener).toHaveBeenCalledOnce();
      expect(select.value).toBe("ca");
    } finally {
      host.remove();
    }
  });

  it("rejects multiple values on a single-select <select>", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.describeNode": () => ({
        node: { backendNodeId: 555, nodeName: "SELECT", attributes: [] },
      }),
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["a", "b"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      data: { reason: "single_select_value_count" },
    });
    expect(fake.sent.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
  });

  it("stops before mutation when abort fires after focus", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const abort = new AbortController();
    const fake = makeFakeCdp({
      "DOM.describeNode": () => ({
        node: { backendNodeId: 555, nodeName: "SELECT", attributes: [] },
      }),
      "DOM.scrollIntoViewIfNeeded": () => ({}),
      "DOM.focus": () => {
        abort.abort();
        return {};
      },
      "DOM.resolveNode": () => ({ object: { objectId: "obj-sel" } }),
      "Runtime.callFunctionOn": () => ({ result: { value: { ok: true } } }),
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["a"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi, signal: abort.signal },
    );
    expect(res).toMatchObject({ code: "cancelled" });
    // Only the read-only validation ran; the option write did not.
    expect(
      fake.sent
        .filter((c) => c.method === "Runtime.callFunctionOn")
        .map((c) => (c.params as { arguments: Array<{ value: unknown }> }).arguments[1]),
    ).toEqual([{ value: false }]);
  });

  it("selects by unique visible label (exact and case-insensitive), rejects ambiguous labels, and lists available options", async () => {
    const select = document.createElement("select");
    select.innerHTML = [
      '<option value="east">华东大区</option>',
      '<option value="south">South Region</option>',
      '<option value="dup_a">同名项</option>',
      '<option value="dup_b">同名项</option>',
    ].join("");
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true, multiple: false }),
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });

    const byExactCjkLabel = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["华东大区"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(byExactCjkLabel).toMatchObject({
      selected_values: ["east"],
      selected_labels: ["华东大区"],
    });

    const byCaseInsensitiveLabel = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["south region"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(byCaseInsensitiveLabel).toMatchObject({
      selected_values: ["south"],
      selected_labels: ["South Region"],
    });

    const ambiguous = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["同名项"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(ambiguous).toMatchObject({
      code: "invalid_params",
      data: {
        reason: "option_ambiguous",
        effect_state: "none",
        ambiguous: "同名项",
        count: 2,
      },
    });

    const missing = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["不存在的大区"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(missing).toMatchObject({
      code: "invalid_params",
      data: {
        reason: "option_not_found",
        effect_state: "none",
        missing: "不存在的大区",
        available: ['east="华东大区"', 'south="South Region"', 'dup_a="同名项"', 'dup_b="同名项"'],
      },
    });
  });

  it("returns actionable click-to-expand guidance when target_not_select hits a custom dropdown", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e7", 100, { tabId: 4 });
    const fake = makeFakeCdp({
      "DOM.describeNode": () => ({
        node: { backendNodeId: 100, nodeName: "DIV", attributes: ["role", "combobox"] },
      }),
    });
    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e7", values: ["月结45天"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "invalid_params",
      message: expect.stringContaining("Click @e7"),
      data: {
        reason: "target_not_select",
        recovery: expect.stringContaining("Click @e7"),
      },
    });
  });

  it("refuses disabled options and options inside a disabled optgroup without mutating selection", async () => {
    const select = document.createElement("select");
    select.innerHTML = [
      '<option value="active" selected>Active</option>',
      '<option value="sold_out" disabled>Sold Out</option>',
      '<optgroup label="Archived" disabled><option value="legacy">Legacy</option></optgroup>',
      '<option value="dup" disabled>Dup</option>',
      '<option value="dup">Dup Enabled</option>',
    ].join("");
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4 });
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true, multiple: false }),
      "Runtime.callFunctionOn": (params) => {
        const script = params as {
          functionDeclaration: string;
          arguments: Array<{ value: unknown }>;
        };
        const fn = new Function(`return (${script.functionDeclaration})`)();
        return {
          result: {
            value: fn.apply(
              select,
              script.arguments.map((arg) => arg.value),
            ),
          },
        };
      },
    });

    const disabledOpt = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["sold_out"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(disabledOpt).toMatchObject({
      code: "invalid_params",
      data: { reason: "target_disabled", effect_state: "none", disabled: "sold_out" },
    });
    expect(select.value).toBe("active");

    const disabledGroup = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["Legacy"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(disabledGroup).toMatchObject({
      code: "invalid_params",
      data: { reason: "target_disabled", effect_state: "none", disabled: "Legacy" },
    });
    expect(select.value).toBe("active");

    // When a disabled and an enabled option share a value, select the enabled one.
    const dupEnabled = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["dup"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(dupEnabled).toMatchObject({
      selected_values: ["dup"],
      selected_labels: ["Dup Enabled"],
    });
  });

  it("maps StaleFrameHandleError during option commit to ref_not_found", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const ctx = await sm.start("aa11");
    ctx.refStore.set("e1", 555, { tabId: 4, frameId: "child", loaderId: "old-loader" });
    let callCount = 0;
    const fake = makeFakeCdp({
      ...selectHandlers({ ok: true, multiple: false }),
      "Runtime.callFunctionOn": () => {
        callCount++;
        if (callCount === 1) return { result: { value: { ok: true } } };
        throw new StaleFrameHandleError({ tabId: 4, frameId: "child" });
      },
    });

    const res = await handleSelect(
      sm,
      { session_id: "aa11", ref: "e1", values: ["a"] },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({
      code: "not_found",
      data: { reason: "ref_not_found" },
    });
  });
});

it.each([
  "click",
  "press",
])("arms popup observation at native %s dispatch, after preparation", async (kind) => {
  const manager = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
  const task = await manager.start("popup");
  task.refStore.set("e1", 1234, { tabId: 4 });
  const order: string[] = [];
  const fake = makeFakeCdp({
    "DOM.scrollIntoViewIfNeeded": () => {
      order.push("prepare");
      return {};
    },
    "DOM.getContentQuads": () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
    "Input.dispatchMouseEvent": (p) => {
      order.push((p as { type: string }).type);
      return {};
    },
    "Input.dispatchKeyEvent": (p) => {
      order.push((p as { type: string }).type);
      return {};
    },
  });
  const onInputSent = vi.fn((id: number) => {
    expect(id).toBe(4);
    order.push("arm");
  });
  const deps = { cdp: fake.cdp, tabsApi: fake.tabsApi, onInputSent };
  const result =
    kind === "click"
      ? await handleClick(manager, { session_id: "popup", ref: "e1" }, deps)
      : await handlePress(manager, { session_id: "popup", key: "Enter" }, deps);
  expect(result).toHaveProperty("tab_id", 4);
  expect(onInputSent).toHaveBeenCalledTimes(2);
  if (kind === "click")
    expect(order).toEqual(["prepare", "mouseMoved", "arm", "mousePressed", "arm", "mouseReleased"]);
  else {
    expect(order.indexOf("arm")).toBeLessThan(order.indexOf("keyDown"));
    expect(order.at(-2)).toBe("arm");
    expect(order.at(-1)).toBe("keyUp");
  }
});

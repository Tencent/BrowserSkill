import { describe, expect, it, vi } from "vitest";
import { sanitizeModifiedResponseHeaders } from "../domains/network-domain";
import { createProductionPageCodeRegistry, matchParameterizedPageCode } from "../function-registry";
import { pageCodeKey } from "../protocol";

describe("Firefox precompiled function registry (S-02)", () => {
  it("contains precompiled static functions with zero eval", () => {
    const registry = createProductionPageCodeRegistry();
    expect(registry.size).toBeGreaterThanOrEqual(40);
    expect(registry.has(pageCodeKey("expression", "document.documentElement"))).toBe(true);
    expect(registry.has(pageCodeKey("expression", "document.readyState"))).toBe(true);
    expect(registry.has(pageCodeKey("expression", "document.visibilityState"))).toBe(true);
  });

  it("matches parameterized click-overlay hit-test without eval", () => {
    const expr = `(() => {
          const host = document.querySelector("[data-bsk-overlay]");
          if (!host) return "absent";
          return document.elementFromPoint(120,240)?.closest("[data-bsk-overlay]") ? "covered" : "clear";
        })()`;
    const fn = matchParameterizedPageCode(expr, "expression");
    expect(typeof fn).toBe("function");
    expect(fn!()).toBe("absent");
  });

  it("matches parameterized selector resolution without eval", () => {
    const strictExpr = `(() => { const list = document.querySelectorAll("#missing-btn"); return list.length === 1 ? list[0] : list.length; })()`;
    const fn = matchParameterizedPageCode(strictExpr, "expression");
    expect(typeof fn).toBe("function");
    expect(fn!()).toBe(0);

    const firstExpr = `document.querySelector("#missing-btn")`;
    const fn2 = matchParameterizedPageCode(firstExpr, "expression");
    expect(typeof fn2).toBe("function");
    expect(fn2!()).toBeNull();
  });

  it("matches structured human-loop completion checks without eval", () => {
    document.body.innerHTML = `<div id="done">Payment Complete</div>`;
    const expr = `(() => {
      const selectorExists = "#done";
      const selectorMissing = "#spinner";
      const textExists = "Payment Complete";
      const textMissing = "Loading";
      if (selectorExists && !document.querySelector(selectorExists)) return false;
      if (selectorMissing && document.querySelector(selectorMissing)) return false;
      const text = document.body ? document.body.innerText || "" : "";
      if (textExists && !text.includes(textExists)) return false;
      if (textMissing && text.includes(textMissing)) return false;
      return true;
    })()`;
    const fn = matchParameterizedPageCode(expr, "expression");
    expect(typeof fn).toBe("function");
    expect(fn!()).toBe(true);
  });

  it("rejects arbitrary user expressions (never evals)", () => {
    const fn = matchParameterizedPageCode("window.location = 'https://evil.example'", "expression");
    expect(fn).toBeUndefined();
  });
});

describe("AMO Policy 4.4 security header preservation (S-08)", () => {
  it("preserves original CSP and security headers while applying non-security header edits", () => {
    const original = [
      { name: "Content-Security-Policy", value: "default-src 'self'" },
      { name: "X-Frame-Options", value: "DENY" },
      { name: "Content-Type", value: "application/json" },
    ];
    const proposed = [
      { name: "Content-Security-Policy", value: "default-src *" },
      { name: "Content-Type", value: "text/plain" },
      { name: "X-Custom", value: "1" },
    ];
    const result = sanitizeModifiedResponseHeaders(original, proposed);
    expect(result).toEqual([
      { name: "Content-Type", value: "text/plain" },
      { name: "X-Custom", value: "1" },
      { name: "Content-Security-Policy", value: "default-src 'self'" },
      { name: "X-Frame-Options", value: "DENY" },
    ]);
  });
});

describe("FirefoxCdpDriver request context & error handling", () => {
  it("routes synthetic input by default and throws enhanced_mode_required for trusted input without BiDi", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const driver = new FirefoxCdpDriver();
    expect(driver.isEnhanced()).toBe(false);

    await expect(
      driver.withRequestContext({ sessionId: "s1", trusted: true }, (scoped) =>
        scoped.send(1, "Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20 }),
      ),
    ).rejects.toMatchObject({
      code: "enhanced_mode_required",
      data: { capability: "trusted_input" },
    });

    await expect(driver.setTouchEmulationEnabled(1, true)).rejects.toMatchObject({
      code: "unsupported",
      reason: "touch_unsupported",
    });

    vi.restoreAllMocks();
  });

  it("normalizes direct page functions to cross-bundle logical keys that resolve in the content registry", async () => {
    const { DIRECT_PAGE_FUNCTIONS, normalizeDirectFunctionSource } = await import(
      "../direct-registry"
    );
    const { pageCodeKey } = await import("../protocol");
    const registry = createProductionPageCodeRegistry();

    for (const [logicalKey, fn] of DIRECT_PAGE_FUNCTIONS) {
      const normalized = normalizeDirectFunctionSource(fn.toString());
      expect(normalized).toBe(logicalKey);
      expect(registry.get(pageCodeKey("function", normalized))).toBe(fn);
      expect(registry.get(pageCodeKey("function", fn.toString()))).toBe(fn);
    }

    expect(normalizeDirectFunctionSource("function other() {}")).toBe("function other() {}");
  });

  it("treats null replies from content-script transport as absent in DOM.getNodeForLocation and ownerOf", async () => {
    const { createFirefoxCdpShim } = await import("../shim");
    const calls: Array<{ frameId: string; op: string; args: unknown[] }> = [];
    const transport = {
      async frames() {
        return [
          { frameId: "0", url: "https://example.test/" },
          { frameId: "12", parentFrameId: "0", childIndex: 0, url: "https://example.test/child" },
          { frameId: "13", parentFrameId: "0", childIndex: 1, url: "https://example.test/missing" },
        ];
      },
      async call(frameId: string, op: string, args: unknown[]) {
        calls.push({ frameId, op, args });
        // Simulate content-script.ts converting `undefined` into `null`.
        if (op === "nodeForLocation") return null;
        if (op === "frameOwner") return args[0] === 0 ? 7 : null;
        return null;
      },
    };
    const { runner } = createFirefoxCdpShim(transport as never, 42);

    const hit = await runner.send(42, "DOM.getNodeForLocation", { x: 100, y: 900 });
    expect(hit).toEqual({});

    const graph = await runner.getFrameGraph();
    expect(graph.rootFrameId).toBe("0");
    expect(graph.frames.find((f) => f.frameId === "12")?.ownerBackendNodeId).toBe((1 << 20) + 7);
    expect(graph.frames.find((f) => f.frameId === "13")?.ownerBackendNodeId).toBeUndefined();
  });

  it("populates ownerBackendNodeId in FirefoxCdpDriver.getFrameDocuments and isolates ownerless subtrees", async () => {
    const prevChrome = globalThis.chrome;
    const sendMessage = vi.fn(async (_tabId: number, msg: { op: string; args: unknown[] }) => {
      if (msg.op === "childFrameIds") return { value: ["10", "20"] };
      if (msg.op === "frameOwner") return { value: msg.args[0] === 0 ? 5 : null };
      return { value: null };
    });
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          getAllFrames: vi.fn(async () => [
            { frameId: 0, parentFrameId: -1, url: "https://example.test/" },
            { frameId: 10, parentFrameId: 0, url: "https://example.test/ok" },
            { frameId: 20, parentFrameId: 0, url: "https://example.test/detached" },
            { frameId: 21, parentFrameId: 20, url: "https://example.test/nested-under-detached" },
          ]),
        },
        tabs: { sendMessage },
      },
    });
    try {
      const { FirefoxCdpDriver } = await import("../index");
      const driver = new FirefoxCdpDriver();
      const graph = await driver.getFrameDocuments(7);
      expect(graph.rootFrameId).toBe("0");
      expect(graph.frames.map((f) => f.frameId)).toEqual(["0", "10"]);
      expect(graph.frames.find((f) => f.frameId === "10")?.ownerBackendNodeId).toBe((1 << 20) + 5);
      expect(graph.unavailableFrames?.map((f) => f.frameId)).toEqual(["20", "21"]);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("converts document coordinates to viewport coordinates in page-runtime nodeForLocation", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    delete (globalThis as { __bskShim?: unknown }).__bskShim;
    document.body.innerHTML = `<button id="target">Drag me</button>`;
    const target = document.getElementById("target")!;
    const prevScrollX = window.scrollX;
    const prevScrollY = window.scrollY;
    const prevElementFromPoint = document.elementFromPoint;
    Object.defineProperty(window, "scrollX", { configurable: true, value: 30 });
    Object.defineProperty(window, "scrollY", { configurable: true, value: 400 });
    const probed: Array<[number, number]> = [];
    document.elementFromPoint = ((vx: number, vy: number) => {
      probed.push([vx, vy]);
      return vx === 120 && vy === 200 ? target : null;
    }) as typeof document.elementFromPoint;

    try {
      const runtime = installPageRuntime();
      // Pass document CSS coordinates (viewport + scroll): (150, 600) -> viewport (120, 200).
      const localId = runtime.nodeForLocation(150, 600);
      expect(probed).toEqual([[120, 200]]);
      expect(typeof localId).toBe("number");
      expect(runtime.resolve(localId!)).toBeDefined();
    } finally {
      Object.defineProperty(window, "scrollX", { configurable: true, value: prevScrollX });
      Object.defineProperty(window, "scrollY", { configurable: true, value: prevScrollY });
      document.elementFromPoint = prevElementFromPoint;
      delete (globalThis as { __bskShim?: unknown }).__bskShim;
    }
  });

  it("isolates concurrent withRequestContext calls across sessions", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const trustedCalls: Array<{ sessionId: string; tabId: number }> = [];
    const fakeBidi = {
      isEnhanced: () => true,
      onEvent: () => ({ dispose: () => {} }),
      send: vi.fn(async () => ({})),
      dispatchTrustedMouse: vi.fn(async (sessionId: string, tabId: number) => {
        trustedCalls.push({ sessionId, tabId });
      }),
      dispatchTrustedKey: vi.fn(async () => {}),
      dispatchTrustedInsertText: vi.fn(async () => {}),
    };
    const driver = new FirefoxCdpDriver({
      bidi: fakeBidi as unknown as import("../bidi-backend").FirefoxBidiBackend,
    });

    let releaseTrusted!: () => void;
    const trustedReady = new Promise<void>((r) => {
      releaseTrusted = r;
    });

    const trustedTask = driver.withRequestContext(
      { sessionId: "sess-trusted", trusted: true },
      async (scoped) => {
        await trustedReady;
        await scoped.send(11, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6 });
        return "trusted-ok";
      },
    );

    const syntheticTask = driver.withRequestContext(
      { sessionId: "sess-synth", trusted: false },
      async (scoped) => {
        // Release trustedTask while syntheticTask is active on the same driver singleton.
        releaseTrusted();
        await Promise.resolve();
        // Calling a non-input method keeps syntheticTask overlapping without touching DOM shim.
        await scoped.send(22, "Page.setLifecycleEventsEnabled", { enabled: true });
        return "synth-ok";
      },
    );

    const [tRes, sRes] = await Promise.all([trustedTask, syntheticTask]);
    expect(tRes).toEqual({ result: "trusted-ok", inputFidelity: "trusted" });
    expect(sRes).toEqual({ result: "synth-ok", inputFidelity: undefined });
    expect(trustedCalls).toEqual([{ sessionId: "sess-trusted", tabId: 11 }]);
  });

  it("drives extension-side Page.startScreencast via captureTab polling without calling frameless BiDi startScreencast", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const prevBrowser = (globalThis as { browser?: unknown }).browser;
    const captureTab = vi.fn(async () => "data:image/jpeg;base64,ZmFrZQ==");
    Object.defineProperty(globalThis, "browser", {
      configurable: true,
      value: {
        tabs: { captureTab },
      },
    });
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        tabs: { get: async () => ({ width: 800, height: 600 }) },
      },
    });

    try {
      const fakeBidi = {
        enhanced: true,
        isEnhanced() {
          return this.enhanced;
        },
        onEvent: () => ({ dispose: () => {} }),
        send: vi.fn(async () => ({})),
      };
      const driver = new FirefoxCdpDriver({
        bidi: fakeBidi as unknown as import("../bidi-backend").FirefoxBidiBackend,
      });

      const frames: unknown[] = [];
      const sub = driver.onEvent(7, (_src, method, params) => {
        if (method === "Page.screencastFrame") frames.push(params);
      });
      await driver.send(7, "Page.startScreencast", { format: "jpeg", quality: 75 });
      await new Promise((r) => setTimeout(r, 250));
      await driver.send(7, "Page.stopScreencast");
      sub.dispose();

      expect(fakeBidi.send).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "browsingContext.startScreencast",
        expect.anything(),
      );
      expect(captureTab).toHaveBeenCalled();
      expect(frames.length).toBeGreaterThanOrEqual(1);
    } finally {
      Object.defineProperty(globalThis, "browser", { configurable: true, value: prevBrowser });
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("deduplicates concurrent recovery consent prompts and auto-approves degraded_recovery on timeout", async () => {
    vi.useFakeTimers();
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    const createWindow = vi.fn(async () => ({ id: 901 }));
    const removeWindow = vi.fn(async () => {});
    const messageListeners = new Set<(msg: unknown) => void>();
    const removedListeners = new Set<(id: number) => void>();

    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        storage: { session: { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) } },
        runtime: {
          getURL: (p: string) => `moz-extension://test/${p}`,
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => messageListeners.add(fn),
            removeListener: (fn: (msg: unknown) => void) => messageListeners.delete(fn),
          },
        },
        windows: {
          getAll: vi.fn(async () => []),
          create: createWindow,
          remove: removeWindow,
          onRemoved: {
            addListener: (fn: (id: number) => void) => removedListeners.add(fn),
            removeListener: (fn: (id: number) => void) => removedListeners.delete(fn),
          },
        },
      },
    });

    try {
      const { attachFirefoxEnhanceBridge } = await import("@/lib/firefox-enhance-bridge");
      const sent: unknown[] = [];
      let handler: ((frame: unknown) => void) | undefined;
      const transport = {
        onMessage: (fn: (frame: unknown) => void) => {
          handler = fn;
          return { dispose: () => {} };
        },
        send: (frame: unknown) => {
          sent.push(frame);
        },
      };
      const sessions = {} as import("@/session-manager/manager").SessionManager;
      attachFirefoxEnhanceBridge(
        transport as unknown as import("@/transport/transport").Transport,
        sessions,
      );

      // Dispatch two concurrent degraded_recovery prompts: only ONE window may be created.
      handler?.({
        id: "req-1",
        method: "enhance.consent",
        params: {
          enhance_id: "rec-1",
          action: "degraded_recovery",
          timeout_ms: 5_000,
        },
      });
      handler?.({
        id: "req-2",
        method: "enhance.consent",
        params: {
          enhance_id: "rec-2",
          action: "degraded_recovery",
          timeout_ms: 5_000,
        },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(createWindow).toHaveBeenCalledTimes(1);

      // Advance past timeout -> degraded_recovery auto-approves to restore normal mode.
      await vi.advanceTimersByTimeAsync(5_100);
      expect(sent).toEqual(
        expect.arrayContaining([
          {
            id: "req-1",
            result: { approved: true, reason: "degraded_default_timeout" },
          },
          {
            id: "req-2",
            result: { approved: true, reason: "degraded_default_timeout" },
          },
        ]),
      );

      // Meanwhile a regular `enhance` prompt still defaults to declined on timeout,
      // and distinct enhance_ids do NOT share another request's consent decision.
      sent.length = 0;
      createWindow.mockClear();
      handler?.({
        id: "req-3",
        method: "enhance.consent",
        params: {
          enhance_id: "enh-3",
          action: "enhance",
          timeout_ms: 5_000,
        },
      });
      handler?.({
        id: "req-4",
        method: "enhance.consent",
        params: {
          enhance_id: "enh-4",
          action: "enhance",
          timeout_ms: 5_000,
        },
      });
      await vi.advanceTimersByTimeAsync(10);
      // Only the first enhance_id opens initially; second waits in serial chain.
      expect(createWindow).toHaveBeenCalledTimes(1);
      // Approve req-3 explicitly; req-4 must open its own window rather than reusing req-3's approval.
      for (const listener of messageListeners) {
        listener({
          kind: "bsk-enhance-consent-decision",
          requestId: "enh-3",
          approved: true,
        });
      }
      await vi.advanceTimersByTimeAsync(10);
      expect(createWindow).toHaveBeenCalledTimes(2);
      // Let req-4 time out -> declined independently of req-3's approval.
      await vi.advanceTimersByTimeAsync(5_100);
      expect(sent).toEqual([
        { id: "req-3", result: { approved: true } },
        { id: "req-4", result: { approved: false, reason: "confirmation_timeout" } },
      ]);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("handles enhance.probe_window open/close safely with prefix guard and TTL cleanup", async () => {
    vi.useFakeTimers();
    const { attachFirefoxEnhanceBridge } = await import("@/lib/firefox-enhance-bridge");
    const { SessionManager } = await import("@/session-manager/manager");
    const prevChrome = globalThis.chrome;
    let nextTabId = 700;
    const createTab = vi.fn(async (props: Record<string, unknown>) => ({
      id: ++nextTabId,
      windowId: props.windowId,
      url: props.url,
      active: false,
    }));
    const removeTab = vi.fn(async () => {});
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        tabs: { create: createTab, remove: removeTab },
        windows: { getAll: vi.fn(async () => []) },
      },
    });
    try {
      const sent: Array<Record<string, unknown>> = [];
      let handler: ((frame: Record<string, unknown>) => void) | undefined;
      const transport = {
        onMessage: (fn: (frame: Record<string, unknown>) => void) => {
          handler = fn;
          return { dispose: () => {} };
        },
        send: (frame: Record<string, unknown>) => sent.push(frame),
      };
      const sessions = new SessionManager();
      sessions.restoreSession({
        sessionId: "sess-p",
        agentWindowId: 463,
        agentCreatedTabIds: [47],
        borrowedTabs: [],
      });
      const bridge = attachFirefoxEnhanceBridge(
        transport as unknown as import("@/transport/transport").Transport,
        sessions,
      );

      // 1. Rejects non-probe URLs.
      handler?.({
        id: "p-bad",
        method: "enhance.probe_window",
        params: { session_id: "sess-p", action: "open", url: "https://evil.example/" },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(sent[0]).toMatchObject({ id: "p-bad", error: { code: "protocol_error" } });
      expect(createTab).not.toHaveBeenCalled();

      // 2. Opens an inactive probe tab inside the session's Agent Window and closes it cleanly.
      sent.length = 0;
      handler?.({
        id: "p-open",
        method: "enhance.probe_window",
        params: {
          session_id: "sess-p",
          action: "open",
          url: "about:blank#bsk-probe-111",
        },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(createTab).toHaveBeenCalledWith({
        windowId: 463,
        url: "about:blank#bsk-probe-111",
        active: false,
      });
      expect(sent[0]).toEqual({ id: "p-open", result: { tab_id: 701 } });
      expect(sessions.get("sess-p")?.agentCreatedTabs.has(701)).toBe(true);

      // Refuses to close a non-probe tab (such as the real agent tab 47).
      sent.length = 0;
      handler?.({
        id: "p-close-wrong",
        method: "enhance.probe_window",
        params: { session_id: "sess-p", action: "close", tab_id: 47 },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(removeTab).not.toHaveBeenCalled();

      // Closes the probe tab and drops it from agentCreatedTabs.
      sent.length = 0;
      handler?.({
        id: "p-close",
        method: "enhance.probe_window",
        params: { session_id: "sess-p", action: "close", tab_id: 701 },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(removeTab).toHaveBeenCalledWith(701);
      expect(sessions.get("sess-p")?.agentCreatedTabs.has(701)).toBe(false);

      // 3. Auto-cleans an unclosed probe tab after TTL expires.
      removeTab.mockClear();
      handler?.({
        id: "p-ttl",
        method: "enhance.probe_window",
        params: {
          session_id: "sess-p",
          action: "open",
          url: "about:blank#bsk-probe-222",
        },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions.get("sess-p")?.agentCreatedTabs.has(702)).toBe(true);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(removeTab).toHaveBeenCalledWith(702);
      expect(sessions.get("sess-p")?.agentCreatedTabs.has(702)).toBe(false);

      bridge.dispose();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("uses .webm extension in videoFilename when recording format is webm", async () => {
    const { videoFilename } = await import("@/video/types");
    const base = {
      recording_id: "vid_0123456789abcdef0123456789abcdef",
      session_id: "s1",
      tab_id: 1,
      title: "Firefox Demo",
      state: "ready" as const,
      quality: "standard" as const,
      created_at: Date.UTC(2026, 10, 22, 12, 0, 0),
      expires_at: Date.UTC(2026, 10, 23, 12, 0, 0),
      max_duration_ms: 60_000,
      duration_ms: 3_000,
      byte_size: 1024,
      width: 0,
      height: 0,
      frames: 0,
      dropped_frames: 0,
      exported: false,
    };
    expect(videoFilename({ ...base, format: "webm" })).toMatch(/\.webm$/);
    expect(videoFilename(base)).toMatch(/\.mp4$/);
  });

  it("replays recorded lifecycle events on Page.setLifecycleEventsEnabled with matching loaderId", async () => {
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onDom: Array<(d: Record<string, unknown>) => void> = [];
    const onCompleted: Array<(d: Record<string, unknown>) => void> = [];
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onDom.push(fn),
          },
          onCompleted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn),
          },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
          onErrorOccurred: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => ({ id: 7, url: "https://example.test/spa", status: "complete" })),
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(7);
      onCommitted[0]!({
        tabId: 7,
        frameId: 0,
        url: "https://example.test/spa",
        transitionType: "typed",
      });
      onDom[0]!({ tabId: 7, frameId: 0, url: "https://example.test/spa" });
      onCompleted[0]!({ tabId: 7, frameId: 0, url: "https://example.test/spa" });
      const loaderId = nav.currentLoaderId(7);
      events.length = 0;

      await nav.setLifecycleEventsEnabled(7, true);
      await Promise.resolve();

      const names = events
        .filter((e) => e.method === "Page.lifecycleEvent")
        .map((e) => [e.params.name, e.params.loaderId]);
      expect(names).toEqual([
        ["commit", loaderId],
        ["DOMContentLoaded", loaderId],
        ["load", loaderId],
        ["networkIdle", loaderId],
      ]);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("awaits pending webRequest.filterResponseData completion in FirefoxNetworkDomain.getResponseBody", async () => {
    const { FirefoxNetworkDomain } = await import("../domains/network-domain");
    const prevBrowserDesc = Object.getOwnPropertyDescriptor(globalThis, "browser");
    const prevChrome = globalThis.chrome;
    let streamHandlers: {
      ondata?: (e: { data: ArrayBuffer }) => void;
      onstop?: () => void;
      onerror?: () => void;
      write: (d: ArrayBuffer) => void;
      close: () => void;
      disconnect: () => void;
    } | null = null;
    const beforeRequestListeners: Array<{
      fn: (details: Record<string, unknown>) => void;
      extra?: string[];
    }> = [];
    const mockWebRequest = {
      onBeforeRequest: {
        addListener: vi.fn(
          (fn: (d: Record<string, unknown>) => void, _filter?: unknown, extra?: string[]) => {
            beforeRequestListeners.push({ fn, extra });
          },
        ),
        removeListener: vi.fn((fn: (d: Record<string, unknown>) => void) => {
          const idx = beforeRequestListeners.findIndex((entry) => entry.fn === fn);
          if (idx >= 0) beforeRequestListeners.splice(idx, 1);
        }),
      },
      onBeforeSendHeaders: { addListener: vi.fn() },
      onSendHeaders: { addListener: vi.fn() },
      onHeadersReceived: { addListener: vi.fn() },
      onResponseStarted: { addListener: vi.fn() },
      onCompleted: { addListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn() },
      filterResponseData: vi.fn(() => {
        streamHandlers = {
          write: vi.fn(),
          close: vi.fn(),
          disconnect: vi.fn(),
        };
        return streamHandlers;
      }),
    };

    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: { webRequest: mockWebRequest },
    });
    Object.defineProperty(globalThis, "browser", {
      configurable: true,
      value: { webRequest: mockWebRequest },
    });

    try {
      const domain = new FirefoxNetworkDomain(() => {});
      await domain.ensureCapture(11, { captureBodies: true });
      for (const listener of [...beforeRequestListeners]) {
        listener.fn({
          tabId: 11,
          requestId: "req-async-1",
          url: "https://example.test/api",
          method: "GET",
          type: "xmlhttprequest",
        });
      }

      const bodyPromise = domain.getResponseBody("req-async-1");
      // Simulate filterResponseData finishing AFTER onCompleted/loadingFinished.
      await new Promise((r) => setTimeout(r, 15));
      const encoded = new TextEncoder().encode('{"ok":true}');
      streamHandlers!.ondata?.({ data: encoded.buffer });
      streamHandlers!.onstop?.();

      await expect(bodyPromise).resolves.toEqual({
        body: '{"ok":true}',
        base64Encoded: false,
      });
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
      if (prevBrowserDesc) {
        Object.defineProperty(globalThis, "browser", prevBrowserDesc);
      } else {
        delete (globalThis as unknown as { browser?: unknown }).browser;
      }
    }
  });

  it("preserves multi-byte UTF-8 characters split across requestBody.raw chunks in FirefoxNetworkDomain", async () => {
    const { FirefoxNetworkDomain } = await import("../domains/network-domain");
    const prevChrome = globalThis.chrome;
    const beforeRequestListeners: Array<(details: Record<string, unknown>) => void> = [];
    const mockWebRequest = {
      onBeforeRequest: {
        addListener: vi.fn((fn: (d: Record<string, unknown>) => void) => {
          beforeRequestListeners.push(fn);
        }),
        removeListener: vi.fn((fn: (d: Record<string, unknown>) => void) => {
          const idx = beforeRequestListeners.indexOf(fn);
          if (idx >= 0) beforeRequestListeners.splice(idx, 1);
        }),
      },
      onSendHeaders: { addListener: vi.fn(), removeListener: vi.fn() },
      onHeadersReceived: { addListener: vi.fn(), removeListener: vi.fn() },
      onCompleted: { addListener: vi.fn(), removeListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn(), removeListener: vi.fn() },
    };

    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: { webRequest: mockWebRequest },
    });

    const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
    const domain = new FirefoxNetworkDomain((tabId, method, params) => {
      events.push({ tabId, method, params });
    });

    try {
      await domain.ensureCapture(12);
      const payload = '{"msg":"你好🚀"}';
      const bytes = new TextEncoder().encode(payload);
      // Split right inside "你" (3-byte UTF-8 at offset 8..10) and inside "🚀" (4-byte UTF-8 at offset 14..17).
      const chunk1 = bytes.slice(0, 9).buffer;
      const chunk2 = bytes.slice(9, 16).buffer;
      const chunk3 = bytes.slice(16).buffer;

      for (const listener of [...beforeRequestListeners]) {
        listener({
          tabId: 12,
          requestId: "req-utf8-split",
          frameId: 0,
          url: "https://example.test/api",
          method: "POST",
          type: "xmlhttprequest",
          timeStamp: 1_000,
          requestBody: {
            raw: [{ bytes: chunk1 }, { bytes: chunk2 }, { bytes: chunk3 }],
          },
        });
      }

      const sent = events.find((e) => e.method === "Network.requestWillBeSent");
      expect(sent).toBeDefined();
      expect((sent!.params.request as { postData?: string }).postData).toBe(payload);

      // Verify incomplete trailing UTF-8 bytes at EOF are still flushed as replacement character.
      events.length = 0;
      for (const listener of [...beforeRequestListeners]) {
        listener({
          tabId: 12,
          requestId: "req-utf8-truncated",
          frameId: 0,
          url: "https://example.test/api",
          method: "POST",
          type: "xmlhttprequest",
          timeStamp: 2_000,
          requestBody: {
            raw: [{ bytes: new Uint8Array([0x61, 0xe4, 0xbd]).buffer }],
          },
        });
      }
      const truncated = events.find((e) => e.method === "Network.requestWillBeSent");
      expect((truncated!.params.request as { postData?: string }).postData).toBe("a\uFFFD");
    } finally {
      domain.forgetTab(12);
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("keeps lightweight capture non-blocking, skips binary/beacon StreamFilters, and detaches blocking listener when disabled", async () => {
    const { FirefoxNetworkDomain } = await import("../domains/network-domain");
    const prevBrowserDesc = Object.getOwnPropertyDescriptor(globalThis, "browser");
    const prevChrome = globalThis.chrome;
    const streams: Array<{
      ondata?: (e: { data: ArrayBuffer }) => void;
      onstop?: () => void;
      onerror?: () => void;
      write: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    const beforeRequestListeners: Array<{
      fn: (details: Record<string, unknown>) => void;
      extra?: string[];
    }> = [];
    const mockWebRequest = {
      onBeforeRequest: {
        addListener: vi.fn(
          (fn: (d: Record<string, unknown>) => void, _filter?: unknown, extra?: string[]) => {
            beforeRequestListeners.push({ fn, extra });
          },
        ),
        removeListener: vi.fn((fn: (d: Record<string, unknown>) => void) => {
          const idx = beforeRequestListeners.findIndex((entry) => entry.fn === fn);
          if (idx >= 0) beforeRequestListeners.splice(idx, 1);
        }),
      },
      onSendHeaders: { addListener: vi.fn() },
      onHeadersReceived: { addListener: vi.fn() },
      onCompleted: { addListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn() },
      filterResponseData: vi.fn(() => {
        const s = { write: vi.fn(), close: vi.fn(), disconnect: vi.fn() };
        streams.push(s);
        return s;
      }),
    };

    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: { webRequest: mockWebRequest },
    });
    Object.defineProperty(globalThis, "browser", {
      configurable: true,
      value: { webRequest: mockWebRequest },
    });

    try {
      const domain = new FirefoxNetworkDomain(() => {});

      // Lightweight capture (e.g. navigation preflight) registers NO blocking listener.
      await domain.ensureCapture(21);
      expect(beforeRequestListeners).toHaveLength(1);
      expect(beforeRequestListeners[0]!.extra).toEqual(["requestBody"]);
      beforeRequestListeners[0]!.fn({
        tabId: 21,
        requestId: "req-nav-1",
        url: "https://example.test/data",
        method: "GET",
        type: "xmlhttprequest",
      });
      expect(mockWebRequest.filterResponseData).not.toHaveBeenCalled();

      // Enabling body capture attaches the blocking listener and skips non-text/beacon/HEAD requests.
      await domain.ensureCapture(21, { captureBodies: true, maxResourceBufferSize: 8 });
      expect(beforeRequestListeners).toHaveLength(2);
      expect(beforeRequestListeners[1]!.extra).toEqual(["blocking"]);

      const fire = (details: Record<string, unknown>) => {
        for (const listener of [...beforeRequestListeners]) listener.fn(details);
      };
      fire({
        tabId: 21,
        requestId: "req-img",
        url: "https://example.test/a.png",
        method: "GET",
        type: "image",
      });
      fire({
        tabId: 21,
        requestId: "req-beacon",
        url: "https://collector.example/collect",
        method: "POST",
        type: "beacon",
      });
      fire({
        tabId: 21,
        requestId: "req-head",
        url: "https://example.test/ping",
        method: "HEAD",
        type: "xmlhttprequest",
      });
      expect(mockWebRequest.filterResponseData).not.toHaveBeenCalled();

      // Eligible XHR exceeding maxResourceBufferSize disconnects StreamFilter immediately.
      fire({
        tabId: 21,
        requestId: "req-big",
        url: "https://example.test/big.json",
        method: "GET",
        type: "xmlhttprequest",
      });
      expect(mockWebRequest.filterResponseData).toHaveBeenCalledTimes(1);
      const bigStream = streams[0]!;
      const bigChunk = new TextEncoder().encode("0123456789abcdef");
      bigStream.ondata?.({ data: bigChunk.buffer });
      expect(bigStream.write).toHaveBeenCalledTimes(1);
      expect(bigStream.disconnect).toHaveBeenCalledTimes(1);
      await expect(domain.getResponseBody("req-big")).rejects.toThrow("No response body recorded");

      // Disabling body capture detaches the blocking listener again.
      domain.disableBodyCapture(21);
      expect(mockWebRequest.onBeforeRequest.removeListener).toHaveBeenCalledTimes(1);
      expect(beforeRequestListeners).toHaveLength(1);
      expect(beforeRequestListeners[0]!.extra).toEqual(["requestBody"]);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
      if (prevBrowserDesc) {
        Object.defineProperty(globalThis, "browser", prevBrowserDesc);
      } else {
        delete (globalThis as unknown as { browser?: unknown }).browser;
      }
    }
  });

  it("enforces readonly/disabled/maxLength and dispatches beforeinput/input in page-runtime insertText", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    const runtime = installPageRuntime();
    document.body.innerHTML = `
      <input id="maxed" maxlength="4" value="" />
      <input id="ro" readonly value="locked" />
      <input id="dis" disabled value="off" />
    `;
    const maxed = document.querySelector("#maxed") as HTMLInputElement;
    const ro = document.querySelector("#ro") as HTMLInputElement;
    const dis = document.querySelector("#dis") as HTMLInputElement;
    const events: string[] = [];
    maxed.addEventListener("beforeinput", () => events.push("beforeinput"));
    maxed.addEventListener("input", () => events.push("input"));

    maxed.focus();
    runtime.insertText("123456");
    expect(maxed.value).toBe("1234");
    expect(events).toEqual(["beforeinput", "input"]);

    ro.focus();
    runtime.insertText("hack");
    expect(ro.value).toBe("locked");

    Object.defineProperty(document, "activeElement", { configurable: true, value: dis });
    runtime.insertText("hack");
    expect(dis.value).toBe("off");
    delete (document as unknown as { activeElement?: Element }).activeElement;
  });

  it("synthesizes HTML5 dragstart/drop/dragend for [draggable=true] targets in page-runtime mouse", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    const runtime = installPageRuntime();
    document.body.innerHTML = `
      <div id="src" draggable="true">Drag me</div>
      <div id="dst">Drop here</div>
    `;
    const src = document.querySelector("#src") as HTMLElement;
    const dst = document.querySelector("#dst") as HTMLElement;
    const log: string[] = [];
    src.addEventListener("dragstart", () => log.push("dragstart"));
    dst.addEventListener("dragenter", (e) => {
      e.preventDefault();
      log.push("dragenter");
    });
    dst.addEventListener("dragover", (e) => {
      e.preventDefault();
      log.push("dragover");
    });
    dst.addEventListener("drop", (e) => {
      e.preventDefault();
      log.push("drop");
    });
    src.addEventListener("dragend", () => log.push("dragend"));

    const prevElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn((x: number) => (x < 50 ? src : dst));
    try {
      runtime.mouse({ type: "mousePressed", x: 10, y: 10, button: "left" });
      runtime.mouse({ type: "mouseMoved", x: 100, y: 10, button: "left" });
      runtime.mouse({ type: "mouseReleased", x: 100, y: 10, button: "left" });
      expect(log).toEqual(["dragstart", "dragenter", "dragover", "dragover", "drop", "dragend"]);
    } finally {
      document.elementFromPoint = prevElementFromPoint;
    }
  });

  it("pierces openOrClosedShadowRoot in nodeForLocation for Firefox closed shadow DOM", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    const runtime = installPageRuntime();
    document.body.innerHTML = `<div id="closed-host"></div>`;
    const host = document.querySelector("#closed-host") as HTMLElement;
    const closed = host.attachShadow({ mode: "closed" });
    const btn = document.createElement("button");
    btn.textContent = "Closed Action";
    closed.appendChild(btn);
    // Simulate Firefox privileged content-script `openOrClosedShadowRoot`.
    Object.defineProperty(host, "openOrClosedShadowRoot", {
      configurable: true,
      value: closed,
    });
    const prevDocEfp = document.elementFromPoint;
    const prevShadowEfp = closed.elementFromPoint;
    document.elementFromPoint = vi.fn(() => host);
    closed.elementFromPoint = vi.fn(() => btn);
    try {
      const hitId = runtime.nodeForLocation(50, 50);
      expect(typeof hitId).toBe("number");
      expect(runtime.outerHTML(hitId!)).toContain("Closed Action");
    } finally {
      document.elementFromPoint = prevDocEfp;
      closed.elementFromPoint = prevShadowEfp;
      delete (host as unknown as { openOrClosedShadowRoot?: ShadowRoot }).openOrClosedShadowRoot;
    }
  });

  it("does not leak activeContext across interleaved concurrent withRequestContext calls", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const bidiCalls: Array<{ sessionId: string; method: string }> = [];
    const driver = new FirefoxCdpDriver({
      bidi: {
        isEnhanced: () => true,
        send: vi.fn(async (sessionId: string, _tabId: number, method: string) => {
          bidiCalls.push({ sessionId, method });
          return {};
        }),
        dispatchTrustedMouse: vi.fn(async () => {}),
        dispatchTrustedKey: vi.fn(async () => {}),
        dispatchTrustedWheel: vi.fn(async () => {}),
        handleUserPrompt: vi.fn(async () => {}),
        onEvent: () => () => {},
      } as unknown as import("../bidi-backend").FirefoxBidiBackend,
    });
    driver.trackSessionTab("sess-new", 42);

    let resolveA!: () => void;
    let resolveB!: () => void;
    const pA = driver.withRequestContext(
      { sessionId: "sess-old", trusted: false },
      () =>
        new Promise<void>((r) => {
          resolveA = r;
        }),
    );
    const pB = driver.withRequestContext(
      { sessionId: "sess-mid", trusted: false },
      () =>
        new Promise<void>((r) => {
          resolveB = r;
        }),
    );
    // Finish A before B (out-of-order completion used to leave activeContext = sess-old).
    resolveA();
    await pA;
    resolveB();
    await pB;

    await driver.setDeviceMetricsOverride(42, {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    });
    expect(bidiCalls).toEqual([{ sessionId: "sess-new", method: "browsingContext.setViewport" }]);
  });

  it("aborts an in-flight FirefoxCdpDriver.send immediately when signal fires", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const never = new Promise<never>(() => {});
    const driver = new FirefoxCdpDriver({
      bidi: {
        isEnhanced: () => true,
        send: vi.fn(() => never),
        dispatchTrustedMouse: vi.fn(() => never),
        dispatchTrustedKey: vi.fn(() => never),
        dispatchTrustedWheel: vi.fn(() => never),
        handleUserPrompt: vi.fn(() => never),
        onEvent: () => () => {},
      } as unknown as import("../bidi-backend").FirefoxBidiBackend,
    });
    driver.trackSessionTab("sess-abort", 77);
    const ac = new AbortController();
    const pending = driver.send(77, "Runtime.evaluate", { expression: "1+1" }, ac.signal);
    ac.abort(new DOMException("cancelled", "AbortError"));
    await expect(pending).rejects.toThrow(/cancelled|Abort/i);
  });

  it("preserves loaderId across SPA pushState navigateToHistoryEntry back so lifecycle replay matches", async () => {
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onDom: Array<(d: Record<string, unknown>) => void> = [];
    const onCompleted: Array<(d: Record<string, unknown>) => void> = [];
    const onHistoryStateUpdated: Array<(d: Record<string, unknown>) => void> = [];
    const onUpdated: Array<
      (tabId: number, changeInfo: Record<string, unknown>, tab?: Record<string, unknown>) => void
    > = [];
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onDom.push(fn),
          },
          onCompleted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn),
          },
          onHistoryStateUpdated: {
            addListener: (fn: (d: Record<string, unknown>) => void) =>
              onHistoryStateUpdated.push(fn),
          },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => ({ id: 9, url: "https://example.test/spa", status: "complete" })),
          goBack: vi.fn(async () => {}),
          goForward: vi.fn(async () => {}),
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                changeInfo: Record<string, unknown>,
                tab?: Record<string, unknown>,
              ) => void,
            ) => onUpdated.push(fn),
          },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(9);
      onCommitted[0]!({ tabId: 9, frameId: 0, url: "https://example.test/spa", timeStamp: 1000 });
      onDom[0]!({ tabId: 9, frameId: 0, url: "https://example.test/spa", timeStamp: 1100 });
      onCompleted[0]!({ tabId: 9, frameId: 0, url: "https://example.test/spa", timeStamp: 1200 });
      const initialLoaderId = nav.currentLoaderId(9);

      // SPA pushState forward.
      onHistoryStateUpdated[0]!({ tabId: 9, frameId: 0, url: "https://example.test/spa/step-2" });
      const history = await nav.getNavigationHistory(9);
      expect(history.currentIndex).toBe(1);
      events.length = 0;

      // Navigate back via history entry (goBack): same-document popstate must preserve loaderId.
      await nav.navigateToHistoryEntry(9, history.entries[0]!.id);
      onHistoryStateUpdated[0]!({ tabId: 9, frameId: 0, url: "https://example.test/spa" });
      expect(nav.currentLoaderId(9)).toBe(initialLoaderId);

      // Replaying lifecycle events must emit `load` with the original `loaderId`.
      events.length = 0;
      await nav.setLifecycleEventsEnabled(9, true);
      await Promise.resolve();
      const loadEvents = events.filter(
        (e) => e.method === "Page.lifecycleEvent" && e.params.name === "load",
      );
      expect(loadEvents).toHaveLength(1);
      expect(loadEvents[0]!.params.loaderId).toBe(initialLoaderId);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("synthesizes new loaderId and load lifecycle on BFCache back navigation when tabs.onUpdated completes without webNavigation", async () => {
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onCompleted: Array<(d: Record<string, unknown>) => void> = [];
    const onUpdated: Array<
      (tabId: number, changeInfo: Record<string, unknown>, tab?: Record<string, unknown>) => void
    > = [];
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn),
          },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => ({ id: 12, url: "https://example.test/a", status: "complete" })),
          goBack: vi.fn(async () => {}),
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                changeInfo: Record<string, unknown>,
                tab?: Record<string, unknown>,
              ) => void,
            ) => onUpdated.push(fn),
          },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(12);
      onCommitted[0]!({ tabId: 12, frameId: 0, url: "https://example.test/a", timeStamp: 1000 });
      onCompleted[0]!({ tabId: 12, frameId: 0, url: "https://example.test/a", timeStamp: 1100 });
      onCommitted[0]!({ tabId: 12, frameId: 0, url: "https://example.test/b", timeStamp: 2000 });
      onCompleted[0]!({ tabId: 12, frameId: 0, url: "https://example.test/b", timeStamp: 2100 });
      const beforeLoaderId = nav.currentLoaderId(12);
      const history = await nav.getNavigationHistory(12);
      events.length = 0;

      await nav.navigateToHistoryEntry(12, history.entries[0]!.id);
      // BFCache restore fires tabs.onUpdated(complete) without webNavigation.onCommitted/onCompleted.
      onUpdated[0]!(12, { status: "complete" }, { url: "https://example.test/a" });

      const afterLoaderId = nav.currentLoaderId(12);
      expect(afterLoaderId).not.toBe(beforeLoaderId);
      expect(
        events.some(
          (e) =>
            e.method === "Page.frameNavigated" &&
            (e.params.frame as { loaderId: string }).loaderId === afterLoaderId,
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === afterLoaderId,
        ),
      ).toBe(true);
      expect(events.some((e) => e.method === "Page.loadEventFired")).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("synthesizes load completion when Firefox BFCache back fires onCommitted without onCompleted or tabs.onUpdated(complete)", async () => {
    vi.useFakeTimers();
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onCompleted: Array<(d: Record<string, unknown>) => void> = [];
    let currentTab = { id: 27, url: "https://github.com/Tencent/BrowserSkill", status: "complete" };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn),
          },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => currentTab),
          goBack: vi.fn(async () => {}),
          onUpdated: { addListener: vi.fn() },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(27);
      onCommitted[0]!({
        tabId: 27,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
        timeStamp: 1000,
      });
      onCompleted[0]!({
        tabId: 27,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
        timeStamp: 1100,
      });
      currentTab = {
        id: 27,
        url: "https://github.com/Tencent/BrowserSkill/blob/main/package.json",
        status: "complete",
      };
      onCommitted[0]!({ tabId: 27, frameId: 0, url: currentTab.url, timeStamp: 2000 });
      onCompleted[0]!({ tabId: 27, frameId: 0, url: currentTab.url, timeStamp: 2100 });
      const history = await nav.getNavigationHistory(27);
      events.length = 0;

      // Navigate back: Firefox fires onCommitted on the BFCache-restored page,
      // tab.status is already "complete", and neither onCompleted nor tabs.onUpdated fires.
      await nav.navigateToHistoryEntry(27, history.entries[0]!.id);
      currentTab = { id: 27, url: "https://github.com/Tencent/BrowserSkill", status: "complete" };
      onCommitted[0]!({ tabId: 27, frameId: 0, url: currentTab.url, timeStamp: 3000 });
      const committedLoaderId = nav.currentLoaderId(27);

      await vi.advanceTimersByTimeAsync(150);

      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "DOMContentLoaded" &&
            e.params.loaderId === committedLoaderId,
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === committedLoaderId,
        ),
      ).toBe(true);
      expect(events.some((e) => e.method === "Page.loadEventFired")).toBe(true);
      nav.forgetTab(27);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("synthesizes history back completion when tabs.get reaches complete target URL without webNavigation or tabs.onUpdated", async () => {
    vi.useFakeTimers();
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onCompleted: Array<(d: Record<string, unknown>) => void> = [];
    let currentTab = { id: 28, url: "https://github.com/Tencent/BrowserSkill", status: "complete" };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn),
          },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => currentTab),
          goBack: vi.fn(async () => {}),
          onUpdated: { addListener: vi.fn() },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(28);
      onCommitted[0]!({
        tabId: 28,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
        timeStamp: 1000,
      });
      onCompleted[0]!({
        tabId: 28,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
        timeStamp: 1100,
      });
      currentTab = {
        id: 28,
        url: "https://github.com/Tencent/BrowserSkill/blob/main/package.json",
        status: "complete",
      };
      onCommitted[0]!({ tabId: 28, frameId: 0, url: currentTab.url, timeStamp: 2000 });
      onCompleted[0]!({ tabId: 28, frameId: 0, url: currentTab.url, timeStamp: 2100 });
      const beforeLoaderId = nav.currentLoaderId(28);
      const history = await nav.getNavigationHistory(28);
      events.length = 0;

      await nav.navigateToHistoryEntry(28, history.entries[0]!.id);
      currentTab = { id: 28, url: "https://github.com/Tencent/BrowserSkill", status: "complete" };

      await vi.advanceTimersByTimeAsync(300);

      expect(nav.currentLoaderId(28)).not.toBe(beforeLoaderId);
      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === nav.currentLoaderId(28),
        ),
      ).toBe(true);
      expect(events.some((e) => e.method === "Page.loadEventFired")).toBe(true);
      nav.forgetTab(28);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("ignores stale about:blank tabs.onUpdated(complete) before navigate commits", async () => {
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onUpdated: Array<
      (tabId: number, changeInfo: Record<string, unknown>, tab?: Record<string, unknown>) => void
    > = [];
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: { addListener: vi.fn() },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => ({ id: 15, url: "about:blank", status: "loading" })),
          update: vi.fn(async () => ({})),
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                changeInfo: Record<string, unknown>,
                tab?: Record<string, unknown>,
              ) => void,
            ) => onUpdated.push(fn),
          },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      await nav.navigate(15, "http://127.0.0.1:51976/arena-joint-forms");
      events.length = 0;

      // Freshly created tab finishes about:blank before real navigation commits.
      onUpdated[0]!(15, { status: "complete" }, { url: "about:blank" });
      expect(events).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("closeAgentTab uses BiDi browsingContext.close with promptUnload=false in enhanced mode", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const send = vi.fn(async () => ({}));
    const enhancedDriver = new FirefoxCdpDriver({
      bidi: {
        isEnhanced: () => true,
        send,
        dispatchTrustedMouse: vi.fn(async () => {}),
        dispatchTrustedKey: vi.fn(async () => {}),
        dispatchTrustedWheel: vi.fn(async () => {}),
        handleUserPrompt: vi.fn(async () => {}),
        onEvent: () => () => {},
      } as unknown as import("../bidi-backend").FirefoxBidiBackend,
    });
    expect(await enhancedDriver.closeAgentTab("sess-1", 88)).toBe(true);
    expect(send).toHaveBeenCalledWith(
      "sess-1",
      88,
      "browsingContext.close",
      { promptUnload: false },
      5_000,
    );

    const basicDriver = new FirefoxCdpDriver();
    expect(await basicDriver.closeAgentTab("sess-1", 88)).toBe(false);
  });

  it("ensureAttachedToUrl injects immediately and aborts promptly when executeScript stalls on a loading page", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const prevChrome = globalThis.chrome;
    const executeScript = vi.fn(() => new Promise<never>(() => {}));
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        scripting: { executeScript },
        webNavigation: {
          onCommitted: { addListener: vi.fn() },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: { onUpdated: { addListener: vi.fn() } },
      },
    });
    try {
      const driver = new FirefoxCdpDriver();
      const ac = new AbortController();
      const pending = driver.ensureAttachedToUrl(
        91,
        "https://github.com/Tencent/BrowserSkill",
        ac.signal,
      );
      expect(executeScript).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { tabId: 91, allFrames: true },
          injectImmediately: true,
        }),
      );
      ac.abort(new DOMException("cancelled", "AbortError"));
      await expect(pending).rejects.toThrow(/cancelled|Abort/i);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("releaseSessionTab skips restoreControlledTabHooks in BiDi enhanced mode where Plan B hooks were never injected", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const prevChrome = globalThis.chrome;
    const executeScript = vi.fn(async () => []);
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        scripting: { executeScript },
        webNavigation: {
          onCommitted: { addListener: vi.fn() },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: { onUpdated: { addListener: vi.fn() } },
      },
    });
    try {
      const enhancedDriver = new FirefoxCdpDriver({
        bidi: {
          isEnhanced: () => true,
          send: vi.fn(async () => ({})),
          dispatchTrustedMouse: vi.fn(async () => {}),
          dispatchTrustedKey: vi.fn(async () => {}),
          dispatchTrustedWheel: vi.fn(async () => {}),
          handleUserPrompt: vi.fn(async () => {}),
          onEvent: () => () => {},
        } as unknown as import("../bidi-backend").FirefoxBidiBackend,
      });
      enhancedDriver.trackSessionTab("sess-enh", 92);
      await enhancedDriver.releaseSessionTab("sess-enh", 92);
      expect(executeScript).not.toHaveBeenCalled();

      const basicDriver = new FirefoxCdpDriver();
      basicDriver.trackSessionTab("sess-basic", 93);
      executeScript.mockClear();
      await basicDriver.releaseSessionTab("sess-basic", 93);
      expect(executeScript).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { tabId: 93, allFrames: true },
          world: "MAIN",
          injectImmediately: true,
        }),
      );
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("keeps navigate loaderId aligned with onCommitted, ignores late about:blank commits, and retries dropped blank tabs.update", async () => {
    vi.useFakeTimers();
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onUpdated: Array<
      (tabId: number, changeInfo: Record<string, unknown>, tab?: Record<string, unknown>) => void
    > = [];
    let currentTab = { id: 25, url: "about:blank", status: "complete" };
    const tabsUpdate = vi.fn(async () => ({}));
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => currentTab),
          update: tabsUpdate,
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                changeInfo: Record<string, unknown>,
                tab?: Record<string, unknown>,
              ) => void,
            ) => onUpdated.push(fn),
          },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      const res = await nav.navigate(25, "http://127.0.0.1:52102/minimal");
      expect(tabsUpdate).toHaveBeenCalledTimes(1);

      // Late initial about:blank commit must not consume the pre-allocated loaderId.
      onCommitted[0]!({ tabId: 25, frameId: 0, url: "about:blank", timeStamp: 100 });
      expect(events).toEqual([]);

      // If Firefox dropped the first tabs.update while about:blank settled, watchdog retries it.
      await vi.advanceTimersByTimeAsync(350);
      expect(tabsUpdate).toHaveBeenCalledTimes(2);

      // Real commit must reuse the exact loaderId returned by navigate().
      currentTab = { id: 25, url: "http://127.0.0.1:52102/minimal", status: "loading" };
      onCommitted[0]!({
        tabId: 25,
        frameId: 0,
        url: "http://127.0.0.1:52102/minimal",
        timeStamp: 200,
      });
      const navEvent = events.find((e) => e.method === "Page.frameNavigated");
      expect((navEvent?.params.frame as { loaderId?: string })?.loaderId).toBe(res.loaderId);
      const commitEvent = events.find(
        (e) => e.method === "Page.lifecycleEvent" && e.params.name === "commit",
      );
      expect(commitEvent?.params.loaderId).toBe(res.loaderId);

      // No further retries after commit.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tabsUpdate).toHaveBeenCalledTimes(2);
      nav.forgetTab(25);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("skips leaf setFrameMap IPC, fetches frames once in captureSnapshot, and forwards AbortSignal to extension transport", async () => {
    const { createFirefoxCdpShim } = await import("../shim");
    const { createExtensionShimTransport } = await import("../extension-transport");

    const framesMock = vi.fn(async () => [
      { frameId: "0", url: "https://example.test/" },
      { frameId: "1", parentFrameId: "0", childIndex: 0, url: "https://child.test/" },
    ]);
    const callMock = vi.fn(async (frameId: string, op: string) => {
      if (op === "setFrameMap") {
        if (frameId !== "0") throw new Error("leaf frame must not receive setFrameMap");
        return undefined;
      }
      if (op === "snapshot") {
        return {
          documentURL: frameId === "0" ? "https://example.test/" : "https://child.test/",
          title: "t",
          scrollOffsetX: 0,
          scrollOffsetY: 0,
          contentWidth: 100,
          contentHeight: 100,
          nodes: {
            parentIndex: [-1],
            nodeType: [9],
            nodeName: ["#document"],
            nodeValue: [null],
            localId: [1],
            attributes: [[]],
            shadowRootType: [],
            inputValue: [],
            textValue: [],
            inputChecked: [],
            optionSelected: [],
            isClickable: [],
            frameOwners: [],
          },
          layout: { nodeIndex: [], styles: [], bounds: [], clientRects: [], paintOrders: [] },
        };
      }
      return { result: { type: "number", value: 42 } };
    });

    const shim = createFirefoxCdpShim(
      { frames: framesMock, call: callMock as unknown as import("../shim").ShimTransport["call"] },
      44,
    );
    await shim.runner.send(44, "DOMSnapshot.captureSnapshot", { computedStyles: [] });
    // frames() called once (not twice) and setFrameMap sent only to parent frame "0".
    expect(framesMock).toHaveBeenCalledTimes(1);
    const setMapCalls = callMock.mock.calls.filter(([, op]) => op === "setFrameMap");
    expect(setMapCalls).toHaveLength(1);
    expect(setMapCalls[0]![0]).toBe("0");

    // Repeated Runtime.evaluate with unchanged frame map does not resend setFrameMap.
    await shim.runner.send(44, "Runtime.evaluate", { expression: "1+1", returnByValue: true });
    expect(callMock.mock.calls.filter(([, op]) => op === "setFrameMap")).toHaveLength(1);

    // Extension transport aborts stalled getAllFrames promptly when AbortSignal fires.
    const prevChrome = globalThis.chrome;
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: { getAllFrames: vi.fn(() => new Promise<never>(() => {})) },
        tabs: { sendMessage: vi.fn(() => new Promise<never>(() => {})) },
      },
    });
    try {
      const transport = createExtensionShimTransport(44);
      const ac = new AbortController();
      const pending = transport.frames(ac.signal);
      ac.abort(new DOMException("aborted", "AbortError"));
      await expect(pending).rejects.toThrow(/aborted|Abort/i);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("prefers native BiDi mouseWheel in enhanced mode and falls back to synthetic shim on BiDi failure", async () => {
    const { FirefoxCdpDriver } = await import("../index");
    const wheelCalls: Array<{ sessionId: string; tabId: number; params: Record<string, unknown> }> =
      [];
    let failBidi = false;
    const fakeBidi = {
      isEnhanced: () => true,
      onEvent: () => ({ dispose: () => {} }),
      send: vi.fn(async () => ({})),
      dispatchTrustedMouse: vi.fn(
        async (sessionId: string, tabId: number, params: Record<string, unknown>) => {
          if (failBidi) throw new Error("BiDi context missing");
          wheelCalls.push({ sessionId, tabId, params });
        },
      ),
      dispatchTrustedKey: vi.fn(async () => {}),
      dispatchTrustedInsertText: vi.fn(async () => {}),
    };
    const driver = new FirefoxCdpDriver({
      bidi: fakeBidi as unknown as import("../bidi-backend").FirefoxBidiBackend,
    });
    const fakeShimSend = vi.fn(async () => ({}));
    vi.spyOn(
      driver as unknown as {
        getShim: (tabId: number) => { runner: { send: typeof fakeShimSend } };
      },
      "getShim",
    ).mockReturnValue({ runner: { send: fakeShimSend } });

    const bidiResult = await driver.withRequestContext(
      { sessionId: "sess-wheel", trusted: false },
      async (scoped) => {
        await scoped.send(51, "Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: 512,
          y: 342,
          deltaX: 0,
          deltaY: 500,
          modifiers: 0,
        });
        return "ok";
      },
    );
    expect(bidiResult).toEqual({ result: "ok", inputFidelity: "trusted" });
    expect(wheelCalls).toHaveLength(1);
    expect(wheelCalls[0]).toMatchObject({
      sessionId: "sess-wheel",
      tabId: 51,
      params: { type: "mouseWheel", deltaY: 500 },
    });
    expect(fakeShimSend).not.toHaveBeenCalled();

    // When BiDi fails transiently, mouseWheel falls back cleanly to synthetic shim.
    failBidi = true;
    const fallbackResult = await driver.withRequestContext(
      { sessionId: "sess-wheel", trusted: false },
      async (scoped) => {
        await scoped.send(51, "Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: 512,
          y: 342,
          deltaX: 0,
          deltaY: 500,
          modifiers: 0,
        });
        return "fallback";
      },
    );
    expect(fallbackResult).toEqual({ result: "fallback", inputFidelity: "synthetic" });
    expect(fakeShimSend).toHaveBeenCalledTimes(1);
  });

  it("scrolls instantly in scrollIntoView and clips zero-visible-area overflow:hidden nodes in domSnapshot and axTree", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    delete (globalThis as { __bskShim?: unknown }).__bskShim;
    const runtime = installPageRuntime();

    const makeRect = (x: number, y: number, w: number, h: number): DOMRect =>
      ({
        x,
        y,
        width: w,
        height: h,
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
        toJSON: () => ({ x, y, width: w, height: h }),
      }) as DOMRect;
    const setRect = (el: Element, rect: DOMRect) => {
      Object.defineProperty(el, "getBoundingClientRect", {
        configurable: true,
        value: () => rect,
      });
      Object.defineProperty(el, "getClientRects", {
        configurable: true,
        value: () => [rect],
      });
    };

    const container = document.createElement("div");
    container.innerHTML = `
      <div id="collapsed-drawer" style="height: 0px; overflow-y: hidden;">
        <button id="collapsed-btn">Collapsed Action</button>
        <button id="escaped-fixed" style="position: fixed;">Fixed Escape</button>
      </div>
      <div id="clipped-carousel" style="width: 200px; height: 100px; overflow: hidden; position: relative;">
        <a id="offscreen-slide" href="https://example.test/slide2">Offscreen Slide</a>
        <a id="visible-slide" href="https://example.test/slide1">Visible Slide</a>
      </div>
      <div id="scroll-box" style="width: 200px; height: 100px; overflow: auto;">
        <button id="scroll-item">Scrollable Item</button>
      </div>
      <button id="collapse-vis" style="visibility: collapse;">Collapsed Vis</button>
      <button id="below-fold">Below Fold</button>
    `;
    document.body.appendChild(container);
    try {
      const drawer = container.querySelector("#collapsed-drawer")!;
      const collapsedBtn = container.querySelector("#collapsed-btn")!;
      const escapedFixed = container.querySelector("#escaped-fixed")!;
      const carousel = container.querySelector("#clipped-carousel")!;
      const offscreenSlide = container.querySelector("#offscreen-slide")!;
      const visibleSlide = container.querySelector("#visible-slide")!;
      const scrollBox = container.querySelector("#scroll-box")!;
      const scrollItem = container.querySelector("#scroll-item")!;
      const collapseVis = container.querySelector("#collapse-vis")!;
      const belowFold = container.querySelector("#below-fold")!;

      setRect(drawer, makeRect(0, 0, 300, 0));
      setRect(collapsedBtn, makeRect(10, 0, 120, 32));
      setRect(escapedFixed, makeRect(10, 10, 100, 30));
      setRect(carousel, makeRect(0, 100, 200, 100));
      setRect(offscreenSlide, makeRect(250, 110, 100, 30));
      setRect(visibleSlide, makeRect(20, 110, 100, 30));
      setRect(scrollBox, makeRect(0, 220, 200, 100));
      setRect(scrollItem, makeRect(20, 500, 120, 30));
      setRect(collapseVis, makeRect(20, 60, 100, 30));
      setRect(belowFold, makeRect(20, 1200, 100, 30));

      const docId = runtime.documentId();
      const scrollSpy = vi.fn();
      belowFold.scrollIntoView = scrollSpy;
      const belowId = runtime.query(docId, "#below-fold", false) as number;
      runtime.scrollIntoView(belowId);
      expect(scrollSpy).toHaveBeenCalledWith({
        block: "center",
        inline: "center",
        behavior: "instant",
      });

      const ax = runtime.axTree();
      const byName = new Map(ax.filter((n) => !n.ignored && n.name).map((n) => [n.name, n]));
      // Clipped or visibility:collapse interactive nodes must be ignored in AX tree.
      expect(byName.has("Collapsed Action")).toBe(false);
      expect(byName.has("Offscreen Slide")).toBe(false);
      expect(byName.has("Collapsed Vis")).toBe(false);
      // Visible, fixed-escaped, and overflow:auto scrollable controls remain actionable.
      expect(byName.has("Fixed Escape")).toBe(true);
      expect(byName.has("Visible Slide")).toBe(true);
      expect(byName.has("Scrollable Item")).toBe(true);

      const snap = runtime.snapshot(["overflow-x", "overflow-y", "visibility"]);
      const layoutBoundsByLocalId = new Map<number, number[]>();
      for (let i = 0; i < snap.layout.nodeIndex.length; i++) {
        const nodeIdx = snap.layout.nodeIndex[i]!;
        const localId = snap.nodes.localId[nodeIdx]!;
        layoutBoundsByLocalId.set(localId, snap.layout.bounds[i]!);
      }
      const collapsedId = runtime.query(docId, "#collapsed-btn", false) as number;
      const offscreenId = runtime.query(docId, "#offscreen-slide", false) as number;
      const visibleId = runtime.query(docId, "#visible-slide", false) as number;
      expect(layoutBoundsByLocalId.get(collapsedId)?.slice(2)).toEqual([0, 0]);
      expect(layoutBoundsByLocalId.get(offscreenId)?.slice(2)).toEqual([0, 0]);
      expect(layoutBoundsByLocalId.get(visibleId)?.slice(2)).toEqual([100, 30]);
    } finally {
      container.remove();
      delete (globalThis as { __bskShim?: unknown }).__bskShim;
    }
  });

  it("preserves committed lifecycle across late tabs.onUpdated(loading) and catches >4s completions via watchdog", async () => {
    vi.useFakeTimers();
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onUpdated: Array<
      (tabId: number, info: Record<string, unknown>, tab?: Record<string, unknown>) => void
    > = [];
    let currentTab = { id: 31, url: "https://github.com/Tencent/BrowserSkill", status: "loading" };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: { addListener: vi.fn() },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => currentTab),
          goBack: vi.fn(async () => {}),
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                info: Record<string, unknown>,
                tab?: Record<string, unknown>,
              ) => void,
            ) => onUpdated.push(fn),
          },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(31);

      // Case 1: onCommitted fires before a late tabs.onUpdated(loading), then tabs.onUpdated(complete) arrives.
      onCommitted[0]!({ tabId: 31, frameId: 0, url: currentTab.url, timeStamp: 1000 });
      const loader1 = nav.currentLoaderId(31);
      onUpdated[0]!(31, { status: "loading" }, currentTab);
      currentTab = { id: 31, url: "https://github.com/Tencent/BrowserSkill", status: "complete" };
      onUpdated[0]!(31, { status: "complete" }, currentTab);
      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === loader1,
        ),
      ).toBe(true);

      // Case 2: Slow (>4s) committed load where neither onCompleted nor tabs.onUpdated(complete) fires.
      events.length = 0;
      currentTab = {
        id: 31,
        url: "https://github.com/Tencent/BrowserSkill/blob/main/package.json",
        status: "loading",
      };
      onCommitted[0]!({ tabId: 31, frameId: 0, url: currentTab.url, timeStamp: 2000 });
      const loader2 = nav.currentLoaderId(31);
      await vi.advanceTimersByTimeAsync(4_500);
      expect(
        events.some((e) => e.method === "Page.lifecycleEvent" && e.params.name === "load"),
      ).toBe(false);
      currentTab = { id: 31, url: currentTab.url, status: "complete" };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === loader2,
        ),
      ).toBe(true);
      nav.forgetTab(31);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("replays load lifecycle on setLifecycleEventsEnabled after same-document SPA back when tab is already complete", async () => {
    const { FirefoxNavigationDomain } = await import("../domains/navigation-domain");
    const prevChrome = globalThis.chrome;
    const onCommitted: Array<(d: Record<string, unknown>) => void> = [];
    const onHistoryStateUpdated: Array<
      (d: { tabId: number; frameId: number; url: string }) => void
    > = [];
    const currentTab = {
      id: 32,
      url: "https://github.com/Tencent/BrowserSkill",
      status: "complete",
    };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        webNavigation: {
          onCommitted: {
            addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn),
          },
          onDOMContentLoaded: { addListener: vi.fn() },
          onCompleted: { addListener: vi.fn() },
          onHistoryStateUpdated: {
            addListener: (fn: (d: { tabId: number; frameId: number; url: string }) => void) =>
              onHistoryStateUpdated.push(fn),
          },
          onReferenceFragmentUpdated: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async () => currentTab),
          goBack: vi.fn(async () => {}),
          onUpdated: { addListener: vi.fn() },
        },
      },
    });
    try {
      const events: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];
      const nav = new FirefoxNavigationDomain((tabId, method, params) => {
        events.push({ tabId, method, params });
      });
      nav.trackTab(32);
      // Initial commit recorded without onCompleted (recordedLifecycles = ["commit"] only).
      onCommitted[0]!({
        tabId: 32,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
        timeStamp: 1000,
      });
      const loaderId = nav.currentLoaderId(32);
      onHistoryStateUpdated[0]!({
        tabId: 32,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill/blob/main/package.json",
      });
      const history = await nav.getNavigationHistory(32);
      events.length = 0;

      // SPA back traversal reuses the same document and invokes setLifecycleEventsEnabled(true).
      await nav.navigateToHistoryEntry(32, history.entries[0]!.id);
      onHistoryStateUpdated[0]!({
        tabId: 32,
        frameId: 0,
        url: "https://github.com/Tencent/BrowserSkill",
      });
      await nav.setLifecycleEventsEnabled(32, true);
      await Promise.resolve();

      expect(
        events.some(
          (e) =>
            e.method === "Page.lifecycleEvent" &&
            e.params.name === "load" &&
            e.params.loaderId === loaderId,
        ),
      ).toBe(true);
      nav.forgetTab(32);
    } finally {
      Object.defineProperty(globalThis, "chrome", { configurable: true, value: prevChrome });
    }
  });

  it("does not center-scroll body or tall containers already spanning the viewport in scrollIntoView", async () => {
    const { installPageRuntime } = await import("../page-runtime");
    delete (globalThis as { __bskShim?: unknown }).__bskShim;
    const runtime = installPageRuntime();
    const makeRect = (x: number, y: number, w: number, h: number): DOMRect =>
      ({
        x,
        y,
        width: w,
        height: h,
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
        toJSON: () => ({ x, y, width: w, height: h }),
      }) as DOMRect;
    const prevInnerWidth = window.innerWidth;
    const prevInnerHeight = window.innerHeight;
    const prevElementFromPoint = document.elementFromPoint;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 683 });

    const tallMain = document.createElement("main");
    tallMain.id = "tall-main";
    const innerChild = document.createElement("div");
    tallMain.appendChild(innerChild);
    const peekingSection = document.createElement("section");
    peekingSection.id = "peeking-section";
    document.body.append(tallMain, peekingSection);

    const bodyScrollSpy = vi.fn();
    const tallMainScrollSpy = vi.fn();
    const peekingScrollSpy = vi.fn();
    const prevBodyScroll = document.body.scrollIntoView;
    document.body.scrollIntoView = bodyScrollSpy;
    tallMain.scrollIntoView = tallMainScrollSpy;
    peekingSection.scrollIntoView = peekingScrollSpy;

    Object.defineProperty(document.body, "getBoundingClientRect", {
      configurable: true,
      value: () => makeRect(0, -1000, 1024, 4606),
    });
    Object.defineProperty(tallMain, "getBoundingClientRect", {
      configurable: true,
      value: () => makeRect(0, -1000, 1024, 4606),
    });
    Object.defineProperty(peekingSection, "getBoundingClientRect", {
      configurable: true,
      value: () => makeRect(0, 620, 1024, 1200),
    });
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => innerChild,
    });

    try {
      const docId = runtime.documentId();
      const bodyId = runtime.query(docId, "body", false) as number;
      const tallId = runtime.query(docId, "#tall-main", false) as number;
      const peekingId = runtime.query(docId, "#peeking-section", false) as number;

      runtime.scrollIntoView(bodyId);
      runtime.scrollIntoView(tallId);
      runtime.scrollIntoView(peekingId);

      expect(bodyScrollSpy).not.toHaveBeenCalled();
      expect(tallMainScrollSpy).not.toHaveBeenCalled();
      expect(peekingScrollSpy).toHaveBeenCalledWith({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
    } finally {
      document.body.scrollIntoView = prevBodyScroll;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: prevInnerHeight });
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: prevElementFromPoint,
      });
      tallMain.remove();
      peekingSection.remove();
      delete (globalThis as { __bskShim?: unknown }).__bskShim;
    }
  });
});

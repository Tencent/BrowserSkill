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
      driver.withRequestContext({ sessionId: "s1", trusted: true }, () =>
        driver.send(1, "Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20 }),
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
          onCommitted: { addListener: (fn: (d: Record<string, unknown>) => void) => onCommitted.push(fn) },
          onDOMContentLoaded: { addListener: (fn: (d: Record<string, unknown>) => void) => onDom.push(fn) },
          onCompleted: { addListener: (fn: (d: Record<string, unknown>) => void) => onCompleted.push(fn) },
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
      onCommitted[0]!({ tabId: 7, frameId: 0, url: "https://example.test/spa", transitionType: "typed" });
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
    const beforeRequestListeners: Array<(details: Record<string, unknown>) => void> = [];
    const mockWebRequest = {
      onBeforeRequest: {
        addListener: vi.fn((fn: (d: Record<string, unknown>) => void) => {
          beforeRequestListeners.push(fn);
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
      await domain.ensureCapture(11);
      beforeRequestListeners[0]!({
        tabId: 11,
        requestId: "req-async-1",
        url: "https://example.test/api",
        method: "GET",
      });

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
});

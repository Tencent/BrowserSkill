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
});

// @vitest-environment node
// Opt-in: BSK_FIREFOX=<firefox>
// Drives the real click/fill/select/press/hover handlers through the shim against evals/browser fixtures.
import { describe, expect, it } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import {
  handleClick,
  handleFill,
  handleHover,
  handlePress,
  handleSelect,
} from "@/tools/interaction";
import type { CdpRunner } from "@/tools/shared";
import type { PageCodeKind } from "../page-runtime";
import { createFirefoxCdpShim } from "../shim";
import { type PageCodeSource, withFirefoxExtension } from "./extension-transport";
import { startFixtureServer } from "./fixtures";

const firefox = process.env.BSK_FIREFOX;
const VIEWPORT = { width: 1280, height: 800 };

const LAYOUT = {
  cssLayoutViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 0 },
  cssVisualViewport: {
    clientWidth: 1280,
    clientHeight: 800,
    pageX: 0,
    pageY: 0,
    scale: 1,
    zoom: 1,
  },
  layoutViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 0 },
  visualViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 0, scale: 1, zoom: 1 },
};
const QUAD = [10, 20, 110, 20, 110, 60, 10, 60];

/** Run the handlers against a stub so their page-code strings can be bundled. Coordinates vary, so the click-overlay expression is adapted separately. */
async function collectSources(): Promise<PageCodeSource[]> {
  const sources: PageCodeSource[] = [];
  const seen = new Set<string>();
  const record = (kind: PageCodeKind, source: string | undefined) => {
    if (!source || seen.has(kind + source)) return;
    seen.add(kind + source);
    sources.push({ kind, source });
  };
  let selector = "";
  const send = async (_tabId: number, method: string, params?: object) => {
    const p = (params ?? {}) as {
      expression?: string;
      functionDeclaration?: string;
      selector?: string;
    };
    if (method === "Runtime.evaluate") record("expression", p.expression);
    if (method === "Runtime.callFunctionOn") record("function", p.functionDeclaration);
    if (method === "DOM.querySelector") selector = p.selector ?? selector;
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelector") return { nodeId: 2 };
    if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
    if (method === "DOM.describeNode") {
      const name = /textarea|#notes/i.test(selector)
        ? "TEXTAREA"
        : /select|choice/i.test(selector)
          ? "SELECT"
          : /menu/i.test(selector)
            ? "DIV"
            : /link/i.test(selector)
              ? "A"
              : "INPUT";
      return { node: { nodeName: name, backendNodeId: 2, attributes: [] } };
    }
    if (method === "DOM.resolveNode") return { object: { objectId: "obj" } };
    if (method === "DOM.getContentQuads") return { quads: [QUAD] };
    if (method === "DOM.getBoxModel") return { model: { content: QUAD, width: 100, height: 40 } };
    if (method === "Page.getLayoutMetrics") return LAYOUT;
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "0" } } };
    if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
      const source = p.expression ?? p.functionDeclaration ?? "";
      if (source === "document.visibilityState")
        return { result: { type: "string", value: "visible" } };
      if (source.includes("valueLength"))
        return { result: { value: { connected: true, matches: true, valueLength: 1 } } };
      if (source.includes("selected_values"))
        return {
          result: {
            value: {
              ok: true,
              multiple: false,
              selected_values: ["two"],
              selected_labels: ["Two"],
            },
          },
        };
      if (source.includes("placeCaret") || source.includes("hasFocus()"))
        return { result: { value: "ready" } };
      if (source.includes("function(value, clearBefore)"))
        return { result: { value: { before: "", expected: "x", write: "insert" } } };
      if (source.includes('return "absent"') || source.includes("overlayHostPresent"))
        return {
          result: {
            value: source.includes("overlayHostPresent") ? { overlayHostPresent: false } : "absent",
          },
        };
      if (source === "document") return { result: { objectId: "doc", type: "object" } };
      return { result: { value: null } };
    }
    if (
      method.startsWith("Input.") ||
      method.startsWith("DOM.") ||
      method.startsWith("Runtime.release") ||
      method.startsWith("Emulation.")
    )
      return {};
    throw new Error(`collector saw ${method}`);
  };
  const cdp = { send } as CdpRunner;
  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [] }),
      remove: async () => {},
      ensureActiveTab: async () => 4,
    },
  });
  const ctx = await manager.start("interact");
  const tab = { id: 4, windowId: 100, active: true } as chrome.tabs.Tab;
  const tabsApi = { get: async () => tab, query: async () => [tab] };
  const deps = { cdp, tabsApi };
  const steps: [string, () => Promise<unknown>][] = [
    [
      "fill",
      () =>
        handleFill(
          manager,
          { session_id: ctx.sessionId, selector: "#text-input", value: "agent-parity" },
          deps,
        ),
    ],
    [
      "select",
      () =>
        handleSelect(
          manager,
          { session_id: ctx.sessionId, selector: "#choice", values: ["two"] },
          deps,
        ),
    ],
    [
      "press",
      () =>
        handlePress(
          manager,
          { session_id: ctx.sessionId, selector: "#submit", key: "Enter" },
          deps,
        ),
    ],
    [
      "hover",
      () =>
        handleHover(
          manager,
          { session_id: ctx.sessionId, selector: "#account-menu", settle_ms: 0 },
          deps,
        ),
    ],
    [
      "click",
      () => handleClick(manager, { session_id: ctx.sessionId, selector: "#profile-link" }, deps),
    ],
  ];
  for (const [name, run] of steps) {
    const result = (await run()) as { code?: string; message?: string };
    if (result.code && result.message)
      throw new Error(`collector ${name}: ${result.code} ${result.message}`);
  }
  return sources;
}

function tools(cdp: CdpRunner) {
  let session = 0;
  const tab = { id: 4, windowId: 100, active: true, url: "about:blank" } as chrome.tabs.Tab;
  const tabsApi = { get: async () => tab, query: async () => [tab] };
  return {
    async start() {
      const manager = new SessionManager({
        agentWindow: {
          create: async () => ({ windowId: 100, initialTabIds: [] }),
          remove: async () => {},
          ensureActiveTab: async () => 4,
        },
      });
      const ctx = await manager.start(`interact-${session++}`);
      const deps = { cdp, tabsApi };
      const session_id = ctx.sessionId;
      const ok = (result: unknown, action: string) => {
        if (
          typeof result === "object" &&
          result &&
          "message" in result &&
          "code" in result &&
          typeof (result as { message: unknown }).message === "string"
        )
          throw new Error(
            `${action}: ${(result as { code: string }).code} ${(result as { message: string }).message}`,
          );
      };
      return {
        fill: (selector: string, value: string) =>
          handleFill(manager, { session_id, selector, value }, deps).then((r) =>
            ok(r, `fill ${selector}`),
          ),
        select: (selector: string, values: string[]) =>
          handleSelect(manager, { session_id, selector, values }, deps).then((r) =>
            ok(r, `select ${selector}`),
          ),
        press: (selector: string, key: string) =>
          handlePress(manager, { session_id, selector, key }, deps).then((r) =>
            ok(r, `press ${key}`),
          ),
        hover: (selector: string) =>
          handleHover(manager, { session_id, selector, settle_ms: 0 }, deps).then((r) =>
            ok(r, `hover ${selector}`),
          ),
        click: (selector: string) =>
          handleClick(manager, { session_id, selector }, deps).then((r) =>
            ok(r, `click ${selector}`),
          ),
      };
    },
  };
}

describe.skipIf(!firefox)("V13 interaction through the shim", () => {
  it("runs the evals/browser click, fill, select and press smoke steps", async () => {
    const sources = await collectSources();
    const { origin, server } = await startFixtureServer();
    const failures: string[] = [];
    try {
      await withFirefoxExtension(
        firefox!,
        sources,
        VIEWPORT,
        async (session) => {
          const { runner } = createFirefoxCdpShim(session.transport, 4);
          const api = tools(runner);
          const read = (selector: string) =>
            session.transport.call("0", "text", [selector]) as Promise<string | undefined>;
          const until = async (selector: string, includes: string) => {
            let last = "";
            for (const deadline = Date.now() + 8_000; Date.now() < deadline; ) {
              last = (await read(selector).catch(() => undefined)) ?? "";
              if (last.includes(includes)) return;
              await new Promise((r) => setTimeout(r, 150));
            }
            throw new Error(`${selector} = ${JSON.stringify(last)}, expected ${includes}`);
          };
          const run = async (name: string, body: () => Promise<void>) => {
            try {
              await body();
            } catch (error) {
              failures.push(`${name}: ${(error as Error).stack ?? error}`);
            }
          };

          await run("form-controls", async () => {
            await session.open(`${origin}/eval/form`);
            const act = await api.start();
            await act.fill("#text-input", "agent-parity");
            await act.fill("#notes", "BrowserSkill works");
            await act.select("#choice", ["two"]);
            expect(await read("#text-input")).toBe("agent-parity");
            expect(await read("#notes")).toBe("BrowserSkill works");
            expect(await read("#choice")).toBe("two");
            await act.press("#submit", "Enter");
            await until("h1", "Received!");
            expect(await read("#submitted-values")).toBe("agent-parity | BrowserSkill works | two");
          });

          await run("hover-inspect", async () => {
            await session.open(`${origin}/eval/hover-inspect`);
            const act = await api.start();
            await act.hover("#account-menu");
            await act.click("#profile-link");
            await until("#hover-result", "HOVER-17");
          });

          await run("navigation", async () => {
            await session.open(`${origin}/eval/navigation/start`);
            const act = await api.start();
            await act.click("#details-link");
            await until("#navigation-code", "NAV-42");
          });

          await run("generated-form", async () => {
            await session.open(`${origin}/eval/matrix/generated-form`);
            await until("h1", "Seeded Matrix Form");
            for (const deadline = Date.now() + 5_000; Date.now() < deadline; ) {
              if ((await read("[name=text]").catch(() => undefined)) !== undefined) break;
              await new Promise((r) => setTimeout(r, 50));
            }
            const act = await api.start();
            await act.fill("[name=text]", "seeded-agent");
            await act.select("[name=choice]", ["two"]);
            await act.press("button[type=submit]", "Enter");
            await until("h1", "Matrix Result");
            expect(await read("p:last-of-type")).toContain("seeded-agent | two");
          });
        },
        true,
      );
    } finally {
      server.close();
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

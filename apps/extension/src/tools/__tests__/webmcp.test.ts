import { describe, expect, it, vi } from "vitest";
import { toFrameDocumentHandle } from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { handleObserve } from "../observation";
import { type CdpRunner, createStubCdpRunner } from "../shared";
import { discoverWebMcp, handleWebMcpCall } from "../webmcp";

const frame = toFrameDocumentHandle(7, { frameId: "main-frame", loaderId: "loader-1" });

function makeTabsApi(tabId = 7, windowId = 100) {
  const tab = {
    id: tabId,
    windowId,
    active: true,
    url: "https://example.com/",
    status: "complete",
  } as chrome.tabs.Tab;
  return {
    get: vi.fn(async () => ({ ...tab })),
    query: vi.fn(async () => [{ ...tab }]),
  };
}

function makeManager(windowId = 100) {
  return new SessionManager({
    agentWindow: {
      create: async () => ({ windowId, initialTabIds: [7] }),
      remove: async () => {},
      ensureActiveTab: async () => 7,
    },
  });
}

describe("WebMCP discovery and invocation", () => {
  it("surfaces bounded untrusted page error text on exceptionDetails with unknown effect state", async () => {
    const sm = makeManager();
    const ctx = await sm.start("aa11");
    const longReason = `date must be in the future: ${"x".repeat(300)}`;
    const releaseCalls: string[] = [];
    const sendToFrame = vi.fn(
      async (_f: unknown, method: string, params?: Record<string, unknown>) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
        if (method === "Runtime.releaseObject") {
          releaseCalls.push(String(params?.objectId));
          return {};
        }
        if (
          method === "Runtime.callFunctionOn" &&
          String(params?.functionDeclaration).includes("getTools")
        ) {
          return {
            result: {
              value: {
                tools: [
                  {
                    tool_id: "t1",
                    origin: "https://example.com",
                    name: "book",
                    description: "Book",
                    input_schema_json: JSON.stringify({
                      $schema: "https://json-schema.org/draft/2020-12/schema",
                      type: "object",
                      properties: { q: { type: "string" } },
                    }),
                  },
                ],
                truncated: false,
              },
            },
          };
        }
        return {
          exceptionDetails: {
            text: "Uncaught (in promise)",
            exception: { description: longReason, objectId: "obj-1" },
          },
        };
      },
    ) as unknown as CdpRunner["sendToFrame"];
    const cdp = createStubCdpRunner({
      send: vi.fn(async () => ({})),
      getMainFrameHandle: vi.fn(async () => frame),
      sendToFrame,
    });

    const discovered = await discoverWebMcp(ctx, cdp, 7);
    expect(discovered?.tools).toHaveLength(1);
    const result = await handleWebMcpCall(
      sm,
      { session_id: "aa11", tab_id: 7, tool_id: "t1", args_json: '{"q":"x"}' },
      { cdp, tabsApi: makeTabsApi(), allowed: () => true },
    );
    expect(result).toMatchObject({
      code: "cdp_failed",
      data: { effect_state: "unknown" },
    });
    const message = (result as { message: string }).message;
    expect(message).toContain("Untrusted page error:");
    expect(message).toContain("date must be in the future:");
    expect(message).toContain("...");
    expect(message.length).toBeLessThan(340);
    expect(releaseCalls).toEqual(["obj-1"]);
  });

  it("distinguishes unsupported schema keywords from invalid caller arguments", async () => {
    const sm = makeManager();
    const ctx = await sm.start("aa11");
    const sendToFrame = vi.fn(async (_f: unknown, method: string) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
      return {
        result: {
          value: {
            tools: [
              {
                tool_id: "t-bad-schema",
                origin: "https://example.com",
                name: "search",
                description: "Search",
                input_schema_json: JSON.stringify({
                  type: "object",
                  properties: { q: { type: "string", pattern: "^[a-z]+$" } },
                }),
              },
              {
                tool_id: "t-ok-schema",
                origin: "https://example.com",
                name: "lookup",
                description: "Lookup",
                input_schema_json: JSON.stringify({
                  $schema: "https://json-schema.org/draft/2020-12/schema",
                  type: "object",
                  properties: { q: { type: "string" } },
                  required: ["q"],
                }),
              },
            ],
            truncated: false,
          },
        },
      };
    }) as unknown as CdpRunner["sendToFrame"];
    const cdp = createStubCdpRunner({
      send: vi.fn(async () => ({})),
      getMainFrameHandle: vi.fn(async () => frame),
      sendToFrame,
    });

    await discoverWebMcp(ctx, cdp, 7);
    const schemaErr = await handleWebMcpCall(
      sm,
      { session_id: "aa11", tab_id: 7, tool_id: "t-bad-schema", args_json: '{"q":"abc"}' },
      { cdp, tabsApi: makeTabsApi(), allowed: () => true },
    );
    expect(schemaErr).toEqual({
      code: "invalid_params",
      message: "Unsupported WebMCP input schema keyword: pattern",
      data: { effect_state: "none" },
    });

    const argsErr = await handleWebMcpCall(
      sm,
      { session_id: "aa11", tab_id: 7, tool_id: "t-ok-schema", args_json: '{"q":1}' },
      { cdp, tabsApi: makeTabsApi(), allowed: () => true },
    );
    expect(argsErr).toEqual({
      code: "invalid_params",
      message: "Invalid WebMCP arguments for tool input schema",
      data: { effect_state: "none" },
    });
  });

  it("reports truncated discovery and degrades gracefully on non-abort failures", async () => {
    const owner = {};
    const truncatedCdp = createStubCdpRunner({
      send: vi.fn(async () => ({})),
      getMainFrameHandle: vi.fn(async () => frame),
      sendToFrame: vi.fn(async (_f: unknown, method: string) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        return { result: { value: { tools: [], truncated: true } } };
      }) as unknown as CdpRunner["sendToFrame"],
    });
    expect(await discoverWebMcp(owner, truncatedCdp, 7)).toEqual({ truncated: true });

    const failingCdp = createStubCdpRunner({
      send: vi.fn(async () => ({})),
      getMainFrameHandle: vi.fn(async () => frame),
      sendToFrame: vi.fn(async (_f: unknown, method: string) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        return { exceptionDetails: { text: "boom" } };
      }) as unknown as CdpRunner["sendToFrame"],
    });
    expect(await discoverWebMcp(owner, failingCdp, 7)).toEqual({
      error: "WebMCP discovery failed",
    });

    const abort = new AbortController();
    abort.abort();
    const abortedCdp = createStubCdpRunner({
      send: vi.fn(async () => ({})),
      getMainFrameHandle: vi.fn(async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }),
    });
    await expect(discoverWebMcp(owner, abortedCdp, 7, abort.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("keeps normal observation output when optional WebMCP discovery fails", async () => {
    const sm = makeManager();
    await sm.start("aa11");
    const strings = ["body", "button", "position", "static", "pointer-events", "auto", "cursor"];
    const i = (s: string) => strings.indexOf(s);
    const send = vi.fn(async (_tabId: number, method: string) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.callFunctionOn") return { exceptionDetails: { text: "denied" } };
      if (method === "Accessibility.enable" || method === "DOMSnapshot.enable") return {};
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "1",
              role: { type: "role", value: "RootWebArea" },
              name: { type: "computedString", value: "Example" },
              backendDOMNodeId: 100,
              childIds: ["2"],
            },
            {
              nodeId: "2",
              parentId: "1",
              role: { type: "role", value: "button" },
              name: { type: "computedString", value: "Products" },
              backendDOMNodeId: 200,
            },
          ],
        };
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          visualViewport: { clientWidth: 1000 },
          cssVisualViewport: { clientWidth: 1000 },
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800, pageX: 0, pageY: 0 },
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        return {
          strings,
          documents: [
            {
              scrollOffsetX: 0,
              scrollOffsetY: 0,
              frameId: "root",
              nodes: {
                parentIndex: [-1, 0],
                nodeName: [i("body"), i("button")],
                backendNodeId: [100, 200],
                attributes: [[], []],
              },
              layout: {
                nodeIndex: [0, 1],
                styles: [
                  [i("static"), i("auto"), i("auto")],
                  [i("static"), i("auto"), i("auto")],
                ],
                bounds: [
                  [0, 0, 1000, 800],
                  [20, 20, 120, 40],
                ],
                paintOrders: [0, 1],
              },
            },
          ],
        };
      }
      return {};
    }) as unknown as CdpRunner["send"];
    const cdp = createStubCdpRunner({
      send,
      getMainFrameHandle: vi.fn(async () => frame),
      trackSessionTab: vi.fn(),
    });

    const res = await handleObserve(
      sm,
      { session_id: "aa11", tab_id: 7, webmcp: true, debug_surfaces: false, probe_hover: false },
      { cdp, tabsApi: makeTabsApi() },
    );
    expect(res).toMatchObject({
      tab_id: 7,
      webmcp_error: "WebMCP discovery failed",
      text: expect.stringContaining('button "Products"'),
    });
    expect(res).not.toHaveProperty("webmcp");
  });
});

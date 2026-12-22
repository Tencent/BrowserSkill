import type { FrameDocumentHandle } from "@/browser-driver/frame-handles";
import type { SessionManager } from "@/session-manager/manager";
import type { PageTool, RpcError, WebMcpCallParams, WebMcpCallResult } from "@/transport/types";
import { attachDialogs, markDialogCursor } from "./dialogs";
import type { EvaluateDeps } from "./evaluate";
import {
  type CdpRunner,
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  resolveTargetTab,
} from "./shared";
import { validateToolInput } from "./webmcp-input";

// These fixed functions run in a named isolated world. Never interpolate a
// page string, tool name, or caller argument into executable source. Keep the
// native tool objects in the document that issued them, not in the worker.
const DISCOVER = `async function () {
  const api = document.modelContext;
  if (!api?.getTools || !api.executeTool || !/^https?:$/.test(location.protocol)) {
    return {tools:[], truncated:false};
  }
  const state = globalThis.bskWebMcp ??= { tools: new Map(), epoch: 0 };
  if (!state.listening) {
    const reset = () => { state.epoch++; state.tools.clear(); };
    api.addEventListener("toolchange", reset);
    addEventListener("pagehide", reset);
    state.listening = true;
  }
  state.tools.clear();
  const epoch = ++state.epoch;
  const tools = await api.getTools();
  if (state.epoch !== epoch) return {tools:[], truncated:false};
  const result = [];
  let remaining = 32768;
  let truncated = false;
  for (const tool of tools) {
    if (tool.window !== window || tool.origin !== location.origin) continue;
    if (result.length >= 32) {
      truncated = true;
      break;
    }
    const input_schema_json = JSON.stringify(tool.inputSchema ?? {type:"object"});
    const entry = {tool_id:crypto.randomUUID(), name:tool.name, description:tool.description ?? "",
      origin:tool.origin, input_schema_json};
    const length = JSON.stringify(entry).length;
    if (length > remaining) {
      truncated = true;
      continue;
    }
    remaining -= length;
    result.push(entry);
    state.tools.set(entry.tool_id, {tool, href:location.href});
  }
  return {tools:result, truncated};
}`;

const EXECUTE = `async function (id, json) {
  const tools = globalThis.bskWebMcp?.tools;
  const item = tools?.get(id);
  if (!item || item.href !== location.href) return {stale:true};
  tools.delete(id);
  const value = await document.modelContext.executeTool(item.tool, JSON.parse(json));
  if (value === null) return {navigated:true};
  if (typeof value !== "string" || value.length > 65536) return {oversize:true};
  return {navigated:false, output:value};
}`;

type Catalog = { frame: FrameDocumentHandle; contextId: number; tools: PageTool[] };
type CdpExceptionDetails = {
  text?: string;
  exception?: { description?: string; value?: unknown; objectId?: string };
};
type Reply<T> = { result?: { value?: T }; exceptionDetails?: CdpExceptionDetails };
export type WebMcpDiscovery = {
  tools?: PageTool[];
  truncated?: boolean;
  error?: string;
};
// Key by session, since the initial sync replaces its RefStore. Bound the
// per-session cache too, even if a client keeps opening and closing tabs.
const catalogs = new WeakMap<object, Map<number, Catalog>>();

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

function formatUntrustedPageError(details: CdpExceptionDetails): string {
  const desc = details.exception?.description?.trim();
  const raw =
    desc ||
    (details.exception?.value !== undefined ? String(details.exception.value) : "") ||
    (details.text?.trim() ?? "");
  const normalized = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

export async function discoverWebMcp(
  owner: object,
  cdp: CdpRunner,
  tabId: number,
  signal?: AbortSignal,
): Promise<WebMcpDiscovery | undefined> {
  let tabs = catalogs.get(owner);
  if (!tabs) {
    tabs = new Map();
    catalogs.set(owner, tabs);
  }
  tabs.delete(tabId);
  if ("isEnhanced" in cdp && typeof cdp.isEnhanced === "function") return undefined;
  try {
    const frame = await cdp.getMainFrameHandle(tabId, signal);
    const { executionContextId: contextId } = await cdp.sendToFrame<{
      executionContextId: number;
    }>(
      frame,
      "Page.createIsolatedWorld",
      { frameId: frame.frameId, worldName: "BrowserSkill.WebMCP" },
      { signal },
    );
    if (!Number.isInteger(contextId)) {
      return { error: "WebMCP discovery failed" };
    }
    const reply = await cdp.sendToFrame<Reply<{ tools?: PageTool[]; truncated?: boolean }>>(
      frame,
      "Runtime.callFunctionOn",
      {
        functionDeclaration: DISCOVER,
        executionContextId: contextId,
        awaitPromise: true,
        returnByValue: true,
      },
      { signal },
    );
    if (reply.exceptionDetails?.exception?.objectId) {
      await cdp
        .sendToFrame(frame, "Runtime.releaseObject", {
          objectId: reply.exceptionDetails.exception.objectId,
        })
        .catch(() => {});
    }
    const payload = reply.result?.value;
    const tools = payload?.tools;
    const truncated = payload?.truncated === true;
    if (reply.exceptionDetails || !Array.isArray(tools)) {
      return { error: "WebMCP discovery failed" };
    }
    if (!tools.length) return truncated ? { truncated: true } : undefined;
    if (tabs.size >= 16) tabs.delete(tabs.keys().next().value!);
    tabs.set(tabId, { frame, contextId, tools });
    return { tools, ...(truncated ? { truncated: true } : {}) };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    return { error: "WebMCP discovery failed" };
  }
}

function stale(): RpcError {
  return {
    code: "not_found",
    message: "WebMCP tool expired. Observe again with webmcp enabled.",
    data: { effect_state: "none" },
  };
}

export async function handleWebMcpCall(
  manager: SessionManager,
  params: WebMcpCallParams,
  deps: EvaluateDeps & { allowed: () => boolean },
): Promise<WebMcpCallResult | RpcError> {
  const { cdp, signal } = deps;
  const denied: RpcError = {
    code: "permission_denied",
    message: "WebMCP calls are disabled in extension settings",
    data: { effect_state: "none" },
  };
  if (!deps.allowed()) return denied;
  if ("isEnhanced" in cdp && typeof cdp.isEnhanced === "function")
    return { code: "unsupported", message: "WebMCP requires Chromium" };
  const ctx = lookupSession(manager, params, "webmcp_call");
  if (isRpcError(ctx)) return ctx;
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const outside = enforceAgentWindow(ctx, target, "webmcp_call");
  if (outside) return outside;
  const { tabId } = target;
  const owner = ctx.refStore;
  const tabs = catalogs.get(ctx);
  const catalog = tabs?.get(tabId);
  const tool = catalog?.tools.find((t) => t.tool_id === params.tool_id);
  if (!catalog || !tool) return stale();
  const validation = validateToolInput(params.args_json, tool.input_schema_json);
  if (!validation.ok) {
    return {
      code: "invalid_params",
      message: validation.message,
      data: { effect_state: "none" },
    };
  }
  cdp.trackSessionTab(ctx.sessionId, tabId);
  const cursor = markDialogCursor(cdp, tabId);
  let sent = false;
  try {
    signal?.throwIfAborted();
    const frame = await cdp.getMainFrameHandle(tabId, signal);
    if (frame.frameId !== catalog.frame.frameId || frame.loaderId !== catalog.frame.loaderId)
      return stale();
    await cdp.beginDomMutation?.();
    signal?.throwIfAborted();
    if (!deps.allowed()) return denied;
    if (ctx.refStore !== owner || tabs?.get(tabId) !== catalog) return stale();
    tabs.delete(tabId);
    const reply = await cdp.sendToFrame<
      Reply<{ stale?: boolean; oversize?: boolean; output?: string; navigated?: boolean }>
    >(
      catalog.frame,
      "Runtime.callFunctionOn",
      {
        functionDeclaration: EXECUTE,
        executionContextId: catalog.contextId,
        awaitPromise: true,
        returnByValue: true,
        arguments: [{ value: params.tool_id }, { value: params.args_json }],
      },
      {
        signal,
        allowReattach: false,
        onDispatch: () => {
          sent = true;
        },
      },
    );
    const result = reply.result?.value;
    if (result?.stale) return stale();
    if (result?.oversize)
      return {
        code: "cdp_failed",
        message: "WebMCP executed but the output exceeded its limit. Do not retry.",
        data: { effect_state: "committed" },
      };
    if (reply.exceptionDetails) {
      if (reply.exceptionDetails.exception?.objectId) {
        await cdp
          .sendToFrame(catalog.frame, "Runtime.releaseObject", {
            objectId: reply.exceptionDetails.exception.objectId,
          })
          .catch(() => {});
      }
      const pageError = formatUntrustedPageError(reply.exceptionDetails);
      return {
        code: "cdp_failed",
        message: pageError
          ? `WebMCP outcome unknown. Check the page before retrying. Untrusted page error: ${pageError}`
          : "WebMCP outcome unknown. Check the page before retrying.",
        data: { effect_state: "unknown" },
      };
    }
    if (typeof result?.navigated !== "boolean") throw new Error("Missing tool receipt");
    return attachDialogs(cdp, tabId, cursor, {
      tab_id: tabId,
      navigated: result.navigated,
      ...(result.output !== undefined ? { output: result.output } : {}),
    });
  } catch {
    return {
      code: signal?.aborted ? "cancelled" : "cdp_failed",
      message: sent
        ? "WebMCP outcome unknown. Check the page before retrying."
        : "WebMCP was not dispatched. Observe again.",
      data: { effect_state: sent ? "unknown" : "none" },
    };
  }
}

// Page export handlers — `tool.pdf` (`Page.printToPDF`) and
// `tool.snapshot_mhtml` (`Page.captureSnapshot`). Both are read-only
// passive reads reusing the session's CDP attachment on the target tab.

import { readTimeoutDetails } from "@/browser-driver/command-deadline";
import {
  type CaptureSuppressSendToTab,
  withExtensionOverlayHidden,
} from "@/lib/capture-suppress-bridge";
import type { SessionManager } from "@/session-manager/manager";
import type {
  PdfPaper,
  PdfParams,
  PdfResult,
  RpcError,
  SnapshotMhtmlParams,
  SnapshotMhtmlResult,
} from "@/transport/types";
import { attachDialogs, markDialogCursor } from "./dialogs";
import {
  type CdpRunner,
  type ChromeTabsApi,
  isRpcError,
  lookupSession,
  resolveCdpAccessibleTargetTab,
} from "./shared";

export interface ExportDeps {
  cdp: CdpRunner;
  tabsApi: ChromeTabsApi;
  /**
   * Bridge used to hide the in-page extension overlay while exporting,
   * so captured PDFs/MHTML archives contain only page content.
   */
  sendToTab?: CaptureSuppressSendToTab;
}

/** Standard paper dimensions in inches for CDP `Page.printToPDF`. */
export const PDF_PAPER_DIMENSIONS: Record<PdfPaper, { paperWidth: number; paperHeight: number }> = {
  A4: { paperWidth: 8.27, paperHeight: 11.69 },
  Letter: { paperWidth: 8.5, paperHeight: 11 },
};

const UNSUPPORTED_CDP_RE = /not implemented|wasn't found|not supported/i;

function cancelled(tool: string): RpcError {
  return { code: "cancelled", message: `${tool} aborted` };
}

function abortError(tool: string): Error {
  const error = new Error(`${tool} aborted`);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

function throwIfAborted(signal: AbortSignal | undefined, tool: string): void {
  if (signal?.aborted) throw abortError(tool);
}

function base64DecodedByteLength(base64: string): number {
  const cleaned = base64.replace(/\s+/g, "");
  if (cleaned.length === 0) return 0;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function classifyExportCdpError(cdpMethod: string, err: unknown): RpcError {
  const message = err instanceof Error ? err.message : String(err);
  if (UNSUPPORTED_CDP_RE.test(message)) {
    return {
      code: "unsupported",
      message: `${cdpMethod} is not supported by this browser version or mode: ${message}`,
    };
  }
  return {
    code: "cdp_failed",
    message,
    ...readTimeoutDetails(err),
  };
}

export async function handlePdf(
  manager: SessionManager,
  params: PdfParams,
  deps: ExportDeps,
  signal?: AbortSignal,
): Promise<PdfResult | RpcError> {
  if (signal?.aborted) return cancelled("pdf");
  const ctxOrErr = lookupSession(manager, params, "pdf");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;

  const cdpParams: Record<string, unknown> = {
    landscape: params.landscape ?? false,
    printBackground: params.background ?? false,
    transferMode: "ReturnAsBase64",
  };
  if (params.paper !== undefined) {
    const dims = PDF_PAPER_DIMENSIONS[params.paper];
    if (!dims) {
      return {
        code: "invalid_params",
        message: `unsupported paper size '${String(params.paper)}': expected A4 or Letter`,
      };
    }
    cdpParams.paperWidth = dims.paperWidth;
    cdpParams.paperHeight = dims.paperHeight;
  }

  const target = await resolveCdpAccessibleTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
    "pdf",
  );
  if (isRpcError(target)) return target;
  if (signal?.aborted) return cancelled("pdf");
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  try {
    throwIfAborted(signal, "pdf");
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url);
    throwIfAborted(signal, "pdf");
    const resp = await withExtensionOverlayHidden(
      target.tabId,
      () => deps.cdp.send<{ data?: string }>(target.tabId, "Page.printToPDF", cdpParams),
      deps.sendToTab,
    );
    throwIfAborted(signal, "pdf");
    const pdfBase64 = typeof resp?.data === "string" ? resp.data : "";
    if (!pdfBase64) {
      return {
        code: "cdp_failed",
        message: "Page.printToPDF returned no data",
      };
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      pdf_base64: pdfBase64,
      byte_size: base64DecodedByteLength(pdfBase64),
      tab_id: target.tabId,
    });
  } catch (err) {
    if (isAbortError(err)) return cancelled("pdf");
    return classifyExportCdpError("Page.printToPDF", err);
  }
}

export async function handleSnapshotMhtml(
  manager: SessionManager,
  params: SnapshotMhtmlParams,
  deps: ExportDeps,
  signal?: AbortSignal,
): Promise<SnapshotMhtmlResult | RpcError> {
  if (signal?.aborted) return cancelled("snapshot_mhtml");
  const ctxOrErr = lookupSession(manager, params, "snapshot_mhtml");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;

  const target = await resolveCdpAccessibleTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
    "snapshot_mhtml",
  );
  if (isRpcError(target)) return target;
  if (signal?.aborted) return cancelled("snapshot_mhtml");
  const dialogCursor = markDialogCursor(deps.cdp, target.tabId);

  try {
    throwIfAborted(signal, "snapshot_mhtml");
    deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
    await deps.cdp.ensureAttachedToUrl?.(target.tabId, target.url);
    throwIfAborted(signal, "snapshot_mhtml");
    const resp = await withExtensionOverlayHidden(
      target.tabId,
      () =>
        deps.cdp.send<{ data?: string }>(target.tabId, "Page.captureSnapshot", {
          format: "mhtml",
        }),
      deps.sendToTab,
    );
    throwIfAborted(signal, "snapshot_mhtml");
    const data = typeof resp?.data === "string" ? resp.data : "";
    if (!data) {
      return {
        code: "cdp_failed",
        message: "Page.captureSnapshot returned no data",
      };
    }
    return attachDialogs(deps.cdp, target.tabId, dialogCursor, {
      data,
      byte_size: utf8ByteLength(data),
      tab_id: target.tabId,
    });
  } catch (err) {
    if (isAbortError(err)) return cancelled("snapshot_mhtml");
    return classifyExportCdpError("Page.captureSnapshot", err);
  }
}

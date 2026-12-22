// Central RpcError builders with stable `data.reason` values for CLI
// rendering. Extension handlers attach reasons here; human-facing copy
// lives in bsk-cli `render_error.rs`.

import { isStaleFrameHandleError } from "@/browser-driver/frame-handles";
import type {
  ErrorCode,
  RpcError,
  RpcErrorData,
  RpcErrorReason,
  TransferCleanupState,
  TransferEffectState,
} from "@/transport/types";

export type { RpcErrorData, RpcErrorReason };

/** Chrome checks the whole tab's frame tree, including other extensions' frames. */
export function isCdpExtensionAccessDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("Cannot access a chrome-extension:// URL of different extension");
}

/** Chrome's debugger API may encode errors as JSON; extract `message` when present. */
function unwrapCdpMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.message === "string") return parsed.message;
  } catch {
    // Plain debugger error message.
  }
  return raw;
}

/** Preserve more specific reasons, especially file-transfer outcome/cleanup details. */
export function classifyCdpError(error: RpcError): RpcError {
  if (error.code !== "cdp_failed" || error.data?.reason) return error;
  if (
    !error.data?.recovery &&
    /^host access is restricted by policy\.?$/i.test(unwrapCdpMessage(error.message).trim())
  ) {
    return {
      ...error,
      data: {
        ...error.data,
        recovery:
          "This browser blocked debugger access. Check the extension host policies with your administrator. If no policy is configured, this browser build may not support debugger access. Try a supported browser where access is permitted.",
      },
    };
  }
  if (!isCdpExtensionAccessDenied(error.message)) return error;
  return {
    ...error,
    data: { ...error.data, reason: "cdp_extension_access_denied" },
  };
}

export function cdpError(error: unknown): RpcError {
  if (isStaleFrameHandleError(error)) {
    return rpcError("not_found", "ref_not_found", error.message);
  }
  if (error instanceof Error) {
    const tagged = error as Error & {
      code?: ErrorCode;
      reason?: RpcErrorReason;
      data?: RpcErrorData;
    };
    if (tagged.code === "enhanced_mode_required") {
      return {
        code: "enhanced_mode_required",
        message: error.message,
        ...(tagged.data ? { data: tagged.data } : {}),
      };
    }
    if (tagged.code === "unsupported") {
      return {
        code: "unsupported",
        message: error.message,
        ...(tagged.reason
          ? { data: { reason: tagged.reason, ...tagged.data } }
          : tagged.data
            ? { data: tagged.data }
            : {}),
      };
    }
  }
  return classifyCdpError({
    code: "cdp_failed",
    message: error instanceof Error ? error.message : String(error),
  });
}

export interface TransferErrorOptions {
  effectState: TransferEffectState;
  phase: string;
  cleanupState?: TransferCleanupState;
  recovery?: string;
  mechanism?: string;
}

export const FILE_URL_ACCESS_MESSAGE =
  "Enable BrowserSkill's 'Allow access to file URLs' permission in the browser extension settings before uploading";

export const FILE_URL_ACCESS_RECOVERY =
  "Open chrome://extensions (or edge://extensions) -> BrowserSkill -> Details -> enable 'Allow access to file URLs', then retry.";

export function rpcError(
  code: ErrorCode,
  reason: RpcErrorReason,
  message: string,
  extra?: Record<string, unknown>,
): RpcError {
  const data: RpcErrorData = { reason, ...extra };
  return { code, message, data };
}

export function transferError(
  code: ErrorCode,
  reason: RpcErrorReason,
  message: string,
  options: TransferErrorOptions,
): RpcError {
  return rpcError(code, reason, message, {
    effect_state: options.effectState,
    phase: options.phase,
    ...(options.cleanupState ? { cleanup_state: options.cleanupState } : {}),
    ...(options.recovery ? { recovery: options.recovery } : {}),
    ...(options.mechanism ? { mechanism: options.mechanism } : {}),
  });
}

/** Recognize Chrome's file-URL permission denial on `DOM.setFileInputFiles` (-32000)
 * and `Input.dispatchDragEvent` (-32602). */
export function isCdpFileAccessDenied(error: unknown, expectedCode: -32000 | -32602): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed.message === "Not allowed" && parsed.code === expectedCode;
    }
  } catch {}
  return raw === "Not allowed";
}

/** Recognize only CDP's explicit missing-node errors. A stale selector lookup
 * must still be retried. Chrome's debugger API may encode the error as JSON. */
export function isMissingNode(error: unknown): boolean {
  const message = unwrapCdpMessage(error instanceof Error ? error.message : String(error));
  return (
    message === "No node with given id found" || message === "Could not find node with given id"
  );
}

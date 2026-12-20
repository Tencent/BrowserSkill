// Upload orchestration: validate the session-scoped request, resolve its click
// target, then delegate the browser protocol transaction to the file-input
// transaction module.

import { registerStagedFilePayloads } from "@/browser-driver/firefox-cdp-shim/file-payload-registry";
import { isFirefoxRuntime } from "@/lib/browser-runtime";
import {
  type CaptureSuppressSendToTab,
  withExtensionOverlayHidden,
} from "@/lib/capture-suppress-bridge";
import type { SessionManager } from "@/session-manager/manager";
import type { RpcError, UploadParams, UploadResult } from "@/transport/types";
import { FILE_URL_ACCESS_MESSAGE, FILE_URL_ACCESS_RECOVERY, transferError } from "./errors";
import { uploadThroughFileDrop } from "./file-drop-transaction";
import { uploadThroughActivatedFileInput } from "./file-input-transaction";
import { withInputReady } from "./input-readiness";
import { clickResolvedTarget, type InteractionDeps, resolveActionTarget } from "./interaction";
import { pointerTransactionDeps } from "./pointer-transaction";
import {
  type CdpRunner,
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  resolveTargetTab,
} from "./shared";
import { BoundedWaitError, waitBounded } from "./transfer-transaction";

const DEFAULT_TIMEOUT_MS = 120_000;

export interface UploadDeps extends InteractionDeps {
  cdp: CdpRunner;
  sendToTab?: CaptureSuppressSendToTab;
  isAllowedFileSchemeAccess?: () => Promise<boolean>;
}

async function hasFileUrlAccess(deps: UploadDeps, params: UploadParams): Promise<boolean> {
  if (deps.isAllowedFileSchemeAccess) {
    return deps.isAllowedFileSchemeAccess();
  }
  // Firefox delivers staged uploads via inline base64 payloads rather than local
  // `file://` paths, and Mozilla's `extension.isAllowedFileSchemeAccess()` always
  // returns `false`.
  if (isFirefoxRuntime() || params.files.every((file) => typeof file.bytes_base64 === "string")) {
    return true;
  }
  if (
    typeof chrome === "undefined" ||
    typeof chrome.extension?.isAllowedFileSchemeAccess !== "function"
  ) {
    return true;
  }
  try {
    return Boolean(await chrome.extension.isAllowedFileSchemeAccess());
  } catch {
    return true;
  }
}

export async function handleUpload(
  manager: SessionManager,
  params: UploadParams,
  deps: UploadDeps,
): Promise<UploadResult | RpcError> {
  const ctx = lookupSession(manager, params, "upload");
  if (isRpcError(ctx)) return ctx;
  const target = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "upload");
  if (denied) return denied;
  if (
    params.files.length === 0 ||
    params.files.length > 20 ||
    params.files.some((file) => !file.staged_path)
  ) {
    return { code: "invalid_params", message: "upload requires daemon-staged files" };
  }
  const mode = params.mode ?? "input";
  const timeoutMs = params.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const preflightReason = mode === "drop" ? "file_drop_failed" : "set_file_input_failed";
  const preflightMechanism = mode === "drop" ? { mechanism: "drop" } : {};
  let fileAccessAllowed: boolean;
  try {
    fileAccessAllowed = await waitBounded(
      hasFileUrlAccess(deps, params),
      deadline,
      deps.signal,
      "checking file URL access timed out",
    );
  } catch (error) {
    if (error instanceof BoundedWaitError) {
      return transferError(
        error.kind === "aborted" ? "cancelled" : "timeout",
        preflightReason,
        error.message,
        {
          effectState: "none",
          phase: "preflight",
          ...preflightMechanism,
        },
      );
    }
    fileAccessAllowed = true;
  }
  if (!fileAccessAllowed) {
    return transferError("cdp_failed", preflightReason, FILE_URL_ACCESS_MESSAGE, {
      effectState: "none",
      phase: "preflight",
      recovery: FILE_URL_ACCESS_RECOVERY,
      ...preflightMechanism,
    });
  }
  const address = await resolveActionTarget(deps.cdp, ctx, target, params, "upload");
  if (isRpcError(address)) return address;
  const files = params.files.map((file) => file.staged_path as string);
  let usedRef = address.usedRef;
  let usedSelector = address.usedSelector;
  const releasePayloads = registerStagedFilePayloads(params.files);
  try {
    if (mode === "drop") {
      deps.cdp.trackSessionTab?.(ctx.sessionId, target.tabId);
      const transaction = await withInputReady(
        ctx,
        target.tabId,
        {
          ...deps,
          deadline,
          preserveWindowFocus: true,
        },
        (input) =>
          uploadThroughFileDrop({
            cdp: deps.cdp,
            actionTarget: address,
            files,
            timeoutMs: Math.max(1, deadline - Date.now()),
            signal: deps.signal,
            onDropSent: input.markSent,
            withOverlayHidden: (operation) =>
              withExtensionOverlayHidden(target.tabId, operation, deps.sendToTab),
          }),
      );
      if (isRpcError(transaction)) return transaction;
    } else {
      const trigger = pointerTransactionDeps(deps, deps.signal);
      const transaction = await uploadThroughActivatedFileInput({
        cdp: deps.cdp,
        actionTarget: address,
        files,
        timeoutMs: Math.max(1, deadline - Date.now()),
        signal: deps.signal,
        trigger: () =>
          withInputReady(
            ctx,
            target.tabId,
            {
              cdp: deps.cdp,
              signal: deps.signal,
              deadline,
              preserveWindowFocus: true,
              registerCleanup: trigger.deps.registerClickCleanup,
            },
            (input) => clickResolvedTarget(ctx, address, {}, trigger.deps, input.markSent),
          ),
        cleanupTrigger: (deadline) => trigger.cleanup(deadline),
      });
      if (isRpcError(transaction)) return transaction;
      if (transaction.click) {
        usedRef = transaction.click.used_ref;
        usedSelector = transaction.click.used_selector;
      }
    }
  } finally {
    releasePayloads();
  }
  return {
    tab_id: target.tabId,
    used_ref: usedRef,
    used_selector: usedSelector,
    file_names: params.files.map((file) => file.name),
  };
}

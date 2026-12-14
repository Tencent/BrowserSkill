// Upload orchestration: validate the session-scoped request, resolve its click
// target, then delegate the browser protocol transaction to the file-input
// transaction module.

import { registerStagedFilePayloads } from "@/browser-driver/firefox-cdp-shim/file-payload-registry";
import {
  type CaptureSuppressSendToTab,
  withExtensionOverlayHidden,
} from "@/lib/capture-suppress-bridge";
import type { SessionManager } from "@/session-manager/manager";
import type { RpcError, UploadParams, UploadResult } from "@/transport/types";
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

const DEFAULT_TIMEOUT_MS = 120_000;

export interface UploadDeps extends InteractionDeps {
  cdp: CdpRunner;
  sendToTab?: CaptureSuppressSendToTab;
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
  const address = await resolveActionTarget(deps.cdp, ctx, target, params, "upload");
  if (isRpcError(address)) return address;
  const timeoutMs = params.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const files = params.files.map((file) => file.staged_path as string);
  const mode = params.mode ?? "input";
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
        timeoutMs,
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

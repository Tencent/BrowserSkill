import { provenHiddenFrames } from "@/cooperation/hidden-frames";
import { COOPERATION_ARM_FRAME } from "@/cooperation/types";

export const OVERLAY_CONTENT_SCRIPT_FILE = "content-scripts/content.js";
export const COOPERATION_CONTENT_SCRIPT_FILE = "content-scripts/cooperation.js";
export const RECORD_FRAME_CONTENT_SCRIPT_FILE = "content-scripts/record-frame.js";
export const LONG_SCREENSHOT_CONTENT_SCRIPT_FILE = "content-scripts/long-screenshot-page.js";

export const COOPERATION_SCRIPT_ID = "bsk-tier-b-cooperation";
export const RECORD_FRAME_SCRIPT_ID = "bsk-tier-b-record-frame";

const MAX_REMEMBERED_OVERLAY_DOCUMENTS = 256;

const COOPERATION_RUNTIME_SCRIPT: chrome.scripting.RegisteredContentScript = {
  id: COOPERATION_SCRIPT_ID,
  js: [COOPERATION_CONTENT_SCRIPT_FILE],
  matches: ["<all_urls>"],
  runAt: "document_start",
  allFrames: true,
  matchOriginAsFallback: true,
  persistAcrossSessions: false,
};

const RECORD_FRAME_RUNTIME_SCRIPT: chrome.scripting.RegisteredContentScript = {
  id: RECORD_FRAME_SCRIPT_ID,
  js: [RECORD_FRAME_CONTENT_SCRIPT_FILE],
  matches: ["<all_urls>"],
  runAt: "document_start",
  allFrames: true,
  matchOriginAsFallback: true,
  persistAcrossSessions: false,
};

const inflightOverlayInjections = new Map<string, Promise<boolean>>();
const injectedOverlayDocuments = new Set<string>();

function rememberOverlayDocument(docKey: string): void {
  injectedOverlayDocuments.delete(docKey);
  injectedOverlayDocuments.add(docKey);
  while (injectedOverlayDocuments.size > MAX_REMEMBERED_OVERLAY_DOCUMENTS) {
    const oldest = injectedOverlayDocuments.values().next().value;
    if (oldest === undefined) break;
    injectedOverlayDocuments.delete(oldest);
  }
}

export function forgetOverlayInjectedTab(tabId: number): void {
  const prefix = `doc:${tabId}:`;
  for (const key of injectedOverlayDocuments) {
    if (key.startsWith(prefix)) injectedOverlayDocuments.delete(key);
  }
}

export function resetOverlayInjectionCacheForTests(): void {
  inflightOverlayInjections.clear();
  injectedOverlayDocuments.clear();
}

/**
 * Idempotently injects Tier A (`content-scripts/content.js`) into `tabId`'s
 * outermost document (or a specific `documentId`, such as a prerendered page).
 * Returns `true` when the script is ready (or `chrome.scripting` is absent in
 * unit tests) and `false` when injection fails or times out.
 */
export async function ensureOverlayInjected(
  tabId: number,
  options?: { documentId?: string; force?: boolean },
): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.scripting?.executeScript !== "function") {
    return true;
  }
  let documentId = options?.documentId;
  if (!documentId && typeof chrome.webNavigation?.getFrame === "function") {
    try {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (frame?.documentId && !frame.errorOccurred) {
        documentId = frame.documentId;
      }
    } catch {
      // Fall back to tab-targeted injection if frame metadata is unavailable.
    }
  }
  const key = documentId ? `doc:${tabId}:${documentId}` : `tab:${tabId}`;
  if (options?.force) {
    injectedOverlayDocuments.delete(key);
  } else if (documentId && injectedOverlayDocuments.has(key)) {
    return true;
  }
  const existing = inflightOverlayInjections.get(key);
  if (existing) {
    return existing;
  }
  const run = (async () => {
    try {
      const outcome = await executeScriptBounded({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
        files: [OVERLAY_CONTENT_SCRIPT_FILE],
      });
      if (outcome) {
        if (documentId) rememberOverlayDocument(key);
        return true;
      }
      injectedOverlayDocuments.delete(key);
      return false;
    } catch {
      // Restricted pages (`about:blank`, `chrome://`, Web Store) or closing tabs
      // reject `executeScript`; callers handle unreachable receivers naturally.
      injectedOverlayDocuments.delete(key);
      return false;
    } finally {
      inflightOverlayInjections.delete(key);
    }
  })();
  inflightOverlayInjections.set(key, run);
  return run;
}

const ARM_INJECT_TIMEOUT_MS = 3_000;
const ARM_INJECT_TIMED_OUT = Symbol("arm_inject_timed_out");
export const HIDDEN_FRAME_ARM_GRACE_MS = 150;

export interface PendingChildFrameTask {
  frame: chrome.webNavigation.GetAllFrameResultDetails;
  promise: Promise<unknown>;
  settled: boolean;
}

/**
 * After frame 0 finishes, wait for remaining child frame tasks up to a short
 * grace window before asking `provenHiddenFrames` whether any still-pending
 * child is hidden (e.g. a wedged `display:none` OOPIF). Proven-hidden children
 * are retired without waiting the full 3s timeout while visible children keep
 * their full wait.
 */
export async function awaitChildTasksOrRetireHidden(
  tabId: number,
  inventory: chrome.webNavigation.GetAllFrameResultDetails[],
  childTasks: PendingChildFrameTask[],
  options?: { hiddenFrames?: Set<string>; isActive?: () => boolean },
): Promise<void> {
  if (childTasks.length === 0 || childTasks.every((task) => task.settled)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const allChildren = Promise.all(childTasks.map((task) => task.promise));
  try {
    const outcome = await Promise.race([
      allChildren.then(() => "done" as const),
      new Promise<"grace">((resolve) => {
        timer = setTimeout(() => resolve("grace"), HIDDEN_FRAME_ARM_GRACE_MS);
      }),
    ]);
    if (outcome === "done") return;
  } finally {
    clearTimeout(timer);
  }
  if (options?.isActive && !options.isActive()) return;
  const pending = childTasks.filter((task) => !task.settled);
  if (pending.length === 0) return;
  let proven = new Set<number>();
  try {
    proven = await provenHiddenFrames(
      tabId,
      inventory,
      pending.map((task) => task.frame),
    );
  } catch {
    proven = new Set<number>();
  }
  if (options?.isActive && !options.isActive()) return;
  if (options?.hiddenFrames && proven.size > 0) {
    for (const task of pending) {
      if (proven.has(task.frame.frameId) && task.frame.documentId) {
        options.hiddenFrames.add(task.frame.documentId);
      }
    }
  }
  const required = pending.filter((task) => !proven.has(task.frame.frameId));
  if (required.length > 0) {
    await Promise.all(required.map((task) => task.promise));
  }
}

export async function executeScriptBounded(
  injection: chrome.scripting.ScriptInjection<unknown[], unknown>,
  timeoutMs = ARM_INJECT_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.scripting?.executeScript !== "function") {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = chrome.scripting.executeScript(injection);
    void pending?.catch?.(() => {});
    return await Promise.race([
      pending.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTabMessageBounded(
  tabId: number,
  message: unknown,
  timeoutMs = ARM_INJECT_TIMEOUT_MS,
  options?: chrome.tabs.MessageSendOptions,
): Promise<unknown> {
  if (typeof chrome === "undefined" || typeof chrome.tabs?.sendMessage !== "function") {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = options
      ? chrome.tabs.sendMessage(tabId, message, options)
      : chrome.tabs.sendMessage(tabId, message);
    void pending?.catch?.(() => {});
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface InjectCooperationAllFramesOptions {
  /** Active cooperation lease for the tab, forwarded on COOPERATION_ARM_FRAME. */
  lease?: string;
  /** Re-checked across awaits so a tab released mid-flight is never rearmed. */
  isActive?: () => boolean;
  /** Remembered hidden child document IDs to populate when a hidden child stalls. */
  hiddenFrames?: Set<string>;
}

function sendArmMessageBounded(
  tabId: number,
  target: { documentId: string } | { frameId: number },
  lease?: string,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    chrome.tabs.sendMessage(
      tabId,
      { kind: COOPERATION_ARM_FRAME, ...(lease !== undefined ? { lease } : {}) },
      target,
    ),
    new Promise<typeof ARM_INJECT_TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(ARM_INJECT_TIMED_OUT), ARM_INJECT_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

function isMissingReceiverError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Receiving end does not exist");
}

export async function injectCooperationAllFrames(
  tabId: number,
  options?: InjectCooperationAllFramesOptions,
): Promise<void> {
  if (typeof chrome === "undefined" || typeof chrome.scripting?.executeScript !== "function") {
    return;
  }
  const lease = options?.lease;
  const isActive = options?.isActive;
  if (isActive && !isActive()) return;
  if (
    typeof chrome.webNavigation?.getAllFrames === "function" &&
    typeof chrome.tabs?.sendMessage === "function"
  ) {
    let frames: chrome.webNavigation.GetAllFrameResultDetails[] | null = null;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId });
    } catch {
      frames = null;
    }
    if (isActive && !isActive()) return;
    if (frames && frames.length > 0) {
      const topTasks: Promise<void>[] = [];
      const childTasks: PendingChildFrameTask[] = [];
      for (const frame of frames) {
        if (frame.errorOccurred) continue;
        if (frame.documentLifecycle && frame.documentLifecycle !== "active") continue;
        const msgTarget = frame.documentId
          ? { documentId: frame.documentId }
          : { frameId: frame.frameId };
        const runFrame = async () => {
          if (isActive && !isActive()) return;
          try {
            const ack = await sendArmMessageBounded(tabId, msgTarget, lease);
            if (
              ack === ARM_INJECT_TIMED_OUT ||
              (ack && typeof ack === "object" && (ack as { ok?: unknown }).ok === true)
            ) {
              return;
            }
          } catch (error) {
            if (!isMissingReceiverError(error)) return;
          }
          if (isActive && !isActive()) return;
          try {
            const injected = await executeScriptBounded({
              target: frame.documentId
                ? { tabId, documentIds: [frame.documentId] }
                : { tabId, frameIds: [frame.frameId] },
              files: [COOPERATION_CONTENT_SCRIPT_FILE],
              injectImmediately: true,
            });
            if (injected && (!isActive || isActive())) {
              await sendArmMessageBounded(tabId, msgTarget, lease);
            }
          } catch {
            // Restricted pages or closing frames cannot receive scripts.
          }
        };
        if (frame.frameId === 0) {
          topTasks.push(runFrame());
        } else {
          const entry: PendingChildFrameTask = {
            frame,
            promise: Promise.resolve(),
            settled: false,
          };
          entry.promise = runFrame().finally(() => {
            entry.settled = true;
          });
          childTasks.push(entry);
        }
      }
      await Promise.all(topTasks);
      if (isActive && !isActive()) return;
      await awaitChildTasksOrRetireHidden(tabId, frames, childTasks, {
        hiddenFrames: options?.hiddenFrames,
        isActive,
      });
      return;
    }
  }
  if (isActive && !isActive()) return;
  try {
    await executeScriptBounded({
      target: { tabId, allFrames: true },
      files: [COOPERATION_CONTENT_SCRIPT_FILE],
      injectImmediately: true,
    });
  } catch {
    // Restricted pages or closing tabs cannot receive scripts.
  }
}

export async function injectRecordFrameAllFrames(tabId: number): Promise<void> {
  if (typeof chrome === "undefined" || typeof chrome.scripting?.executeScript !== "function") {
    return;
  }
  if (typeof chrome.webNavigation?.getAllFrames === "function") {
    let frames: chrome.webNavigation.GetAllFrameResultDetails[] | null = null;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId });
    } catch {
      frames = null;
    }
    if (frames && frames.length > 0) {
      const topTasks: Promise<void>[] = [];
      const childTasks: PendingChildFrameTask[] = [];
      for (const frame of frames) {
        if (frame.errorOccurred) continue;
        if (frame.documentLifecycle && frame.documentLifecycle !== "active") continue;
        const injectFrame = async () => {
          try {
            // Co-inject `cooperation.js` alongside `record-frame.js` per frame so
            // no synchronous `about:blank` child/grandchild frame or rearmed navigation
            // ever hosts `record-frame.js`'s `onMessage` listener (`undefined` reply)
            // without `cooperation.js` already mounted. `claimIdempotentContentScript`
            // makes repeated execution on already-mounted frames a zero-cost no-op.
            await executeScriptBounded({
              target: frame.documentId
                ? { tabId, documentIds: [frame.documentId] }
                : { tabId, frameIds: [frame.frameId] },
              files: [COOPERATION_CONTENT_SCRIPT_FILE, RECORD_FRAME_CONTENT_SCRIPT_FILE],
              injectImmediately: true,
            });
          } catch {
            // Restricted pages or closing frames cannot receive scripts.
          }
        };
        if (frame.frameId === 0) {
          topTasks.push(injectFrame());
        } else {
          const entry: PendingChildFrameTask = {
            frame,
            promise: Promise.resolve(),
            settled: false,
          };
          entry.promise = injectFrame().finally(() => {
            entry.settled = true;
          });
          childTasks.push(entry);
        }
      }
      await Promise.all(topTasks);
      await awaitChildTasksOrRetireHidden(tabId, frames, childTasks);
      return;
    }
  }
  try {
    await executeScriptBounded({
      target: { tabId, allFrames: true },
      files: [COOPERATION_CONTENT_SCRIPT_FILE, RECORD_FRAME_CONTENT_SCRIPT_FILE],
      injectImmediately: true,
    });
  } catch {
    // Restricted pages or closing tabs cannot receive scripts.
  }
}

export interface RuntimeContentScriptCounts {
  liveSessions: () => number;
  activeRecordings: () => number;
}

export interface ScriptingRegistrationApi {
  getRegisteredContentScripts(
    filter?: chrome.scripting.ContentScriptFilter,
  ): Promise<chrome.scripting.RegisteredContentScript[]>;
  registerContentScripts(scripts: chrome.scripting.RegisteredContentScript[]): Promise<void>;
  unregisterContentScripts(filter?: chrome.scripting.ContentScriptFilter): Promise<void>;
}

function defaultScriptingRegistrationApi(): ScriptingRegistrationApi | null {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.registerContentScripts !== "function" ||
    typeof chrome.scripting?.unregisterContentScripts !== "function" ||
    typeof chrome.scripting?.getRegisteredContentScripts !== "function"
  ) {
    return null;
  }
  return {
    getRegisteredContentScripts: (filter) =>
      filter
        ? chrome.scripting.getRegisteredContentScripts(filter)
        : chrome.scripting.getRegisteredContentScripts(),
    registerContentScripts: (scripts) => chrome.scripting.registerContentScripts(scripts),
    unregisterContentScripts: (filter) =>
      filter
        ? chrome.scripting.unregisterContentScripts(filter)
        : chrome.scripting.unregisterContentScripts(),
  };
}

/**
 * Serialized coordinator for Tier B dynamic `document_start` content scripts.
 *
 * - When `liveSessions + activeRecordings === 0`, unregisters all dynamic
 *   content scripts so regular browsing incurs zero content-script execution.
 * - Registers Tier B scripts with `persistAcrossSessions: false` so an unclean
 *   browser exit never leaves orphaned `<all_urls>` registrations behind.
 */
export class RuntimeContentScriptCoordinator {
  readonly #counts: RuntimeContentScriptCounts;
  readonly #api: () => ScriptingRegistrationApi | null;
  readonly #syncTimeoutMs: number;
  #queue: Promise<void> = Promise.resolve();
  #lastSynced: { wantCooperation: boolean; wantRecordFrame: boolean } | null = null;

  constructor(
    counts: RuntimeContentScriptCounts,
    api: () => ScriptingRegistrationApi | null = defaultScriptingRegistrationApi,
    syncTimeoutMs = ARM_INJECT_TIMEOUT_MS,
  ) {
    this.#counts = counts;
    this.#api = api;
    this.#syncTimeoutMs = syncTimeoutMs;
  }

  #bounded<T>(op: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${this.#syncTimeoutMs}ms`)),
          this.#syncTimeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }

  sync(): Promise<void> {
    const run = async () => {
      const scripting = this.#api();
      if (!scripting) return;
      const wantCooperation = this.#counts.liveSessions() > 0;
      const wantRecordFrame = this.#counts.activeRecordings() > 0;
      if (
        this.#lastSynced &&
        this.#lastSynced.wantCooperation === wantCooperation &&
        this.#lastSynced.wantRecordFrame === wantRecordFrame
      ) {
        return;
      }
      if (!wantCooperation && !wantRecordFrame) {
        await this.#bounded(scripting.unregisterContentScripts(), "unregisterContentScripts");
        this.#lastSynced = { wantCooperation, wantRecordFrame };
        return;
      }
      const existing = await this.#bounded(
        scripting.getRegisteredContentScripts(),
        "getRegisteredContentScripts",
      );
      const existingIds = new Set(existing.map((script) => script.id));
      const toUnregister: string[] = [];
      for (const script of existing) {
        const keep =
          (script.id === COOPERATION_SCRIPT_ID && wantCooperation) ||
          (script.id === RECORD_FRAME_SCRIPT_ID && wantRecordFrame);
        if (!keep) toUnregister.push(script.id);
      }
      if (toUnregister.length > 0) {
        await this.#bounded(
          scripting.unregisterContentScripts({ ids: toUnregister }),
          "unregisterContentScripts",
        );
      }
      const toRegister: chrome.scripting.RegisteredContentScript[] = [];
      if (wantCooperation && !existingIds.has(COOPERATION_SCRIPT_ID)) {
        toRegister.push(COOPERATION_RUNTIME_SCRIPT);
      }
      if (wantRecordFrame && !existingIds.has(RECORD_FRAME_SCRIPT_ID)) {
        toRegister.push(RECORD_FRAME_RUNTIME_SCRIPT);
      }
      if (toRegister.length > 0) {
        await this.#bounded(scripting.registerContentScripts(toRegister), "registerContentScripts");
      }
      this.#lastSynced = { wantCooperation, wantRecordFrame };
    };
    const next = this.#queue.then(run, run).catch((error) => {
      this.#lastSynced = null;
      console.warn("[bsk runtime-scripts] failed to reconcile dynamic content scripts", error);
    });
    this.#queue = next;
    return next;
  }
}

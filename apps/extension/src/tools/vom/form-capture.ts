import { isFirefoxRuntime } from "@/lib/browser-runtime";
import {
  RECORD_PASSWORD_ATTRIBUTE,
  REVEALED_PASSWORD_SELECTOR,
  revealedPasswordInput,
  SENSITIVE_AUTOCOMPLETE_SELECTOR,
  sensitiveAutocomplete,
} from "@/lib/sensitive-autocomplete";
import type { CdpRunner } from "../shared";
import { isCaptureTerminalError, throwIfAborted } from "./capture-abort";
import type { CapturedNode } from "./capture-types";

interface RuntimeEvaluateReply {
  result?: { deepSerializedValue?: DeepSerializedValue };
}
const MAX_FORM_ENRICH_CONTROLS = 250;
const MAX_RANGE_FORM_READS = 64;

interface CapturedFormState {
  inForm?: boolean;
  value?: string;
  defaultValue?: string;
  checked?: boolean;
  placeholder?: string;
  state?: "empty" | "filled" | "default";
  sensitive?: boolean;
}

interface DeepSerializedValue {
  type: string;
  value?: unknown;
}

function formStateBatchExpression(maxControls: number, verifyCount = 0): string {
  return `(() => {
    const maxControls = ${JSON.stringify(maxControls)};
    const verifyCount = ${verifyCount};
    let remaining = maxControls;
    const controlSelector = "input,textarea,select";
    const sensitiveSelector = ${JSON.stringify(`input[type="password"],[${RECORD_PASSWORD_ATTRIBUTE}],${SENSITIVE_AUTOCOMPLETE_SELECTOR},${REVEALED_PASSWORD_SELECTOR}`)};
    const isDefaultSelected = (opt) =>
      Boolean(opt.defaultSelected) ||
      (typeof opt.hasAttribute === "function" && opt.hasAttribute("selected"));
    const selectState = (el, rawValue, sensitive) => {
      const options = Array.from(el.options || []);
      if (el.multiple) {
        const selected = options.filter((opt) => opt.selected);
        if (selected.length === 0) return { state: "empty", defaultValue: "" };
        const untouched = options.every((opt) => Boolean(opt.selected) === isDefaultSelected(opt));
        return { state: !sensitive && untouched ? "default" : "filled", defaultValue: "" };
      }
      let defaultOpt = null;
      for (const opt of options) {
        if (isDefaultSelected(opt)) defaultOpt = opt;
      }
      if (!defaultOpt && (el.size || 0) <= 1) {
        defaultOpt =
          options.find(
            (opt) =>
              !opt.disabled &&
              !(opt.parentElement && opt.parentElement.tagName === "OPTGROUP" && opt.parentElement.disabled),
          ) ||
          options[0] ||
          null;
      }
      const defaultValue = defaultOpt && typeof defaultOpt.value === "string" ? defaultOpt.value : "";
      if (rawValue === "" || el.selectedIndex < 0) return { state: "empty", defaultValue };
      const isDefault =
        !sensitive &&
        ((defaultOpt !== null && options[el.selectedIndex] === defaultOpt) ||
          rawValue === defaultValue);
      return { state: isDefault ? "default" : "filled", defaultValue };
    };
    const controlState = (el) => {
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? String(el.type || "text").toLowerCase() : tag;
      const sensitive =
        type === "password" ||
        type === "credit-card" ||
        (typeof el.matches === "function" && el.matches(sensitiveSelector));
      const rawValue = typeof el.value === "string" ? el.value : "";
      const placeholder = typeof el.placeholder === "string" ? el.placeholder : "";
      const inForm = el.form !== null;
      if (tag === "input" && (type === "checkbox" || type === "radio")) {
        const checked = Boolean(el.checked);
        const defaultChecked =
          Boolean(el.defaultChecked) ||
          (typeof el.hasAttribute === "function" && el.hasAttribute("checked"));
        const hasExplicitValue =
          typeof el.hasAttribute === "function" ? el.hasAttribute("value") : Boolean(el.defaultValue);
        const state = !checked ? "empty" : defaultChecked ? "default" : "filled";
        const defaultValue = hasExplicitValue && typeof el.defaultValue === "string" ? el.defaultValue : "";
        const omitSyntheticOn = !hasExplicitValue && rawValue === "on";
        return {
          state,
          checked,
          sensitive,
          placeholder,
          inForm,
          ...(sensitive
            ? {}
            : {
                defaultValue,
                ...(omitSyntheticOn ? {} : { value: rawValue }),
              }),
        };
      }
      if (tag === "select") {
        const { state, defaultValue } = selectState(el, rawValue, sensitive);
        return {
          state,
          sensitive,
          placeholder,
          inForm,
          ...(sensitive ? {} : { value: rawValue, defaultValue }),
        };
      }
      const defaultValue = typeof el.defaultValue === "string" ? el.defaultValue : "";
      const state =
        rawValue === "" ? "empty" : !sensitive && rawValue === defaultValue ? "default" : "filled";
      return {
        state,
        sensitive,
        placeholder,
        inForm,
        ...(sensitive ? {} : { value: rawValue, defaultValue }),
      };
    };
    const controls = [];
    const seenRoots = new Set();
    const collect = (root) => {
      if (!root || seenRoots.has(root) || remaining <= 0) return;
      seenRoots.add(root);
      for (const el of Array.from(root.querySelectorAll(controlSelector))) {
        if (remaining <= 0) break;
        controls.push([el, controlState(el)]);
        remaining -= 1;
      }
      if (remaining <= 0) return;
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (remaining <= 0) break;
        if (el && el.shadowRoot) collect(el.shadowRoot);
        if (el && el.tagName && el.tagName.toLowerCase() === "iframe") {
          let childDoc = null;
          try { childDoc = el.contentDocument; } catch { childDoc = null; }
          if (childDoc) collect(childDoc);
        }
      }
    };
    collect(document);
    if (verifyCount && controls.length === verifyCount && controls.every(([el, state]) =>
      el.tagName === "INPUT" && el.type === "text" && !state.sensitive &&
      state.inForm === controls[0][1].inForm
    )) return JSON.stringify(controls.map(([, state]) => state));
    // Deep serialization supplies the backend id for each individual update.
    return controls.map(([el, state]) => [el, JSON.stringify(state)]);
  })()`;
}

// For a group of plain text inputs, the native snapshot already owns all
// per-node values. Validate them against live state. Only a uniform fact may
// be added without serializing node handles. Never join a value by position.
function confirmTextInputs(inputs: CapturedNode[], json: unknown): boolean {
  if (!inputs.length || typeof json !== "string") return false;
  let live: CapturedFormState[];
  try {
    live = JSON.parse(json);
  } catch {
    return false;
  }
  if (!Array.isArray(live) || live.length !== inputs.length) return false;
  const inForm = live[0]?.inForm;
  if (typeof inForm !== "boolean") return false;
  for (let i = 0; i < inputs.length; i++) {
    const state = live[i];
    const node = inputs[i];
    if (
      state?.sensitive !== false ||
      state.inForm !== inForm ||
      state.state !== node.formState ||
      state.value !== node.formValue ||
      state.defaultValue !== node.formDefaultValue ||
      state.placeholder !== node.formPlaceholder
    )
      return false;
  }
  for (const node of inputs) node.inForm = inForm;
  return true;
}

function formStatesByBackendId(result: RuntimeEvaluateReply): Map<number, CapturedFormState> {
  const states = new Map<number, CapturedFormState>();
  const serialized = result.result?.deepSerializedValue;
  if (serialized?.type !== "array" || !Array.isArray(serialized.value)) return states;
  for (const entry of serialized.value as DeepSerializedValue[]) {
    if (entry?.type !== "array" || !Array.isArray(entry.value)) continue;
    const [element, json] = entry.value as DeepSerializedValue[];
    if (element?.type !== "node" || json?.type !== "string" || typeof json.value !== "string") {
      continue;
    }
    const backendNodeId = (element.value as { backendNodeId?: number } | undefined)?.backendNodeId;
    if (typeof backendNodeId !== "number" || !Number.isSafeInteger(backendNodeId)) continue;
    try {
      const state = JSON.parse(json.value) as CapturedFormState | null;
      if (
        !state ||
        !["empty", "filled", "default"].includes(state.state ?? "") ||
        typeof state.sensitive !== "boolean" ||
        typeof state.placeholder !== "string" ||
        (state.inForm !== undefined && typeof state.inForm !== "boolean") ||
        (state.checked !== undefined && typeof state.checked !== "boolean") ||
        (!state.sensitive &&
          ((state.value !== undefined && typeof state.value !== "string") ||
            typeof state.defaultValue !== "string"))
      ) {
        continue;
      }
      states.set(backendNodeId, state);
    } catch {
      // A malformed entry must not overwrite the snapshot's own state.
    }
  }
  return states;
}

function applyFormStates(nodes: CapturedNode[], states: Map<number, CapturedFormState>): void {
  for (const node of nodes) {
    if (!["input", "textarea", "select"].includes(node.tag)) continue;
    const state = states.get(node.backendNodeId);
    if (!state) continue;
    const sensitive =
      state.sensitive ||
      (node.tag === "input" &&
        ((node.attrs.type ?? "").toLowerCase() === "password" ||
          Object.prototype.hasOwnProperty.call(node.attrs, RECORD_PASSWORD_ATTRIBUTE))) ||
      sensitiveAutocomplete(node.attrs.autocomplete) ||
      revealedPasswordInput(node.tag, node.attrs);
    node.inForm = state.inForm;
    if (typeof state.checked === "boolean") node.checked = state.checked;
    node.formState = sensitive && state.state === "default" ? "filled" : state.state;
    node.formPlaceholder = state.placeholder ?? "";
    if (sensitive) {
      delete node.formValue;
      delete node.formDefaultValue;
      delete node.attrs.value;
    } else {
      node.formDefaultValue = state.defaultValue ?? "";
      if (state.value !== undefined) node.formValue = state.value;
      else delete node.formValue;
    }
  }
}

/** The batch query cannot reach closed shadow roots. Only native ranges need
 * this bounded fallback to qualify for incidental media progress. Read the
 * exact captured node, not a selector or a pruned ancestor approximation. */
async function enrichRangeFormMembership(
  cdp: CdpRunner,
  tabId: number,
  groups: CapturedNode[][],
  objectGroup: string,
  signal?: AbortSignal,
): Promise<void> {
  const pending = groups
    .flat()
    .filter(
      (node) =>
        node.tag === "input" &&
        node.attrs.type?.toLowerCase() === "range" &&
        node.inForm === undefined,
    )
    .slice(0, MAX_RANGE_FORM_READS);
  let cursor = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (cursor < pending.length && !failed && !signal?.aborted) {
        const node = pending[cursor++];
        try {
          throwIfAborted(signal);
          const resolved = await cdp.send<{ object?: { objectId?: string } }>(
            tabId,
            "DOM.resolveNode",
            {
              backendNodeId: node.backendNodeId,
              objectGroup,
            },
          );
          throwIfAborted(signal);
          if (failed) return;
          if (!resolved.object?.objectId) continue;
          const result = await cdp.send<{
            result?: { value?: unknown };
            exceptionDetails?: unknown;
          }>(tabId, "Runtime.callFunctionOn", {
            objectId: resolved.object.objectId,
            functionDeclaration: "function() { return this.form !== null; }",
            returnByValue: true,
            throwOnSideEffect: true,
          });
          throwIfAborted(signal);
          if (!result.exceptionDetails && typeof result.result?.value === "boolean")
            node.inForm = result.result.value;
        } catch (error) {
          if (isCaptureTerminalError(error)) {
            if (!failed) failure = error;
            failed = true;
          }
          // Unknown ownership stays protected; never guess from missing ancestors.
        }
      }
    }),
  );
  throwIfAborted(signal);
  if (failed) throw failure;
}

export async function enrichFormControlStates(
  cdp: CdpRunner,
  tabId: number,
  frameNodeGroups: CapturedNode[][],
  signal?: AbortSignal,
): Promise<boolean> {
  const isControl = (node: CapturedNode) =>
    node.tag === "input" || node.tag === "textarea" || node.tag === "select";
  const controlGroups = frameNodeGroups.filter((nodes) => nodes.some(isControl));
  if (!controlGroups.length) return true;
  const inputs = controlGroups.length === 1 ? controlGroups[0].filter(isControl) : [];
  // Firefox's precompiled expression uses the default count of zero.
  const verify =
    !isFirefoxRuntime() &&
    inputs.length > 1 &&
    inputs.length < MAX_FORM_ENRICH_CONTROLS &&
    inputs.every(
      (node) =>
        node.tag === "input" &&
        (node.attrs.type ?? "text").toLowerCase() === "text" &&
        node.formValue !== undefined &&
        node.formDefaultValue !== undefined,
    );
  const objectGroup = `bsk-vom-forms-${crypto.randomUUID()}`;
  try {
    throwIfAborted(signal);
    const read = (verifyCount: number) =>
      cdp.send<RuntimeEvaluateReply>(tabId, "Runtime.evaluate", {
        expression: formStateBatchExpression(MAX_FORM_ENRICH_CONTROLS, verifyCount),
        objectGroup,
        serializationOptions: {
          serialization: "deep",
          maxDepth: 3,
          additionalParameters: { maxNodeDepth: 0, includeShadowTree: "none" },
        },
      });
    let result = await read(verify ? inputs.length : 0);
    throwIfAborted(signal);
    const compact = result.result?.deepSerializedValue;
    if (verify && compact?.type === "string") {
      if (confirmTextInputs(inputs, compact.value)) return true;
      result = await read(0);
      throwIfAborted(signal);
    }
    // Backend ids are scoped to this capture's CDP target. OOPIF targets
    // have separate enrichment calls and never share this lookup.
    const states = formStatesByBackendId(result);
    for (const nodes of frameNodeGroups) {
      applyFormStates(nodes, states);
    }
    await enrichRangeFormMembership(cdp, tabId, frameNodeGroups, objectGroup, signal);
    return true;
  } catch (error) {
    if (isCaptureTerminalError(error)) throw error;
    // Best-effort enrichment. DOMSnapshot/AX data still carries the nodes.
    return false;
  } finally {
    await cdp.send(tabId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
    throwIfAborted(signal);
  }
}

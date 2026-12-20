import { frameOwnerVisible } from "@/tools/extract";
import { collectExtractDom } from "@/tools/extract/collector";
import { inspectOverlayHitAtPoint } from "@/tools/interaction";
import { collectDomRead } from "@/tools/read/collector";

export type DirectPageFn = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Direct TypeScript functions passed via `Runtime.callFunctionOn` as `fn.toString()`.
 *
 * Production builds minify `background.js` and `content-scripts/firefox-agent.js`
 * independently, so `fn.toString()` differs across bundles. The background shim
 * normalizes its own bundle's `fn.toString()` to the stable logical key below,
 * and the content script registers every direct function under both its logical
 * key and its local `fn.toString()`.
 */
export const DIRECT_PAGE_FUNCTIONS: ReadonlyArray<readonly [string, DirectPageFn]> = [
  ["__bsk_direct__:collectDomRead", collectDomRead as unknown as DirectPageFn],
  ["__bsk_direct__:collectExtractDom", collectExtractDom as unknown as DirectPageFn],
  ["__bsk_direct__:frameOwnerVisible", frameOwnerVisible as unknown as DirectPageFn],
  ["__bsk_direct__:inspectOverlayHitAtPoint", inspectOverlayHitAtPoint as unknown as DirectPageFn],
];

let sourceToLogicalKey: Map<string, string> | undefined;

function getSourceToLogicalKey(): Map<string, string> {
  if (!sourceToLogicalKey) {
    sourceToLogicalKey = new Map();
    for (const [logicalKey, fn] of DIRECT_PAGE_FUNCTIONS) {
      sourceToLogicalKey.set(fn.toString(), logicalKey);
    }
  }
  return sourceToLogicalKey;
}

/**
 * Translate a `fn.toString()` produced in the current bundle to its cross-bundle
 * stable logical key when it matches one of `DIRECT_PAGE_FUNCTIONS`.
 */
export function normalizeDirectFunctionSource(source: string): string {
  return getSourceToLogicalKey().get(source) ?? source;
}

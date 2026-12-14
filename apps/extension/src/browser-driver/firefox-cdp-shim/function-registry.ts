/**
 * Production precompiled page-code registry for Firefox MV3 (S-02).
 *
 * Strictly zero `eval` / `new Function` (AMO Policy 4.2 & Firefox MV3 CSP compliant).
 * Combines:
 *   1. Build-time AST-extracted static functions/expressions (`GENERATED_PAGE_CODE_REGISTRY`)
 *   2. Direct TypeScript function references keyed by runtime `.toString()` (survives minification)
 *   3. Safe parameterized adapters for the small fixed set of structured expression templates
 */

import { replayInPage } from "@/debug/network-control";
import { inspectOverlayHitAtPoint } from "@/tools/interaction";
import type { PageCodeRegistry } from "./content-script";
import { DIRECT_PAGE_FUNCTIONS, type DirectPageFn } from "./direct-registry";
import { GENERATED_PAGE_CODE_REGISTRY } from "./function-registry.generated";
import type { PageCodeKind } from "./page-runtime";
import { pageCodeKey } from "./protocol";

type PageFn = DirectPageFn;

function buildDirectFunctionRegistry(): Map<string, PageFn> {
  const map = new Map<string, PageFn>();
  for (const [logicalKey, fn] of DIRECT_PAGE_FUNCTIONS) {
    map.set(pageCodeKey("function", logicalKey), fn);
    map.set(pageCodeKey("function", fn.toString()), fn);
  }
  return map;
}

const DIRECT_REGISTRY = buildDirectFunctionRegistry();

export function createProductionPageCodeRegistry(): PageCodeRegistry {
  const combined = new Map<string, PageFn>(GENERATED_PAGE_CODE_REGISTRY);
  for (const [k, v] of DIRECT_REGISTRY) {
    combined.set(k, v);
  }
  return combined;
}

/**
 * Zero-eval parameterized matcher for the known dynamic-argument expression templates
 * (click-overlay hit-test, snapshot owner sizes, deep selector query, human-loop
 * completion check, overlay point inspection, debug/native-input cleanup).
 */
export function matchParameterizedPageCode(source: string, kind: PageCodeKind): PageFn | undefined {
  if (kind !== "expression") return undefined;

  // 1. click-overlay.ts:80 — overlay hit-test at (x, y)
  if (source.includes('if (!host) return "absent"') && source.includes("elementFromPoint(")) {
    const selMatch = source.match(/document\.querySelector\(("(?:\\.|[^"\\])*")\)/);
    const ptMatch = source.match(/document\.elementFromPoint\(([-+\d.eE]+),([-+\d.eE]+)\)/);
    if (selMatch && ptMatch) {
      const selector = JSON.parse(selMatch[1]) as string;
      const x = Number(ptMatch[1]);
      const y = Number(ptMatch[2]);
      return () => {
        const host = document.querySelector(selector);
        if (!host) return "absent";
        return document.elementFromPoint(x, y)?.closest(selector) ? "covered" : "clear";
      };
    }
  }

  // 2. interaction.ts:852 — `(${inspectOverlayHitAtPoint.toString()})(${x},${y})`
  if (source.includes("overlayHostPresent") && source.includes("hitIndex")) {
    const tailMatch = source.match(/\)\(([-+\d.eE]+),([-+\d.eE]+)\)\s*$/);
    if (tailMatch) {
      const x = Number(tailMatch[1]);
      const y = Number(tailMatch[2]);
      return () => inspectOverlayHitAtPoint(x, y);
    }
  }

  // 3. geometry/snapshot-owner-sizes.ts:19 — batch read iframe/frame owner sizes up to limit
  if (source.includes("documents[i].querySelectorAll('iframe,frame')")) {
    const limitMatch = source.match(/result\.length\s*<\s*(\d+)/);
    if (limitMatch) {
      const maxOwners = Number(limitMatch[1]);
      return () => {
        const result: Array<[Element, string]> = [];
        const documents: Document[] = [document];
        for (let i = 0; i < documents.length && result.length < maxOwners; i++) {
          for (const owner of documents[i]!.querySelectorAll("iframe,frame")) {
            if (result.length >= maxOwners) break;
            if (!owner.isConnected) continue;
            const style = getComputedStyle(owner);
            result.push([
              owner,
              JSON.stringify({
                width:
                  owner.clientWidth -
                  Number.parseFloat(style.paddingLeft) -
                  Number.parseFloat(style.paddingRight),
                height:
                  owner.clientHeight -
                  Number.parseFloat(style.paddingTop) -
                  Number.parseFloat(style.paddingBottom),
              }),
            ]);
            try {
              const contentDoc = (owner as HTMLIFrameElement).contentDocument;
              if (contentDoc) documents.push(contentDoc);
            } catch {
              // Cross-origin frame.
            }
          }
        }
        return result;
      };
    }
  }

  // 4. selector-resolution.ts:89 — strict / non-strict selector lookup
  {
    const strictMatch = source.match(
      /^\(\(\) => \{ const list = document\.querySelectorAll\(("(?:\\.|[^"\\])*")\); return list\.length === 1 \? list\[0\] : list\.length; \}\)\(\)$/,
    );
    if (strictMatch) {
      const selector = JSON.parse(strictMatch[1]) as string;
      return () => {
        const list = document.querySelectorAll(selector);
        return list.length === 1 ? list[0] : list.length;
      };
    }
    const firstMatch = source.match(/^document\.querySelector\(("(?:\\.|[^"\\])*")\)$/);
    if (firstMatch) {
      const selector = JSON.parse(firstMatch[1]) as string;
      return () => document.querySelector(selector);
    }
  }

  // 5. human-loop.ts:607 — structured completion condition evaluation (AMO compliant, no arbitrary code)
  if (source.includes("const selectorExists =") && source.includes("const textMissing =")) {
    const se = source.match(/const selectorExists = (null|"(?:\\.|[^"\\])*");/);
    const sm = source.match(/const selectorMissing = (null|"(?:\\.|[^"\\])*");/);
    const te = source.match(/const textExists = (null|"(?:\\.|[^"\\])*");/);
    const tm = source.match(/const textMissing = (null|"(?:\\.|[^"\\])*");/);
    if (se && sm && te && tm) {
      const selectorExists = JSON.parse(se[1]) as string | null;
      const selectorMissing = JSON.parse(sm[1]) as string | null;
      const textExists = JSON.parse(te[1]) as string | null;
      const textMissing = JSON.parse(tm[1]) as string | null;
      return () => {
        if (selectorExists && !document.querySelector(selectorExists)) return false;
        if (selectorMissing && document.querySelector(selectorMissing)) return false;
        const text = document.body ? document.body.innerText || "" : "";
        if (textExists && !text.includes(textExists)) return false;
        if (textMissing && text.includes(textMissing)) return false;
        return true;
      };
    }
  }

  // 6. debug/network-control.ts — abort handle by globalThis key & replayInPage
  {
    const abortMatch = source.match(/^globalThis\[("(?:\\.|[^"\\])*")\]\?\.abort\(\)$/);
    if (abortMatch) {
      const key = JSON.parse(abortMatch[1]) as string;
      return () => {
        const handle = (globalThis as unknown as Record<string, { abort?: () => void }>)[key];
        handle?.abort?.();
      };
    }
    if (source.includes("//# sourceURL=bsk-replay://")) {
      const body = source.split("\n//# sourceURL=bsk-replay://")[0] ?? "";
      const sep = body.lastIndexOf("})(");
      if (sep !== -1 && body.endsWith(")")) {
        try {
          const input = JSON.parse(body.slice(sep + 3, -1)) as Parameters<typeof replayInPage>[0];
          return () => replayInPage(input);
        } catch {
          // Fall through.
        }
      }
    }
  }

  // 7. debug/observer.ts — dispose handle by globalThis key
  {
    const disposeMatch = source.match(/^globalThis\[("(?:\\.|[^"\\])*")\]\?\.dispose\(\)$/);
    if (disposeMatch) {
      const key = JSON.parse(disposeMatch[1]) as string;
      return () => {
        const handle = (globalThis as unknown as Record<string, { dispose?: () => void }>)[key];
        handle?.dispose?.();
      };
    }
  }

  // 8. native-input-probe.ts:146 — dispose matching probe token
  {
    const probeMatch = source.match(
      /^if \(globalThis\[("(?:\\.|[^"\\])*")\]\?\.id === ("(?:\\.|[^"\\])*")\) \{/,
    );
    if (probeMatch) {
      const prop = JSON.parse(probeMatch[1]) as string;
      const token = JSON.parse(probeMatch[2]) as string;
      return () => {
        const scope = globalThis as unknown as Record<
          string,
          { id?: string; dispose?: () => void }
        >;
        if (scope[prop]?.id === token) {
          scope[prop]?.dispose?.();
          delete scope[prop];
        }
      };
    }
  }

  // 9. lib/recording/document-settle.ts — quiet MutationObserver probe & cleanup
  if (source.includes('Symbol.for("bsk.record.quiet")')) {
    const addMatch = source.match(/probe\.tokens\.add\(("(?:\\.|[^"\\])*")\);/);
    const ttlMatch = source.match(/\}, (\d+)\);\s*return \{ idleMs:/);
    if (addMatch && ttlMatch) {
      const token = JSON.parse(addMatch[1]) as string;
      const ttlMs = Number(ttlMatch[1]);
      return () => {
        const key = Symbol.for("bsk.record.quiet");
        const scope = globalThis as unknown as Record<
          symbol,
          | {
              changedAt: number;
              tokens: Set<string>;
              timer: ReturnType<typeof setTimeout>;
              observer: MutationObserver;
            }
          | undefined
        >;
        const root = document.documentElement;
        if (!root) return { idleMs: 0, readyState: document.readyState };
        let probe = scope[key];
        if (!probe) {
          const next = {
            changedAt: Date.now(),
            tokens: new Set<string>(),
            timer: 0 as unknown as ReturnType<typeof setTimeout>,
            observer: new MutationObserver(() => {
              next.changedAt = Date.now();
            }),
          };
          next.observer.observe(root, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
          probe = next;
          scope[key] = probe;
        }
        probe.tokens.add(token);
        clearTimeout(probe.timer);
        probe.timer = setTimeout(() => {
          if (scope[key] === probe) {
            probe.observer.disconnect();
            delete scope[key];
          }
        }, ttlMs);
        return { idleMs: Date.now() - probe.changedAt, readyState: document.readyState };
      };
    }
    const delMatch = source.match(/probe\.tokens\.delete\(("(?:\\.|[^"\\])*")\);/);
    if (delMatch) {
      const token = JSON.parse(delMatch[1]) as string;
      return () => {
        const key = Symbol.for("bsk.record.quiet");
        const scope = globalThis as unknown as Record<
          symbol,
          | {
              tokens: Set<string>;
              timer: ReturnType<typeof setTimeout>;
              observer: MutationObserver;
            }
          | undefined
        >;
        const probe = scope[key];
        if (!probe) return false;
        probe.tokens.delete(token);
        if (probe.tokens.size === 0) {
          clearTimeout(probe.timer);
          probe.observer.disconnect();
          delete scope[key];
        }
        return true;
      };
    }
  }

  return undefined;
}

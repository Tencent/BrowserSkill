import type { PageCodeKind } from "../page-runtime";

// BiDi stand-in only: a sandbox may eval, a Firefox content script may not.
const indirectEval = eval;

export function evalCompile(source: string, kind: PageCodeKind) {
  if (kind === "expression") return () => indirectEval(source);
  return indirectEval(`(${source})`) as (...args: unknown[]) => unknown;
}

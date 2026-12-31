import type { PageCodeKind, PageRuntime } from "./page-runtime";

/** Background <-> content-script messages; shared by both bundles. */
export interface ShimMessage {
  bskShim: 1;
  op: keyof PageRuntime;
  args: unknown[];
}

export type ShimReply = { value: unknown } | { error: string };

export const pageCodeKey = (kind: PageCodeKind, source: string) => `${kind}:${source}`;

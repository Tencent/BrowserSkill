import { installPageRuntime } from "./page-runtime";
import { pageCodeKey, type ShimMessage, type ShimReply } from "./protocol";

declare const browser: {
  runtime: {
    getFrameId(target: Window | Element): number;
    onMessage: { addListener(listener: (message: unknown) => unknown): void };
  };
};

export type PageCodeRegistry = ReadonlyMap<string, (...args: unknown[]) => unknown>;

/** Isolated-world entry, injected with `scripting.executeScript` into controlled tabs only. */
export function startContentScript(
  registry: PageCodeRegistry,
  // Test harness only: recognizes the click-overlay expression, whose coordinates vary per call.
  adapt?: (
    source: string,
    kind: "expression" | "function",
  ) => ((...args: unknown[]) => unknown) | undefined,
): void {
  const runtime = installPageRuntime({
    compile: (source, kind) => registry.get(pageCodeKey(kind, source)) ?? adapt?.(source, kind),
    frameIdOf(win) {
      const id = browser.runtime.getFrameId(win);
      return id < 0 ? undefined : String(id);
    },
  });
  const scope = globalThis as { __bskShimListening?: boolean };
  if (scope.__bskShimListening) return;
  scope.__bskShimListening = true;
  browser.runtime.onMessage.addListener((message) => {
    const m = message as Partial<ShimMessage> | null;
    if (m?.bskShim !== 1 || typeof m.op !== "string") return undefined;
    const op = runtime[m.op] as (...args: unknown[]) => unknown;
    return Promise.resolve()
      .then(() => op.apply(runtime, m.args ?? []))
      .then(
        (value): ShimReply => ({ value: value ?? null }),
        (error): ShimReply => ({
          error:
            error instanceof Error
              ? error.message || error.stack || String(error)
              : String(error),
        }),
      );
  });
}

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PageRuntime } from "../page-runtime";
import type { ShimFrame, ShimTransport } from "../shim";

// Test stand-in for the content-script transport: a BiDi sandbox is the same
// Xray-isolated world shape a Firefox content script gets.
const REPO = resolve(__dirname, "../../../../../..");
const SANDBOX = "bsk-shim";

async function lib(name: string) {
  return import(new URL(`../../../../../../scripts/firefox/lib/${name}`, import.meta.url).href);
}

/** Bundles an entry (TS source text resolved from this directory) the way a content script ships. */
export async function bundleEntry(contents: string): Promise<string> {
  const { readdirSync } = await import("node:fs");
  const pnpm = join(REPO, "node_modules/.pnpm");
  const esbuildDir = readdirSync(pnpm).find((d) => d.startsWith("esbuild@"))!;
  const dapiDir = readdirSync(pnpm).find((d) => d.startsWith("dom-accessibility-api@"))!;
  const esbuild = await import(join(pnpm, esbuildDir, "node_modules/esbuild/lib/main.js"));
  const out = await esbuild.build({
    stdin: { contents, resolveDir: __dirname, loader: "ts" },
    bundle: true,
    write: false,
    format: "iife",
    target: "firefox140",
    nodePaths: [join(pnpm, dapiDir, "node_modules")],
  });
  return out.outputFiles[0].text as string;
}

export function bundlePageRuntime(): Promise<string> {
  const runtime = JSON.stringify(resolve(__dirname, "../page-runtime.ts"));
  return bundleEntry(
    `import { installPageRuntime } from ${runtime}; import { evalCompile } from "./eval-compile";
     installPageRuntime({ compile: evalCompile });`,
  );
}

type Remote = { type: string; value?: unknown };

export interface FirefoxSession {
  bidi: {
    send<T = Record<string, unknown>>(method: string, params?: object): Promise<T>;
  };
  context: string;
  transport: ShimTransport;
  close(): Promise<void>;
}

export async function withFirefox<T>(
  firefoxPath: string,
  run: (session: FirefoxSession) => Promise<T>,
): Promise<T> {
  const ff = await lib("firefox.mjs");
  const { BidiClient, waitBidiServerInfo } = await lib("bidi.mjs");
  const root = await mkdtemp(join(tmpdir(), "bsk-v13-ff-"));
  const profile = ff.createProfile(root, "shim");
  const proc = ff.launch({
    firefoxPath,
    args: [...ff.buildArgs({ profile, enhanced: true }), "--headless"],
  });
  const bundle = await bundlePageRuntime();
  let client: InstanceType<typeof BidiClient> | undefined;
  try {
    const info = await waitBidiServerInfo(profile, {
      timeoutMs: 30_000,
      startedAt: proc.startedAt,
    });
    client = await BidiClient.connect(info.url);
    await client.newSession();
    const bidi = client as FirefoxSession["bidi"];
    const { context } = await bidi.send<{ context: string }>("browsingContext.create", {
      type: "tab",
    });
    await bidi.send("browsingContext.setViewport", {
      context,
      viewport: { width: 1280, height: 800 },
      devicePixelRatio: 1,
    });

    const callIn = async (ctx: string, fn: string, args: Remote[] = []) => {
      const reply = await bidi.send<{
        type: string;
        result?: Remote;
        exceptionDetails?: { text: string };
      }>("script.callFunction", {
        functionDeclaration: fn,
        target: { context: ctx, sandbox: SANDBOX },
        arguments: args,
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (reply.type === "exception") throw new Error(reply.exceptionDetails?.text ?? "exception");
      return reply.result!;
    };
    const install = (ctx: string) => callIn(ctx, `function() { ${bundle} }`);
    const invoke = async (ctx: string, op: string, args: unknown[]) => {
      const fn = `function(op, args) {
        if (!globalThis.__bskShim) return "__missing__";
        return Promise.resolve(globalThis.__bskShim[op](...JSON.parse(args)))
          .then((r) => JSON.stringify(r === undefined ? null : r));
      }`;
      const params: Remote[] = [
        { type: "string", value: op },
        { type: "string", value: JSON.stringify(args) },
      ];
      let result = await callIn(ctx, fn, params);
      if (result.value === "__missing__") {
        await install(ctx);
        result = await callIn(ctx, fn, params);
      }
      const parsed = JSON.parse(String(result.value));
      return parsed === null ? undefined : parsed;
    };

    const transport: ShimTransport = {
      async frames() {
        type Node = { context: string; url: string; children?: Node[] | null };
        const { contexts } = await bidi.send<{ contexts: Node[] }>("browsingContext.getTree", {
          root: context,
        });
        const out: ShimFrame[] = [];
        const visit = async (node: Node, parent?: string, childIndex?: number) => {
          out.push({ frameId: node.context, parentFrameId: parent, childIndex, url: node.url });
          if (!node.children?.length) return;
          const windows = await callIn(
            node.context,
            "function() { return Array.from({ length: window.frames.length }, (_, i) => window.frames[i]); }",
          );
          const order = ((windows.value as Remote[]) ?? []).map(
            (w) => (w.value as { context?: string } | undefined)?.context,
          );
          for (const child of node.children) {
            const index = order.indexOf(child.context);
            await visit(child, node.context, index < 0 ? undefined : index);
          }
        };
        for (const top of contexts) await visit(top);
        return out;
      },
      call: ((frameId: string, op: keyof PageRuntime, args: unknown[]) =>
        invoke(frameId, op, args)) as ShimTransport["call"],
    };
    return await run({ bidi, context, transport, close: async () => {} });
  } finally {
    const pid = (await ff.profileLockPid(profile)).pid ?? proc.pid;
    await client?.send("browser.close", {}).catch(() => undefined);
    client?.close();
    if (!(await ff.waitExit(pid, 10_000)).exited) ff.forceKill(pid);
  }
}

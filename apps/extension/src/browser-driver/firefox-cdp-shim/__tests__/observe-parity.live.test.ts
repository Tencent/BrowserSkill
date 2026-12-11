// @vitest-environment node
// Opt-in: BSK_CLICK_CHROME=<chrome> and/or BSK_FIREFOX=<firefox> [BSK_V13_OUT=<dir>] [BSK_V13_PUBLIC=1]
// Run Chrome first: it records the reference and the page-code registry the Firefox stages use.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import { handleObserve } from "@/tools/observation";
import type { CdpRunner } from "@/tools/shared";
import type { ShimStats } from "../shim";
import { type CallRecord, chromeRunner, type Send } from "./chrome-reference";
import type { PageCodeSource } from "./extension-transport";
import { observeTargets, startFixtureServer } from "./fixtures";

const OUT = process.env.BSK_V13_OUT ?? "/tmp/bsk-v13";
const VIEWPORT = { width: 1280, height: 800 };
const SOURCES_FILE = join(OUT, "page-code-sources.json");
/** Fixtures that hydrate after load (e.g. eval generated-form) need the same settle on both sides. */
const SETTLE_MS = 500;

async function observeWith(cdp: CdpRunner, url: string): Promise<string> {
  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [] }),
      remove: async () => {},
      ensureActiveTab: async () => 4,
    },
  });
  const ctx = await manager.start("v13");
  const tab = { id: 4, windowId: 100, active: true, url } as chrome.tabs.Tab;
  const tabsApi = { get: async () => tab, query: async () => [tab] };
  const result = await handleObserve(
    manager,
    { session_id: ctx.sessionId },
    { cdp, tabsApi, conditionalSurfaceProbe: false },
  );
  if (!("text" in result)) throw new Error(`observe failed: ${JSON.stringify(result)}`);
  return result.text;
}

function sourcesOf(log: CallRecord[]): PageCodeSource[] {
  return log.flatMap((r): PageCodeSource[] => {
    const p = r.params as { functionDeclaration?: string; expression?: string } | undefined;
    if (r.method === "Runtime.callFunctionOn" && p?.functionDeclaration)
      return [{ kind: "function" as const, source: p.functionDeclaration }];
    if (r.method === "Runtime.evaluate" && p?.expression)
      return [{ kind: "expression" as const, source: p.expression }];
    return [];
  });
}

async function runFirefoxStage(
  stage: string,
  targets: { name: string; url: string }[],
  open: (url: string) => Promise<unknown>,
  runner: () => { runner: CdpRunner; stats: ShimStats },
) {
  const failures: string[] = [];
  const summary: Record<string, unknown> = {};
  const unsupported: Record<string, number> = {};
  const sources = new Set<string>();
  for (const { name, url } of targets) {
    const opened = await open(url);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const { runner: shim, stats } = runner();
    const trace: unknown[] = [];
    const cdp: CdpRunner = {
      ...shim,
      sendToTarget: (target: { tabId: number }, method: string, params?: object) =>
        cdp.send(target.tabId, method, params),
      async send(target, method, params) {
        const at = Date.now();
        try {
          const result = await shim.send(target, method, params);
          trace.push({ at, ms: Date.now() - at, method, params, result });
          return result;
        } catch (error) {
          trace.push({ at, ms: Date.now() - at, method, params, error: String(error) });
          throw error;
        }
      },
    } as CdpRunner;
    const started = Date.now();
    try {
      await writeFile(join(OUT, `${stage}-${name}.txt`), await observeWith(cdp, url));
    } catch (error) {
      failures.push(`${name}: ${(error as Error).stack ?? error}`);
      await writeFile(join(OUT, `${stage}-${name}.txt`), `ERROR ${(error as Error).stack}`);
    } finally {
      const brief = (v: unknown) => JSON.stringify(v)?.slice(0, 1500);
      await writeFile(
        join(OUT, `${stage}-${name}.trace.txt`),
        trace
          .map((t) => {
            const { at, ms, method, params, ...rest } = t as Record<string, unknown>;
            return `${(at as number) - started}+${ms} ${method} ${brief(params)} => ${brief(rest)}`;
          })
          .join("\n"),
      );
    }
    summary[name] = { ms: Date.now() - started, opened };
    for (const [k, v] of stats.unsupported) unsupported[k] = (unsupported[k] ?? 0) + v;
    for (const k of stats.sources.keys()) sources.add(k);
  }
  await writeFile(
    join(OUT, `${stage}-stats.json`),
    JSON.stringify({ summary, unsupported, sources: [...sources] }, null, 1),
  );
  return failures;
}

describe.skipIf(!process.env.BSK_CLICK_CHROME)("V13 observe parity: Chrome reference", () => {
  it("records the Chrome reference", async () => {
    const { withChrome } = await import(
      new URL(
        "../../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href
    );
    const { origin, server } = await startFixtureServer();
    const targets = await observeTargets(origin);
    await mkdir(OUT, { recursive: true });
    const sources = new Map<string, PageCodeSource>();
    try {
      await withChrome(
        {
          executable: process.env.BSK_CLICK_CHROME,
          deviceScale: 1,
          zoom: 1,
          startupTimeout: 30_000,
        },
        async (send: Send) => {
          const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
            url: "about:blank",
          });
          const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          await send("Page.enable", {}, sessionId);
          await send(
            "Emulation.setDeviceMetricsOverride",
            { ...VIEWPORT, deviceScaleFactor: 1, mobile: false },
            sessionId,
          );
          for (const { name, url } of targets) {
            await send("Page.navigate", { url }, sessionId);
            // Busy public sites may never reach "complete"; observe whatever loaded by then.
            for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
              const r = await send<{ result: { value: string } }>(
                "Runtime.evaluate",
                { expression: "document.readyState", returnByValue: true },
                sessionId,
              ).catch(() => undefined);
              if (r?.result.value === "complete") break;
              await new Promise((done) => setTimeout(done, 200));
            }
            await new Promise((r) => setTimeout(r, SETTLE_MS));
            const log: CallRecord[] = [];
            const text = await observeWith(chromeRunner(send, sessionId, log), url);
            for (const s of sourcesOf(log)) sources.set(`${s.kind}:${s.source}`, s);
            await writeFile(join(OUT, `chrome-${name}.txt`), text);
            await writeFile(join(OUT, `chrome-${name}.calls.json`), JSON.stringify(log, null, 1));
          }
        },
      );
    } finally {
      server.close();
    }
    await writeFile(SOURCES_FILE, JSON.stringify([...sources.values()], null, 1));
  }, 300_000);
});

describe.skipIf(!process.env.BSK_FIREFOX)("V13a observe: shim over a BiDi sandbox", () => {
  it("observes every target", async () => {
    const { withFirefox } = await import("./bidi-transport");
    const { createFirefoxCdpShim } = await import("../shim");
    const { origin, server } = await startFixtureServer();
    const targets = await observeTargets(origin);
    await mkdir(OUT, { recursive: true });
    let failures: string[] = [];
    try {
      await withFirefox(process.env.BSK_FIREFOX!, async ({ bidi, context, transport }) => {
        failures = await runFirefoxStage(
          "firefox",
          targets,
          (url) => bidi.send("browsingContext.navigate", { context, url, wait: "complete" }),
          () => createFirefoxCdpShim(transport, 4),
        );
      });
    } finally {
      server.close();
    }
    expect(failures, failures.join("\n\n")).toEqual([]);
  }, 300_000);
});

describe.skipIf(!process.env.BSK_FIREFOX || !existsSync(SOURCES_FILE))(
  "V13b observe: pure extension mode (content script + registry, no Remote Agent)",
  () => {
    it("observes every target", async () => {
      const { withFirefoxExtension } = await import("./extension-transport");
      const { createFirefoxCdpShim } = await import("../shim");
      const sources = JSON.parse(await readFile(SOURCES_FILE, "utf8")) as PageCodeSource[];
      const { origin, server } = await startFixtureServer();
      const targets = await observeTargets(origin);
      let failures: string[] = [];
      try {
        await withFirefoxExtension(
          process.env.BSK_FIREFOX!,
          sources,
          VIEWPORT,
          async ({ open, transport }) => {
            failures = await runFirefoxStage("ext", targets, open, () =>
              createFirefoxCdpShim(transport, 4),
            );
          },
        );
      } finally {
        server.close();
      }
      expect(failures, failures.join("\n\n")).toEqual([]);
    }, 300_000);
  },
);

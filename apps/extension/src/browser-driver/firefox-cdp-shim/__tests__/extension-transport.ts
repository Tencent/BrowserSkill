import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PageCodeKind } from "../page-runtime";
import { pageCodeKey, type ShimReply } from "../protocol";
import type { ShimFrame, ShimTransport } from "../shim";
import { bundleEntry } from "./bidi-transport";

// Pure extension mode: no Remote Agent. Node drives the M0 probe extension over its WebSocket;
// page work happens in a real isolated-world content script reached with tabs.sendMessage.

export interface PageCodeSource {
  kind: PageCodeKind;
  source: string;
}

async function lib(name: string) {
  return import(new URL(`../../../../../../scripts/firefox/lib/${name}`, import.meta.url).href);
}

/**
 * Build-time registry stand-in: each recorded page-code string becomes bundled code, not eval.
 * `adaptDynamic` recognizes the click-overlay expression, whose coordinates change on every call.
 */
export function contentScriptEntry(sources: PageCodeSource[], adaptDynamic = false): string {
  const entries = sources.map(({ kind, source }) => {
    const fn = kind === "function" ? `(${source})` : `function () { return (${source}); }`;
    return `[${JSON.stringify(pageCodeKey(kind, source))}, ${fn}]`;
  });
  const entry = JSON.stringify(resolve(__dirname, "../content-script.ts"));
  const adapt = adaptDynamic
    ? `, (source, kind) => {
        if (kind !== "expression" || !source.includes('return "absent"')) return undefined;
        const selector = source.match(/document\\.querySelector\\(("(?:\\\\.|[^"\\\\])*")\\)/);
        const point = source.match(/document\\.elementFromPoint\\(([-+\\d.]+),([-+\\d.]+)\\)/);
        if (!selector || !point) return undefined;
        const sel = JSON.parse(selector[1]);
        const x = Number(point[1]);
        const y = Number(point[2]);
        return () => {
          const host = document.querySelector(sel);
          if (!host) return "absent";
          return document.elementFromPoint(x, y)?.closest(sel) ? "covered" : "clear";
        };
      }`
    : "";
  return `import { startContentScript } from ${entry};\nstartContentScript(new Map([\n${entries.join(",\n")}\n])${adapt});`;
}

type Hub = { call<T = unknown>(path: string, ...args: unknown[]): Promise<T> };

export interface ExtensionSession {
  hub: Hub;
  tabId: number;
  transport: ShimTransport;
  /** Navigate, wait for load, inject the content script into every frame. Returns injected frame ids. */
  open(url: string): Promise<number[]>;
}

export async function withFirefoxExtension<T>(
  firefoxPath: string,
  sources: PageCodeSource[],
  viewport: { width: number; height: number },
  run: (session: ExtensionSession) => Promise<T>,
  adaptDynamic = false,
): Promise<T> {
  const { createContext } = await lib("harness.mjs");
  const { readAppInfo } = await lib("firefox.mjs");
  const { startServer } = await lib("server.mjs");
  const outDir = await mkdtemp(join(tmpdir(), "bsk-v13b-"));
  const server = await startServer();
  const ctx = createContext({
    firefoxPath,
    appInfo: await readAppInfo(firefoxPath),
    outDir,
    server,
    options: {},
    log: () => {},
  });
  const env = { ...process.env };
  try {
    const probe = ctx.newProbe();
    await writeFile(
      join(probe.dir, "content.js"),
      await bundleEntry(contentScriptEntry(sources, adaptDynamic)),
    );
    process.env.MOZ_HEADLESS = "1";
    process.env.MOZ_HEADLESS_WIDTH = String(viewport.width);
    process.env.MOZ_HEADLESS_HEIGHT = String(viewport.height);
    // Match headless Chrome's en-US so sites that localize (example.com reorders by language)
    // serve both browsers the same document.
    const browser = await ctx.launch({
      profile: ctx.profile("v13b", {
        "intl.accept_languages": "en-US, en",
        "intl.locale.requested": "en-US",
      }),
    });
    await browser.installProbe(probe);
    const hub = probe.hub as Hub;
    const tab = await hub.call<{ id: number; windowId: number }>("tabs.create", {
      url: "about:blank",
      active: true,
    });
    const tabId = tab.id;

    const call: ShimTransport["call"] = (async (frameId: string, op: string, args: unknown[]) => {
      const send = () =>
        hub.call<ShimReply>(
          "tabs.sendMessage",
          tabId,
          { bskShim: 1, op, args },
          { frameId: Number(frameId) },
        );
      let reply: ShimReply;
      try {
        reply = await send();
      } catch (error) {
        // Frames created after the last injection (lazy iframes) have no listener yet.
        if (!/Receiving end does not exist/.test(String(error))) throw error;
        await hub.call("scripting.executeScript", {
          target: { tabId, frameIds: [Number(frameId)] },
          files: ["content.js"],
        });
        reply = await send();
      }
      if ("error" in reply) throw new Error(reply.error);
      return reply.value === null ? undefined : reply.value;
    }) as ShimTransport["call"];

    const transport: ShimTransport = {
      async frames() {
        type Nav = { frameId: number; parentFrameId: number; url: string };
        const all = await hub.call<Nav[]>("webNavigation.getAllFrames", { tabId });
        const children = new Map<number, Nav[]>();
        for (const frame of all) {
          const list = children.get(frame.parentFrameId) ?? [];
          list.push(frame);
          children.set(frame.parentFrameId, list);
        }
        const out: ShimFrame[] = [];
        const visit = async (frame: Nav, childIndex?: number) => {
          out.push({
            frameId: String(frame.frameId),
            ...(frame.parentFrameId >= 0 ? { parentFrameId: String(frame.parentFrameId) } : {}),
            ...(childIndex !== undefined ? { childIndex } : {}),
            url: frame.url,
          });
          const kids = children.get(frame.frameId) ?? [];
          if (!kids.length) return;
          const ids = ((await call(String(frame.frameId), "childFrameIds", [])) ?? []) as (
            | string
            | null
          )[];
          const ordered = kids
            .map((kid) => ({ kid, index: ids.indexOf(String(kid.frameId)) }))
            .sort((a, b) => (a.index < 0 ? 1e9 : a.index) - (b.index < 0 ? 1e9 : b.index));
          for (const { kid, index } of ordered) await visit(kid, index < 0 ? undefined : index);
        };
        const top = all.find((frame) => frame.parentFrameId < 0);
        if (top) await visit(top);
        return out;
      },
      call,
    };

    let sized = false;
    const open = async (url: string) => {
      type Info = { url: string; readyState: string; startedAt: number };
      const info = () => call("0", "documentInfo", []) as Promise<Info>;
      const inject = (allFrames = true) =>
        hub.call<{ frameId: number; error?: unknown }[]>("scripting.executeScript", {
          target: allFrames ? { tabId, allFrames } : { tabId, frameIds: [0] },
          files: ["content.js"],
        });
      const previous = await info().then(
        (i) => i.startedAt,
        () => undefined,
      );
      await hub.call("tabs.update", tabId, { url });
      // tabs.get flips to the new URL while the old document still says "complete", so ask the
      // document itself. Busy public sites may never reach "complete"; take what loaded by then.
      let current: Info | undefined;
      for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
        current =
          (await inject(false)
            .then(info)
            .catch(() => undefined)) ?? current;
        if (current && current.startedAt !== previous && current.readyState === "complete") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!current || current.startedAt === previous)
        throw new Error(`navigation to ${url} not observed`);
      const injected = await inject();
      if (!sized) {
        sized = true;
        const m = (await call("0", "layoutMetrics", [])) as { vvWidth: number; vvHeight: number };
        const win = await hub.call<{ width: number; height: number }>("windows.get", tab.windowId);
        await hub.call("windows.update", tab.windowId, {
          width: win.width + viewport.width - Math.round(m.vvWidth),
          height: win.height + viewport.height - Math.round(m.vvHeight),
        });
        await new Promise((r) => setTimeout(r, 300));
      }
      return injected.filter((r) => !r.error).map((r) => r.frameId);
    };
    return await run({ hub, tabId, transport, open });
  } finally {
    Object.assign(process.env, env);
    for (const key of ["MOZ_HEADLESS", "MOZ_HEADLESS_WIDTH", "MOZ_HEADLESS_HEIGHT"])
      if (!(key in env)) delete process.env[key];
    await ctx.cleanup();
    // Upgraded probe sockets are not tracked by closeAllConnections; do not wait on them.
    await Promise.race([server.close(), new Promise((r) => setTimeout(r, 2000))]);
  }
}

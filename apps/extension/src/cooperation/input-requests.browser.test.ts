// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type CdpDebuggerApi, ChromiumCdp } from "@/browser-driver/chromium-cdp";
import { SessionManager } from "@/session-manager/manager";
import { handleClick, handleFill } from "@/tools/interaction";
import { handleNavigate } from "@/tools/navigation";
import { collectCooperationFrames } from "./browser-bridge";
import { CooperationController } from "./controller";
import { COOPERATION_ARM, COOPERATION_READ, COOPERATION_RESUME } from "./types";

// biome-ignore lint/suspicious/noExplicitAny: untyped CDP and extension replies
type Any = any;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const load = (path: string) =>
  `fetch('${path}').then(r=>r.json()).then(v=>{out.innerHTML=v.map(x=>'<li>'+x+'</li>').join('')})`;
const pages: Record<string, string> = {
  search: `<h1>Orders</h1><button id="go" onclick="${load("/api?d=800")}">Search</button><ul id="out"></ul>`,
  link: `<h1>Projects</h1><a id="go" href="/list">Issues</a>`,
  "slow-link": `<h1>Projects</h1><a id="go" href="/list?d=2500">Issues</a>`,
  list: `<h1>Issues</h1><ul id="out"></ul><script>${load("/api?d=800")}</script>`,
  filter: `<label>User <input id="go" oninput="${load("/api?d=300")}"></label><ul id="out"></ul>`,
  idle: `<h1>Dashboard</h1>`,
  held: `<h1>Dashboard</h1><button id="go" onclick="fetch('/api?d=20000');s.textContent='Saved'">Save</button><p id="s"></p>`,
  polling: `<h1>Dashboard</h1><button id="go" onclick="s.textContent='Saved'">Save</button><p id="s"></p><script>setInterval(()=>fetch('/api?d=500'),200)</script>`,
};

/**
 * The shipped content script reports page state here. Reading it over CDP instead
 * would stall during a navigation and hide what a sync really returns.
 */
describe.skipIf(!process.env.BSK_TEST_CHROME)("sync after an action that loads content", () => {
  let origin: string;
  let run: (name: string, body: (page: Page) => Promise<void>) => Promise<void>;
  let finish = () => {};
  let closed: Promise<void> | undefined;
  let directory: string;
  const responses = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const name = url.pathname.slice(1);
    responses.add(response);
    setTimeout(
      () => {
        response.setHeader("Content-Type", name === "api" ? "application/json" : "text/html");
        response.end(
          name === "api"
            ? '["Alice Adams"]'
            : `<!doctype html><title>${name}</title><main>${pages[name] ?? ""}</main>`,
        );
      },
      Number(url.searchParams.get("d") ?? 0),
    );
  });
  interface Page {
    /** Reads the page the way `bsk sync` does, including its retry after a navigation. */
    sync(): Promise<{ text: string; ms: number }>;
    act(method: "click" | "fill" | "navigate", params?: object): Promise<void>;
  }

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "bsk-input-requests-"));
    const script = "content-scripts/cooperation.js";
    await mkdir(path.join(directory, "content-scripts"));
    await writeFile(
      path.join(directory, script),
      await readFile(path.resolve("dist/chrome-mv3", script), "utf8"),
    );
    const matches = ["http://127.0.0.1/*"];
    await writeFile(
      path.join(directory, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Input requests regression",
        version: "1.0",
        background: { service_worker: "input-requests-worker.js" },
        permissions: ["tabs", "webNavigation", "scripting"],
        host_permissions: matches,
        content_scripts: [{ matches, js: [script], run_at: "document_start", all_frames: true }],
      }),
    );
    await writeFile(
      path.join(directory, "input-requests-worker.js"),
      "chrome.runtime.onMessage.addListener(() => {}); globalThis.ready = true;",
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { withChrome } = await import(
      new URL(
        "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href
    );
    let onEvent: (event: Any) => void = () => {};
    await new Promise<void>((ready, failed) => {
      closed = withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: directory,
          extensionViaCdp: true,
          deviceScale: 1,
          zoom: 1,
          extraArgs: ["--no-proxy-server"],
          onEvent: (event: Any) => onEvent(event),
        },
        async (send: Any) => {
          const worker: Any = await vi.waitFor(
            async () => {
              const { targetInfos } = await send("Target.getTargets");
              const found = targetInfos.find((target: Any) =>
                target.url.endsWith("/input-requests-worker.js"),
              );
              if (!found) throw new Error("The extension worker did not start");
              return found;
            },
            { timeout: 10_000 },
          );
          const attach = async (targetId: string) =>
            (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
          const workerSession = await attach(worker.targetId);
          const extension = async (expression: string) => {
            const reply = await send(
              "Runtime.evaluate",
              { expression, returnByValue: true, awaitPromise: true },
              workerSession,
            );
            if (reply.exceptionDetails)
              throw new Error(reply.exceptionDetails.exception?.description ?? "worker failed");
            return reply.result.value;
          };
          await vi.waitFor(async () => expect(await extension("globalThis.ready")).toBe(true), {
            timeout: 10_000,
          });
          const call =
            (name: string) =>
            (...args: unknown[]) =>
              extension(`chrome.${name}(${args.map((arg) => JSON.stringify(arg)).join(",")})`);
          const tabsApi: Any = {
            get: call("tabs.get"),
            query: call("tabs.query"),
            sendMessage: call("tabs.sendMessage"),
          };
          vi.stubGlobal("chrome", {
            webNavigation: { getAllFrames: call("webNavigation.getAllFrames") },
            scripting: { executeScript: call("scripting.executeScript") },
            tabs: tabsApi,
          });
          run = async (name, body) => {
            const url = name === "about:blank" ? name : `${origin}/${name}`;
            const targets = async (): Promise<Any[]> =>
              (await send("Target.getTargets")).targetInfos;
            const existing = new Set((await targets()).map((info) => info.targetId));
            const tab = await call("tabs.create")({ url });
            await expect
              .poll(async () => (await tabsApi.get(tab.id)).status, { timeout: 10_000 })
              .toBe("complete");
            const target = (await targets()).find(
              (info) => info.type === "page" && !existing.has(info.targetId),
            );
            // The Agent Window normally stays behind the user's own windows.
            const cover = await call("tabs.create")({ url: "about:blank", active: true });
            const listeners = new Set<Any>();
            let session = "";
            const api = {
              attach: async () => {
                session = await attach(target.targetId);
              },
              detach: async () => {
                await send("Target.detachFromTarget", { sessionId: session });
              },
              sendCommand: (_source: unknown, method: string, params?: object) =>
                send(method, params, session),
              onEvent: {
                addListener: (listener: Any) => listeners.add(listener),
                removeListener: (listener: Any) => listeners.delete(listener),
              },
              onDetach: { addListener() {}, removeListener() {} },
            } as unknown as CdpDebuggerApi;
            onEvent = (event) => {
              if (event.sessionId !== session) return;
              for (const listener of [...listeners])
                listener({ tabId: tab.id }, event.method, event.params);
            };
            const sessions = new SessionManager({
              agentWindow: {
                create: async () => ({ windowId: tab.windowId, initialTabIds: [tab.id] }),
                remove: async () => {},
                ensureActiveTab: async () => tab.id,
              },
            });
            await sessions.start("s");
            const controller = new CooperationController({
              sessions,
              readFrames: (id, input, lease, repairs) =>
                collectCooperationFrames(
                  id,
                  input ? COOPERATION_ARM : COOPERATION_READ,
                  lease,
                  input,
                  repairs,
                ),
              resumeFrames: async (id, lease, repairs) => {
                await collectCooperationFrames(id, COOPERATION_RESUME, lease, undefined, repairs);
              },
              changed: () => {},
            });
            const cdp = new ChromiumCdp(api, {
              onDocumentChanged: (id) => {
                sessions.invalidateTabRefs(id);
                controller.invalidate(id);
              },
            });
            const signal = new AbortController().signal;
            const scope = { session_id: "s", tab_id: tab.id };
            await controller.run(
              { id: "start", method: "tool.session_start", params: scope } as Any,
              cdp,
              signal,
              async () => ({}),
            );
            let context: string | undefined;
            const command = (action: string) =>
              controller.command(
                { ...scope, action, control_policy: "auto" } as Any,
                cdp,
                signal,
              ) as Promise<Any>;
            const handlers: Any = {
              click: handleClick,
              fill: handleFill,
              navigate: handleNavigate,
            };
            try {
              await body({
                async sync() {
                  const start = Date.now();
                  let reply = await command("sync");
                  for (let retry = 0; reply.code && retry < 2; retry++) {
                    await command("wait");
                    reply = await command("sync");
                  }
                  expect(reply.code, reply.message).toBeUndefined();
                  context = reply.context_id;
                  return { text: reply.observation?.text ?? "", ms: Date.now() - start };
                },
                async act(name, params = { selector: "#go" }) {
                  const request: Any = {
                    id: crypto.randomUUID(),
                    method: `tool.${name}`,
                    params: { ...scope, context_id: context, ...params },
                  };
                  const reply: Any = await controller.run(
                    request,
                    cdp,
                    signal,
                    (runner, opSignal) =>
                      handlers[name](sessions, request.params, {
                        cdp: runner,
                        tabsApi,
                        signal: opSignal,
                      }),
                  );
                  expect(reply.code, reply.message).toBeUndefined();
                  // The dispatcher watches for popups for 100 ms after a click.
                  if (name === "click") await sleep(100);
                },
              });
            } finally {
              controller.releaseTab(tab.id);
              await cdp.dispose?.();
              await call("tabs.remove")([cover.id, tab.id]);
            }
          };
          ready();
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      );
      closed!.catch(failed);
    });
  }, 60_000);

  afterAll(async () => {
    finish();
    await closed;
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    ["a click that fetches", "search", "click", undefined],
    ["a link to a page that fetches", "link", "click", undefined],
    ["a slow link to a page that fetches", "slow-link", "click", undefined],
    ["filling a field that fetches", "filter", "fill", { selector: "#go", value: "Ali" }],
    ["opening a page that fetches", "idle", "navigate", { url: "/list" }],
  ] as const)(
    "returns the loaded content after %s",
    async (_title, name, action, params) => {
      await run(name, async (page) => {
        await page.sync();
        await page.act(
          action,
          params && "url" in params ? { url: `${origin}${params.url}` } : params,
        );
        expect((await page.sync()).text).toContain("Alice Adams");
      });
    },
    30_000,
  );

  it("returns the loaded content after opening a page in the blank task tab", async () => {
    await run("about:blank", async (page) => {
      await page.act("navigate", { url: `${origin}/list` });
      expect((await page.sync()).text).toContain("Alice Adams");
    });
  }, 30_000);

  it.each([
    "polling",
    "held",
  ])("still returns the page when requests never stop on the %s page", async (name) => {
    await run(name, async (page) => {
      await page.sync();
      for (let round = 0; round < 2; round++) {
        await page.act("click");
        expect((await page.sync()).text).toContain("Saved");
      }
    });
  }, 30_000);
});

// @vitest-environment node
// Real CLI, MCP stdio server, daemon, and extension; all browser/profile/runtime state is isolated.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { attachVideoBackground, type BrowserSend } from "../video/browser-fixture";

const defaultCli = fileURLToPath(
  new URL(
    `../../../../target/debug/bsk${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);

it
  .skipIf(!process.env.BSK_TEST_CHROME)
  .each(
    (["strict", "target"] as const).flatMap((policy) =>
      (["click", "press", "drag", "fill", "select"] as const).map((action) => ({ policy, action })),
    ),
  )(
  "$policy policy settles cancelled screenshots before sync and preserves navigating $action receipts",
  async ({ policy, action }) => {
    // Keep the daemon's Unix socket path below macOS's length limit.
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-coop-"));
    const executable = path.resolve(process.env.BSK_TEST_CLI ?? defaultCli);
    const fixtureHome = path.join(directory, "user");
    const env = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      KIMI_CODE_HOME: path.join(fixtureHome, ".kimi-code"),
      HERMES_HOME: path.join(fixtureHome, ".hermes"),
      DSH_HOME: path.join(fixtureHome, ".dsh"),
      CLAUDE_CONFIG_DIR: path.join(fixtureHome, ".claude"),
      CODEX_HOME: path.join(fixtureHome, ".codex"),
      BSK_HOME: path.join(directory, "state"),
      BSK_AUTO_START: "0",
      BSK_AUTO_UPDATE: "off",
    };
    for (const key of [
      "BSK_SESSION",
      "BSK_SCOPE",
      "CLAUDE_CODE_AGENT_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CURSOR_TRACE_ID",
      "DSH_SESSION_ID",
    ]) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
    const daemon = spawn(executable, ["daemon", "start", "--foreground", "--port", "0"], {
      env,
      stdio: "ignore",
    });
    let arrivals = 0;
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      if (request.url?.startsWith("/done")) {
        arrivals++;
        response.end("<!doctype html><h1>Navigation completed</h1>");
      } else {
        response.end(`<!doctype html><h1>Settlement regression</h1><a href="/done">Continue</a>
          <form id="form" action="/done">
            <input aria-label="Search" name="q" value="test" onchange="if(this.value==='submitted')setTimeout(()=>this.form.requestSubmit(),100)">
            <select aria-label="Category" name="category" onchange="this.form.requestSubmit()"><option value="a">A</option><option value="b">B</option></select>
            <button>Submit</button>
          </form>
          <div id="drag" role="button" style="width:240px;height:60px;user-select:none"
            onpointerdown="this.startX=event.clientX;this.setPointerCapture(event.pointerId)"
            onpointerup="if(event.clientX-this.startX>20)document.querySelector('form').requestSubmit()">Drag to submit</div>`);
      }
    });
    const cli = async (...args: string[]) => {
      const result = await promisify(execFile)(executable, [...args, "--json"], {
        env,
        timeout: 20000,
      });
      return JSON.parse(result.stdout);
    };
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      let port = 0;
      await expect
        .poll(
          async () => {
            try {
              port = JSON.parse(
                await readFile(path.join(env.BSK_HOME, "daemon.json"), "utf8"),
              ).ws_port;
              return port;
            } catch {
              return 0;
            }
          },
          { timeout: 15000 },
        )
        .toBeGreaterThan(0);
      const { copyPairingExtension, pairLocalBrowser } = await import(
        new URL("../../../../evals/browser/local-pairing.mjs", import.meta.url).href
      );
      const distPath = fileURLToPath(new URL("../../dist/chrome-mv3", import.meta.url));
      const extension = await copyPairingExtension(
        distPath,
        path.join(directory, "extension"),
        port,
      );
      const manifestPath = path.join(extension, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.name = "BrowserSkill cooperation settlement regression";
      await writeFile(manifestPath, JSON.stringify(manifest));
      const { withChrome } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );
      const { createMcpRegressionClient } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/cooperation/mcp-client.mjs",
          import.meta.url,
        ).href
      );
      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: extension,
          extensionViaCdp: process.env.BSK_TEST_LOAD_CDP === "1",
          deviceScale: 1,
          zoom: 1,
        },
        async (send: BrowserSend) => {
          const worker = await attachVideoBackground(send, manifest.name);
          await pairLocalBrowser(send, { executable, env, worker });
          await expect
            .poll(async () => (await cli("browsers")).length, { timeout: 15000 })
            .toBeGreaterThan(0);
          const evaluate = async <T>(expression: string) => {
            const reply = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              { expression, returnByValue: true, awaitPromise: true },
              worker.sessionId,
            );
            expect(reply.exceptionDetails).toBeUndefined();
            return reply.result.value;
          };
          const mcp = await createMcpRegressionClient(executable, env);
          let session: string | undefined;
          try {
            session = (await mcp.run("bsk_session", { action: "start" })).session_id;
            await mcp.run("bsk_page", { action: "navigate", session, url });
            // Only this fixture holds one Chrome reply. The installed extension,
            // dispatcher, daemon cancellation, and MCP stdio server remain real.
            await evaluate(`(() => {
              const original = chrome.debugger.sendCommand.bind(chrome.debugger);
              const committed = new Promise(resolve => {
                const onCommitted = details => {
                  if (details.frameId !== 0 || new URL(details.url).pathname !== '/done') return;
                  chrome.webNavigation.onCommitted.removeListener(onCommitted);
                  resolve();
                };
                chrome.webNavigation.onCommitted.addListener(onCommitted);
              });
              globalThis.holdNextShot = true;
              chrome.debugger.sendCommand = async (target, method, params) => {
                if (method === 'Page.captureScreenshot' && globalThis.holdNextShot) {
                  globalThis.holdNextShot = false;
                  return new Promise(resolve => { globalThis.finishHeldShot = () => resolve({data: ''}); });
                }
                const result = await original(target, method, params);
                const value = result?.result?.value;
                // Hold only a completed input/verification reply until navigation commits.
                if ((method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Enter') ||
                    (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') ||
                    (method === 'Runtime.callFunctionOn' && (value?.selected_values || (value?.connected && (value?.matches || typeof value?.valueLength === 'number')))))
                  await committed;
                return result;
              };
            })()`);
            const heldShot = mcp.startCall("bsk_inspect", { action: "screenshot", session });
            void heldShot.promise.catch(() => {});
            await expect
              .poll(() => evaluate("typeof globalThis.finishHeldShot === 'function'"), {
                timeout: 10000,
              })
              .toBe(true);
            const syncing = mcp.run("bsk_session", {
              action: "sync",
              session,
              policy,
              settle: true,
            });
            mcp.cancel(heldShot.requestId);
            const synced = await syncing;
            expect(synced.context_id).toEqual(expect.any(String));
            expect(synced.control_policy).toBe(policy);
            expect((await cli("debug", "activity", "--session", session!)).activity.state).toBe(
              "idle",
            );
            await evaluate("globalThis.finishHeldShot()");
            const fresh = await mcp.run("bsk_session", { action: "sync", session, policy });
            if (policy === "strict") expect(fresh.context_id).not.toBe(synced.context_id);
            else {
              expect(fresh.context_id).toBe(synced.context_id);
              expect(fresh.observation_id).toEqual(expect.any(String));
              expect(fresh.observation_id).not.toBe(synced.observation_id);
            }
            expect(fresh.control_policy).toBe(policy);
            expect(fresh.kind).toBe("unchanged");
            const ref = synced.observation.text.match(/(@e\d+) link "Continue"/)?.[1];
            expect(ref).toBeDefined();
            const interactArgs = {
              click: { params: { ref } },
              press: { params: { selector: "input", key: "Enter" } },
              drag: {
                params: {
                  source: { selector: "#drag" },
                  delta: { x: 80, y: 0 },
                  duration_ms: 50,
                },
                ...(policy === "target" ? { observation: fresh.observation_id } : {}),
              },
              fill: { params: { selector: "input", value: "submitted" } },
              select: { params: { selector: "select", values: ["b"] } },
            }[action];
            const receipt = await mcp.run("bsk_interact", {
              action,
              session,
              context: fresh.context_id,
              ...interactArgs,
            });
            expect(receipt.tab_id).toEqual(expect.any(Number));
            const destination = await mcp.run("bsk_session", { action: "sync", session, policy });
            expect(destination.observation.text).toContain("Navigation completed");
            expect(arrivals).toBe(1);
            await expect(
              mcp.run("bsk_interact", {
                action,
                session,
                context: fresh.context_id,
                ...interactArgs,
              }),
            ).rejects.toThrow();
            expect(arrivals).toBe(1);
          } finally {
            if (session) await cli("session", "stop", session).catch(() => {});
            await mcp.dispose();
          }
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000,
);

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "completes SPA query/hash updates, auto-submitting fills, subframe churn, and failed navigations without false control_context_invalid freezes",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-coop-spa-"));
    const executable = path.resolve(process.env.BSK_TEST_CLI ?? defaultCli);
    const fixtureHome = path.join(directory, "user");
    const env = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      KIMI_CODE_HOME: path.join(fixtureHome, ".kimi-code"),
      HERMES_HOME: path.join(fixtureHome, ".hermes"),
      DSH_HOME: path.join(fixtureHome, ".dsh"),
      CLAUDE_CONFIG_DIR: path.join(fixtureHome, ".claude"),
      CODEX_HOME: path.join(fixtureHome, ".codex"),
      BSK_HOME: path.join(directory, "state"),
      BSK_AUTO_START: "0",
      BSK_AUTO_UPDATE: "off",
    };
    for (const key of [
      "BSK_SESSION",
      "BSK_SCOPE",
      "CLAUDE_CODE_AGENT_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CURSOR_TRACE_ID",
      "DSH_SESSION_ID",
    ]) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
    const daemon = spawn(executable, ["daemon", "start", "--foreground", "--port", "0"], {
      env,
      stdio: "ignore",
    });
    let closedPort = 0;
    const closedServer = createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    closedPort = (closedServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      if (request.url?.startsWith("/done")) {
        response.end("<!doctype html><h1>OTP Submitted</h1>");
        return;
      }
      if (request.url?.startsWith("/subframe")) {
        response.end("<!doctype html><p>subframe tick</p>");
        return;
      }
      if (request.url?.startsWith("/responsive-studio")) {
        response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
          <style>
            * { box-sizing: border-box; }
            html, body { position: fixed; inset: 0; margin: 0; overflow: hidden; }
            #bg { position: fixed; inset: 0; z-index: -1; background: #f8f9fa; }
            #app { position: fixed; inset: 0; display: flex; }
            aside { width: 180px; height: 100%; background: #fff; padding: 12px; }
            main { flex: 1; padding: 16px; }
            #narrow-nav-mask { position: fixed; inset: 0; z-index: 49; background: rgba(0,0,0,0.45); visibility: hidden; opacity: 0; }
            #narrow-nav { position: fixed; inset: 0; z-index: 50; visibility: hidden; }
            #nav-toggle { position: absolute; right: 12px; top: 12px; visibility: visible; width: 96px; height: 32px; }
            @media (max-width: 700px) {
              #narrow-nav-mask { visibility: visible; opacity: 1; }
              #narrow-nav { visibility: visible; }
            }
          </style>
          <div id="bg"></div>
          <div id="app">
            <aside><a id="nav-publish" href="#publish">发表</a></aside>
            <main>
              <button id="publish-video" type="button" onclick="document.getElementById('studio-out').textContent='uploaded'">上传视频</button>
              <output id="studio-out">ready</output>
            </main>
          </div>
          <div id="narrow-nav-mask"></div>
          <nav id="narrow-nav" aria-label="窄屏导航">
            <button id="nav-toggle" type="button">窄屏开关</button>
          </nav>`);
        return;
      }
      response.end(`<!doctype html>
        <h1>SPA & Subframe Control</h1>
        <form id="otp-form" action="/done">
          <input id="search" aria-label="Search" value="init">
          <input id="otp" aria-label="OTP" name="otp">
          <button id="tab-anomalies" type="button">Anomalies</button>
          <button id="apply" type="button">Apply</button>
          <a id="spa-orders" href="/orders">Orders</a>
          <a id="broken-link" href="http://127.0.0.1:${closedPort}/">Broken</a>
          <output id="status">idle</output>
        </form>
        <iframe id="reloading-sub" src="/subframe?0" style="width:120px;height:40px"></iframe>
        <div style="height:1800px"></div>
        <section id="deep-section" style="height:120px">Deep section</section>
        <script>
          window.changeEvents = 0;
          const search = document.getElementById('search');
          search.addEventListener('input', () => {
            const next = new URL(location.href);
            next.searchParams.set('q', search.value);
            history.replaceState({ q: search.value }, '', next);
            // Mount a restricted sandboxed hidden iframe and reload a visible child frame mid-action.
            const ad = document.createElement('iframe');
            ad.style.display = 'none';
            ad.setAttribute('sandbox', '');
            ad.srcdoc = '<p>pixel</p>';
            document.body.appendChild(ad);
            document.getElementById('reloading-sub').src = '/subframe?' + Date.now();
          });
          search.addEventListener('change', () => { window.changeEvents++; });

          window.addEventListener('scroll', () => {
            if (window.scrollY > 200 && location.hash !== '#deep-section') {
              history.replaceState(history.state, '', location.pathname + location.search + '#deep-section');
            }
          });

          document.getElementById('tab-anomalies').addEventListener('click', () => {
            const next = new URL(location.href);
            next.searchParams.set('view', 'anomalies');
            history.pushState({ view: 'anomalies' }, '', next);
            document.getElementById('status').textContent = 'anomalies';
          });

          window.applied = 0;
          document.getElementById('apply').addEventListener('click', () => {
            window.applied++;
            document.getElementById('status').textContent = 'applied:' + window.applied + ':' + search.value;
          });

          document.getElementById('spa-orders').addEventListener('click', (event) => {
            event.preventDefault();
            history.pushState({ route: 'orders' }, '', '/orders');
            document.getElementById('status').textContent = 'orders-view';
          });

          const otp = document.getElementById('otp');
          otp.addEventListener('input', () => {
            if (otp.value === 'otp6') document.getElementById('otp-form').requestSubmit();
          });
        </script>`);
    });
    const runCli = async (...args: string[]) => {
      try {
        const { stdout } = await promisify(execFile)(executable, [...args, "--json"], {
          env,
          timeout: 25000,
        });
        return { exitCode: 0, body: JSON.parse(stdout) };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string };
        if (failed.stdout) {
          return { exitCode: failed.code ?? 1, body: JSON.parse(failed.stdout) };
        }
        throw error;
      }
    };
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      let port = 0;
      await expect
        .poll(
          async () => {
            try {
              port = JSON.parse(
                await readFile(path.join(env.BSK_HOME, "daemon.json"), "utf8"),
              ).ws_port;
              return port;
            } catch {
              return 0;
            }
          },
          { timeout: 15000 },
        )
        .toBeGreaterThan(0);
      const { copyPairingExtension, pairLocalBrowser } = await import(
        new URL("../../../../evals/browser/local-pairing.mjs", import.meta.url).href
      );
      const distPath = fileURLToPath(new URL("../../dist/chrome-mv3", import.meta.url));
      const extension = await copyPairingExtension(
        distPath,
        path.join(directory, "extension"),
        port,
      );
      const manifestPath = path.join(extension, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.name = "BrowserSkill SPA coverage regression";
      await writeFile(manifestPath, JSON.stringify(manifest));
      const { withChrome } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );
      const { createMcpRegressionClient } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/cooperation/mcp-client.mjs",
          import.meta.url,
        ).href
      );
      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: extension,
          extensionViaCdp: process.env.BSK_TEST_LOAD_CDP === "1",
          deviceScale: 1,
          zoom: 1,
        },
        async (send: BrowserSend) => {
          const worker = await attachVideoBackground(send, manifest.name);
          await pairLocalBrowser(send, { executable, env, worker });
          await expect
            .poll(async () => (await runCli("browsers")).body.length, { timeout: 15000 })
            .toBeGreaterThan(0);
          const mcp = await createMcpRegressionClient(executable, env);
          let session: string | undefined;
          try {
            session = (await mcp.run("bsk_session", { action: "start" })).session_id;
            const scope = ["--session", session!];
            await mcp.run("bsk_page", { action: "navigate", session, url });
            const synced = await mcp.run("bsk_session", { action: "sync", session });
            expect(synced.control_policy).toBe("target");
            const ctx = synced.context_id as string;

            // 1. `fill` triggering `history.replaceState(?q=...)` + subframe churn completes Step 3
            // (`change` event + readback), keeps IntentWal settled, and preserves `context_id`.
            const filled = await runCli(
              "fill",
              "#search",
              "--value",
              "shoes",
              ...scope,
              "--context",
              ctx,
            );
            expect(filled.body).toMatchObject({ actual_value: "shoes", value_length: 5 });
            expect(filled.exitCode).toBe(0);
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);
            // Same-pathname query update still consumes the strict baseline for opaque untargeted input.
            const untargetedAfterQuery = await runCli(
              "press",
              "Escape",
              ...scope,
              "--context",
              ctx,
              "--observation",
              synced.observation_id as string,
            );
            expect(untargetedAfterQuery.exitCode).not.toBe(0);
            expect(untargetedAfterQuery.body.data).toMatchObject({ effect_state: "none" });

            // 2. `scroll-to` triggering `history.replaceState(#deep-section)` completes visibility
            // measurement and keeps `context_id` ready for subsequent actions.
            const scrolled = await runCli("scroll-to", "#deep-section", ...scope, "--context", ctx);
            expect(scrolled.exitCode).toBe(0);
            expect(scrolled.body.height).toBeGreaterThan(0);
            expect((await runCli("cooperate", "status", ...scope)).body).toMatchObject({
              ready: true,
              state: { mode: "ready" },
            });

            // 3. `bsk plan` chains `fill` (`replaceState`) -> `click` tab (`pushState(?view=...)`)
            // -> `click` apply across a single pinned `context_id`.
            const planned = await runCli(
              "plan",
              ...scope,
              "--context",
              ctx,
              "--steps",
              JSON.stringify([
                { action: "fill", selector: "#search", value: "boots" },
                { action: "click", selector: "#tab-anomalies" },
                { action: "click", selector: "#apply" },
              ]),
            );
            expect(planned.exitCode, JSON.stringify(planned)).toBe(0);
            expect(planned.body).toMatchObject({ ok: true, completed: 3 });
            const readStatus = await runCli("read", "--selector", "#status", ...scope);
            expect(readStatus.body.items[0].values.text).toBe("applied:1:boots");
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            // 4. Clicking an SPA pathname link (`/orders`) completes its click receipt cleanly
            // without freezing IntentWal or entering `unavailable`, then revokes the old context
            // with `effect_state: "none"` for subsequent un-synced actions.
            const routeCtx = planned.body.post.context_id as string;
            const clickedRoute = await runCli(
              "click",
              "#spa-orders",
              ...scope,
              "--context",
              routeCtx,
            );
            expect(clickedRoute.exitCode).toBe(0);
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);
            expect((await runCli("cooperate", "status", ...scope)).body.state.mode).toBe("syncing");
            const staleAfterRoute = await runCli(
              "click",
              "#apply",
              ...scope,
              "--context",
              routeCtx,
            );
            expect(staleAfterRoute.exitCode).not.toBe(0);
            expect(staleAfterRoute.body.data).toMatchObject({
              reason: "control_context_invalid",
              effect_state: "none",
            });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            // 5. Navigating to a closed port preserves the real `Page.navigate` network error
            // instead of masking it behind `Page interaction coverage changed`.
            const ordersSync = await mcp.run("bsk_session", { action: "sync", session });
            const failedNav = await runCli(
              "navigate",
              `http://127.0.0.1:${closedPort}/`,
              ...scope,
              "--context",
              ordersSync.context_id,
              "--observation",
              ordersSync.observation_id,
            );
            expect(failedNav.exitCode).not.toBe(0);
            expect(failedNav.body.code).toBe("cdp_failed");
            expect(failedNav.body.message).toContain("Page.navigate rejected");
            await runCli("ledger", "resolve", ...scope);

            // 6. Clicking a broken link (`ResponseBody::Ok` -> Chrome `page_load_failed` interstitial)
            // recovers on the first `back` attempt even with an auto-injected implicit `target` context,
            // and auto-submitting `fill` (`oninput="form.requestSubmit()"`) completes Step 3 cleanly.
            await mcp.run("bsk_page", { action: "navigate", session, url });
            await mcp.run("bsk_session", { action: "sync", session });
            expect((await runCli("click", "#broken-link", ...scope)).exitCode).toBe(0);
            await expect
              .poll(
                async () => {
                  const { targetInfos } = (await send("Target.getTargets")) as {
                    targetInfos: { type: string; url: string }[];
                  };
                  return targetInfos.some(
                    (info) =>
                      info.type === "page" &&
                      (info.url.includes("chromewebdata") || info.url.includes(`:${closedPort}/`)),
                  );
                },
                { timeout: 10000 },
              )
              .toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 150));
            const recoveredBack = await runCli("navigate-back", ...scope);
            expect(recoveredBack.exitCode, JSON.stringify(recoveredBack)).toBe(0);
            const otpSync = await mcp.run("bsk_session", { action: "sync", session });
            const otpFilled = await runCli(
              "fill",
              "#otp",
              "--value",
              "otp6",
              ...scope,
              "--context",
              otpSync.context_id,
            );
            expect(otpFilled.exitCode, JSON.stringify(otpFilled)).toBe(0);
            expect(otpFilled.body).toMatchObject({ actual_value: "otp6", value_length: 4 });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);
            let doneSync = await mcp.run("bsk_session", { action: "sync", session });
            await expect
              .poll(
                async () => {
                  doneSync = await mcp.run("bsk_session", { action: "sync", session });
                  return doneSync.observation?.text ?? "";
                },
                { timeout: 10000 },
              )
              .toContain("OTP Submitted");
            // Same-document `#top` navigate (`ToolNavigate` + unchanged `sync`) preserves `cached_vom`.
            expect(
              (
                await runCli(
                  "navigate",
                  `${url}done?otp=otp6#top`,
                  ...scope,
                  "--context",
                  doneSync.context_id,
                  "--observation",
                  doneSync.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const hashSync = await mcp.run("bsk_session", { action: "sync", session });
            expect(
              (
                await runCli(
                  "navigate",
                  `${url}done?otp=otp6#top`,
                  ...scope,
                  "--context",
                  hashSync.context_id,
                  "--observation",
                  hashSync.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const unchangedAfterNav = await runCli("sync", "--full", ...scope);
            expect(unchangedAfterNav.exitCode).toBe(0);
            expect(unchangedAfterNav.body.vom).toContain("OTP Submitted");

            // 7. Verify both offscreen creation failure and Chrome 157+ packed/policy
            // `kRestrictedError` on `video-offscreen.html` fall back cleanly and cache
            // non-transient restrictions across `NativeInputClock` invalidations (#742).
            await expect
              .poll(
                async () => {
                  const reply = await send<{ result: { value: boolean } }>(
                    "Runtime.evaluate",
                    {
                      expression: "chrome.offscreen.hasDocument()",
                      returnByValue: true,
                      awaitPromise: true,
                    },
                    worker.sessionId,
                  );
                  return reply.result.value;
                },
                { timeout: 5000 },
              )
              .toBe(false);
            const hookReply = await send<{ exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              {
                expression: `(() => {
                  const offscreenUrl = chrome.runtime.getURL('video-offscreen.html');
                  const originalPerfNow = performance.now.bind(performance);
                  const originalCreate = chrome.offscreen.createDocument.bind(chrome.offscreen);
                  const originalAttach = chrome.debugger.attach.bind(chrome.debugger);
                  const originalGetTargets = chrome.debugger.getTargets.bind(chrome.debugger);
                  let perfShiftMs = 0;
                  let failNextCreate = true;
                  globalThis.__bskForceRecalibrate = () => { perfShiftMs += 65_000; };
                  globalThis.__bskOffscreenCreateAttempts = 0;
                  globalThis.__bskOffscreenAttachAttempts = 0;
                  performance.now = () => originalPerfNow() + perfShiftMs;
                  chrome.offscreen.createDocument = async (params) => {
                    if (failNextCreate) {
                      failNextCreate = false;
                      throw new Error('Only a single offscreen document may be created.');
                    }
                    globalThis.__bskOffscreenCreateAttempts++;
                    return originalCreate(params);
                  };
                  chrome.debugger.attach = async (target, version) => {
                    if (target.targetId) {
                      const targets = await originalGetTargets();
                      if (targets.some((item) => item.id === target.targetId && item.url === offscreenUrl)) {
                        globalThis.__bskOffscreenAttachAttempts++;
                        throw new Error('Cannot attach to this target.');
                      }
                    }
                    return originalAttach(target, version);
                  };
                })()`,
                returnByValue: true,
              },
              worker.sessionId,
            );
            expect(hookReply.exceptionDetails).toBeUndefined();
            const forceRecalibrate = async () => {
              const reply = await send<{ exceptionDetails?: unknown }>(
                "Runtime.evaluate",
                { expression: "globalThis.__bskForceRecalibrate()", returnByValue: true },
                worker.sessionId,
              );
              expect(reply.exceptionDetails).toBeUndefined();
            };
            const readProbeCounts = async () => {
              const reply = await send<{
                result: { value: { creates: number; attaches: number } };
                exceptionDetails?: unknown;
              }>(
                "Runtime.evaluate",
                {
                  expression:
                    "({ creates: globalThis.__bskOffscreenCreateAttempts, attaches: globalThis.__bskOffscreenAttachAttempts })",
                  returnByValue: true,
                },
                worker.sessionId,
              );
              expect(reply.exceptionDetails).toBeUndefined();
              return reply.result.value;
            };

            expect(
              (
                await runCli(
                  "navigate",
                  url,
                  ...scope,
                  "--context",
                  unchangedAfterNav.body.context_id,
                  "--observation",
                  unchangedAfterNav.body.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const createFallbackSync = await mcp.run("bsk_session", { action: "sync", session });
            await forceRecalibrate();
            const stepped = await runCli(
              "step",
              ...scope,
              "--action",
              "click",
              "--params",
              JSON.stringify({ selector: "#tab-anomalies" }),
              "--context",
              createFallbackSync.context_id,
              "--observation",
              createFallbackSync.observation_id,
            );
            expect(stepped.exitCode, JSON.stringify(stepped)).toBe(0);
            expect(stepped.body).toMatchObject({ ok: true });
            expect(await readProbeCounts()).toEqual({ creates: 0, attaches: 0 });

            const restrictedSync = await mcp.run("bsk_session", { action: "sync", session });
            await forceRecalibrate();
            expect(
              (
                await runCli(
                  "wheel",
                  "--delta-y",
                  "120",
                  ...scope,
                  "--context",
                  restrictedSync.context_id,
                  "--observation",
                  restrictedSync.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const afterWheelSync = await mcp.run("bsk_session", { action: "sync", session });
            expect(
              (
                await runCli(
                  "press",
                  "Tab",
                  ...scope,
                  "--context",
                  afterWheelSync.context_id,
                  "--observation",
                  afterWheelSync.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            expect((await runCli("cooperate", "status", ...scope)).body).toMatchObject({
              ready: true,
              state: { mode: "ready" },
            });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);
            expect(await readProbeCounts()).toEqual({ creates: 1, attaches: 1 });

            const cachedRestrictedSync = await mcp.run("bsk_session", { action: "sync", session });
            await forceRecalibrate();
            expect(
              (
                await runCli(
                  "click",
                  "#apply",
                  ...scope,
                  "--context",
                  cachedRestrictedSync.context_id,
                )
              ).exitCode,
            ).toBe(0);
            expect(await readProbeCounts()).toEqual({ creates: 1, attaches: 1 });

            // 8. Pure CSS @media responsive layout (no JS resize listener / zero DOM mutations):
            // narrow viewport shows `L1 mask` (`窄屏导航`), while widening via `emulate --off`
            // or external window bounds updates refreshes `sync` & `snapshot` to `L1 page`
            // without false occlusion from `visibility: hidden` covers, fixed `#app`, or `z-index: -1`.
            const preStudioSync = await mcp.run("bsk_session", { action: "sync", session });
            expect(
              (
                await runCli(
                  "navigate",
                  `${url}responsive-studio`,
                  ...scope,
                  "--context",
                  preStudioSync.context_id,
                  "--observation",
                  preStudioSync.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const wideInitial = await runCli("sync", "--full", ...scope);
            expect(wideInitial.exitCode).toBe(0);
            expect(wideInitial.body.vom).toContain("@layers 1 focus=L1");
            expect(wideInitial.body.vom).toContain('button "上传视频"');
            expect(wideInitial.body.vom).toContain('button "窄屏开关"');

            expect(
              (
                await runCli(
                  "emulate",
                  "--device",
                  "iphone-14",
                  ...scope,
                  "--context",
                  wideInitial.body.context_id,
                  "--observation",
                  wideInitial.body.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const narrowSync = await runCli("sync", "--full", ...scope);
            expect(narrowSync.exitCode).toBe(0);
            expect(narrowSync.body.vom).toContain("@view 390x844");
            expect(narrowSync.body.vom).toContain("@layers 2 focus=L1");
            expect(narrowSync.body.vom).toContain("occluded by L1");
            expect(narrowSync.body.vom).not.toContain('button "上传视频"');
            // Repeat sync at narrow viewport hits daemon cached_vom (`unchanged`).
            const narrowCached = await runCli("sync", "--full", ...scope);
            expect(narrowCached.exitCode).toBe(0);
            expect(narrowCached.body.unchanged).toBe(true);
            expect(narrowCached.body.observation_origin?.kind).toBe("reused");
            expect(narrowCached.body.vom).toContain("occluded by L1");

            // Clearing emulation widens the viewport via pure CSS @media with zero DOM mutations;
            // `sync` and `snapshot` must both refresh to `L1 page` and expose `上传视频`.
            expect(
              (
                await runCli(
                  "emulate",
                  "--off",
                  ...scope,
                  "--context",
                  narrowCached.body.context_id,
                  "--observation",
                  narrowCached.body.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const wideAfterEmulate = await runCli("sync", "--full", ...scope);
            expect(wideAfterEmulate.exitCode).toBe(0);
            expect(wideAfterEmulate.body.observation_origin?.kind).toBe("capture");
            expect(wideAfterEmulate.body.vom).toContain("@layers 1 focus=L1");
            expect(wideAfterEmulate.body.vom).not.toContain("occluded by L1");
            const uploadRef = (wideAfterEmulate.body.vom as string).match(
              /@(e\d+) button "上传视频"/,
            )?.[1];
            expect(uploadRef, wideAfterEmulate.body.vom).toBeDefined();
            expect(
              (
                await runCli(
                  "click",
                  `@${uploadRef}`,
                  ...scope,
                  "--context",
                  wideAfterEmulate.body.context_id,
                )
              ).exitCode,
            ).toBe(0);
            expect(
              (await runCli("read", "--selector", "#studio-out", ...scope)).body.items[0].values
                .text,
            ).toBe("uploaded");

            const liveSnapshot = await runCli("snapshot", ...scope);
            expect(liveSnapshot.exitCode).toBe(0);
            expect(liveSnapshot.body.text).toContain("@layers 1 focus=L1");
            expect(liveSnapshot.body.text).toContain('button "上传视频"');

            // External window resize (user/OS resizing Chrome window without `bsk window resize`)
            // must also invalidate cached narrow-screen `L1/L2` VOM via `FrameState.viewport`.
            const beforeResizeSync = await runCli("sync", ...scope);
            expect(beforeResizeSync.exitCode).toBe(0);
            expect(
              (
                await runCli(
                  "window",
                  "resize",
                  "--width",
                  "520",
                  "--height",
                  "760",
                  ...scope,
                  "--context",
                  beforeResizeSync.body.context_id,
                  "--observation",
                  beforeResizeSync.body.observation_id,
                )
              ).exitCode,
            ).toBe(0);
            const narrowWindowSync = await runCli("sync", "--full", ...scope);
            expect(narrowWindowSync.exitCode).toBe(0);
            expect(narrowWindowSync.body.vom).toContain("@layers 2 focus=L1");
            expect(narrowWindowSync.body.vom).toContain("occluded by L1");

            const resizedExternally = await send<{ exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              {
                expression: `(async () => {
                  const wins = await chrome.windows.getAll();
                  for (const w of wins) {
                    if (w.type === "normal" && w.width === 520) {
                      await chrome.windows.update(w.id, { width: 960, height: 760 });
                    }
                  }
                })()`,
                returnByValue: true,
                awaitPromise: true,
              },
              worker.sessionId,
            );
            expect(resizedExternally.exceptionDetails).toBeUndefined();
            await expect
              .poll(
                async () => {
                  const refreshed = await runCli("sync", "--full", ...scope);
                  return refreshed.body.vom as string;
                },
                { timeout: 10000 },
              )
              .toContain('button "上传视频"');
          } finally {
            if (session) await runCli("session", "stop", session).catch(() => {});
            await mcp.dispose();
          }
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000,
);

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "synchronizes heavy main frames (>3s) alongside silent hidden cross-origin refresh iframes and escapes wedged renderers via navigate",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-coop-766-"));
    const executable = path.resolve(process.env.BSK_TEST_CLI ?? defaultCli);
    const fixtureHome = path.join(directory, "user");
    const env = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      KIMI_CODE_HOME: path.join(fixtureHome, ".kimi-code"),
      HERMES_HOME: path.join(fixtureHome, ".hermes"),
      DSH_HOME: path.join(fixtureHome, ".dsh"),
      CLAUDE_CONFIG_DIR: path.join(fixtureHome, ".claude"),
      CODEX_HOME: path.join(fixtureHome, ".codex"),
      BSK_HOME: path.join(directory, "state"),
      BSK_AUTO_START: "0",
      BSK_AUTO_UPDATE: "off",
    };
    for (const key of [
      "BSK_SESSION",
      "BSK_SCOPE",
      "CLAUDE_CODE_AGENT_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CURSOR_TRACE_ID",
      "DSH_SESSION_ID",
    ]) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
    const daemon = spawn(executable, ["daemon", "start", "--foreground", "--port", "0"], {
      env,
      stdio: "ignore",
    });

    const largeInlineCss = Array.from(
      { length: 400 },
      (_, idx) => `.cell-${idx} { padding: ${(idx % 4) + 1}px; }`,
    ).join("\n");
    const largeGridRows = Array.from(
      { length: 300 },
      (_, idx) => `<div class="cell-${idx}"><span>Row ${idx}</span></div>`,
    ).join("");

    let recordChildWedged = false;
    let releaseSlowPixel: (() => void) | undefined;

    const server = createServer((request, response) => {
      const serverPort = (server.address() as { port: number }).port;
      if (request.url === "/app.css") {
        // Cross-origin stylesheet intentionally served without Access-Control-Allow-Origin
        // so `sheet.cssRules` throws SecurityError on CDN-styled apps like Lark Base.
        response.setHeader("Content-Type", "text/css; charset=utf-8");
        response.end("body { font-family: sans-serif; }");
        return;
      }
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      if (request.url === "/widget") {
        response.end(
          '<!doctype html><label>Widget filter <input id="widget-input" aria-label="Widget filter" value="open"></label>',
        );
        return;
      }
      if (request.url === "/session-tools/refresh") {
        // Cross-site hidden session-refresh iframe whose renderer stops answering IPC.
        response.end(
          "<!doctype html><p>session-refresh</p><script>setTimeout(() => { for (;;) {} }, 80)</script>",
        );
        return;
      }
      if (request.url === "/wedged") {
        response.end(
          "<!doctype html><title>Wedged Page</title><h1>Wedged</h1><script>setTimeout(() => { for (;;) {} }, 80)</script>",
        );
        return;
      }
      if (request.url === "/wedged-early") {
        response.end("<!doctype html><title>Wedged Early</title><script>for (;;) {}</script>");
        return;
      }
      const parsed = new URL(request.url ?? "/", `http://127.0.0.1:${serverPort}`);
      if (parsed.pathname === "/session-tools/refresh-wedged") {
        // Deterministically wedge after `load` via unthrottled MessageChannel
        // right after notifying `/record-child-wedging`, so `/slow-pixel` does
        // not complete the parent's `load` until the child OOPIF is wedged.
        response.end(
          `<!doctype html><p>session-refresh</p><script>
            window.addEventListener("load", () => {
              const ch = new MessageChannel();
              ch.port1.onmessage = () => {
                const xhr = new XMLHttpRequest();
                xhr.open("GET", "/record-child-wedging", false);
                try { xhr.send(); } catch {}
                for (;;) {}
              };
              ch.port2.postMessage(0);
            });
          </script>`,
        );
        return;
      }
      if (parsed.pathname === "/record-child-wedging") {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.end("ok");
        recordChildWedged = true;
        setTimeout(() => releaseSlowPixel?.(), 80);
        return;
      }
      if (parsed.pathname === "/slow-pixel") {
        let sent = false;
        const finish = () => {
          if (sent) return;
          sent = true;
          clearTimeout(fallbackTimer);
          if (releaseSlowPixel === finish) releaseSlowPixel = undefined;
          response.setHeader("Content-Type", "image/gif");
          response.end(
            Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
          );
        };
        const fallbackTimer = setTimeout(finish, 2000);
        if (recordChildWedged) {
          setTimeout(finish, 80);
        } else {
          releaseSlowPixel = finish;
        }
        return;
      }
      if (parsed.pathname === "/record-wedged-child") {
        recordChildWedged = false;
        response.end(`<!doctype html><title>Record With Wedged Child</title>
          <button id="rec-btn" type="button">Record Action</button>
          <img src="/slow-pixel" alt="">
          <iframe src="http://accounts-rec.test:${serverPort}/session-tools/refresh-wedged" style="display:none"></iframe>`);
        return;
      }
      if (parsed.pathname === "/escaped") {
        const nextHost = parsed.searchParams.get("next") ?? "wedged3.test";
        response.end(
          `<!doctype html><title>Escaped</title><h1>Escaped Healthy Page</h1><button id="ok" type="button">Continue</button><a id="open-wedged" href="http://${nextHost}:${serverPort}/wedged-early">Open wedged</a>`,
        );
        return;
      }
      const hydrateMs = Number(parsed.searchParams.get("hydrate") ?? "0");
      response.end(`<!doctype html>
        <head>
          <title>Lark Base Loading</title>
          <link rel="stylesheet" href="http://cdn.test:${serverPort}/app.css">
          <style>
            @keyframes pulse { from { opacity: 1; } to { opacity: 0.8; } }
            [data-row-selected="true"] { font-weight: 600; }
            ${largeInlineCss}
          </style>
        </head>
        <body>
          <h1>Lark Base Table</h1>
          <button id="add-row" type="button">Add record</button>
          <output id="row-count">0</output>
          <object type="image/svg+xml" style="display:none"></object>
          <iframe id="widget" src="http://widgets.test:${serverPort}/widget" style="width:220px;height:60px"></iframe>
          <iframe id="session-refresh" src="http://accounts.test:${serverPort}/session-tools/refresh"
            style="pointer-events:none;position:fixed;left:-9999px;top:-9999px;width:8px;height:8px;border:0"></iframe>
          <div id="grid">${largeGridRows}</div>
          <script>
            document.getElementById('add-row').addEventListener('click', () => {
              const out = document.getElementById('row-count');
              out.textContent = String(Number(out.textContent) + 1);
            });
            if (${hydrateMs} > 0) {
              setTimeout(() => {
                const deadline = Date.now() + ${hydrateMs};
                while (Date.now() < deadline) {}
                document.title = 'Lark Base Ready';
              }, 80);
            } else {
              document.title = 'Lark Base Ready';
            }
          </script>
        </body>`);
    });

    const runCli = async (...args: string[]) => {
      try {
        const { stdout } = await promisify(execFile)(executable, [...args, "--json"], {
          env,
          timeout: 45000,
        });
        return { exitCode: 0, body: JSON.parse(stdout) };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string };
        if (failed.stdout) {
          return { exitCode: failed.code ?? 1, body: JSON.parse(failed.stdout) };
        }
        throw error;
      }
    };

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const serverPort = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${serverPort}`;
      let wsPort = 0;
      await expect
        .poll(
          async () => {
            try {
              wsPort = JSON.parse(
                await readFile(path.join(env.BSK_HOME, "daemon.json"), "utf8"),
              ).ws_port;
              return wsPort;
            } catch {
              return 0;
            }
          },
          { timeout: 15000 },
        )
        .toBeGreaterThan(0);

      const { copyPairingExtension, pairLocalBrowser } = await import(
        new URL("../../../../evals/browser/local-pairing.mjs", import.meta.url).href
      );
      const distPath = fileURLToPath(new URL("../../dist/chrome-mv3", import.meta.url));
      const extension = await copyPairingExtension(
        distPath,
        path.join(directory, "extension"),
        wsPort,
      );
      const manifestPath = path.join(extension, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.name = "BrowserSkill #766 unresponsive frame regression";
      await writeFile(manifestPath, JSON.stringify(manifest));

      const { withChrome } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );

      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: extension,
          extensionViaCdp: process.env.BSK_TEST_LOAD_CDP === "1",
          deviceScale: 1,
          zoom: 1,
          extraArgs: [
            "--host-resolver-rules=MAP accounts.test 127.0.0.1,MAP accounts-rec.test 127.0.0.1,MAP widgets.test 127.0.0.1,MAP cdn.test 127.0.0.1,MAP wedged1.test 127.0.0.1,MAP wedged2.test 127.0.0.1,MAP wedged3.test 127.0.0.1,MAP wedged4.test 127.0.0.1,MAP healthy.test 127.0.0.1",
            "--no-proxy-server",
            "--disable-features=HttpsUpgrades",
          ],
        },
        async (send: BrowserSend) => {
          const worker = await attachVideoBackground(send, manifest.name);
          await pairLocalBrowser(send, { executable, env, worker });
          await expect
            .poll(async () => (await runCli("browsers")).body.length, { timeout: 15000 })
            .toBeGreaterThan(0);

          const started = await runCli("session", "start");
          expect(started.exitCode).toBe(0);
          const session = started.body.session_id as string;
          const scope = ["--session", session];

          try {
            // 1. Heavy workspace: Frame 0 blocks for 4s (> default 3s FRAME_REPLY_TIMEOUT_MS),
            // while cross-origin `accounts.test/session-tools/refresh` spins forever alongside
            // a visible cross-origin `widgets.test/widget` iframe and an <object> placeholder.
            const navHeavy = await runCli(
              "navigate",
              `${baseUrl}/workspace?hydrate=4000`,
              "--wait-until",
              "load",
              ...scope,
            );
            expect(navHeavy.exitCode, JSON.stringify(navHeavy)).toBe(0);
            // Let the 80ms timer enter both Frame 0's 4s hydration block and the refresh iframe spin.
            await new Promise((resolve) => setTimeout(resolve, 250));

            const syncStarted = Date.now();
            const coopSync = await runCli("cooperate", "sync", "--timeout-ms", "15000", ...scope);
            const syncElapsed = Date.now() - syncStarted;
            expect(coopSync.exitCode, JSON.stringify(coopSync)).toBe(0);
            // Must wait past Frame 0's ~3.75s remaining block (>3s default), retire the
            // silent hidden refresh iframe right after Frame 0 answers (instead of burning 15s
            // in collectCooperationFrames on top of the one-time 10s CdpReadGate trip), and
            // gate subsequent full baseline snapshots to complete without waiting again.
            expect(syncElapsed).toBeLessThan(21000);
            expect(coopSync.body.observation.text).toContain("Add record");
            expect(coopSync.body.observation.text).toContain("Widget filter");
            expect(coopSync.body.frame_gaps).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  url: `http://accounts.test:${serverPort}/session-tools/refresh`,
                  reason: "hidden_frame",
                }),
              ]),
            );

            // Subsequent zero-ceremony `bsk sync --timeout-ms 15000` and budget-switching
            // baseline `cooperate sync` reuse hidden-frame memory + CdpReadGate without waiting.
            const fastStart = Date.now();
            const quickSync = await runCli("sync", "--timeout-ms", "15000", ...scope);
            expect(quickSync.exitCode, JSON.stringify(quickSync)).toBe(0);
            expect(Date.now() - fastStart).toBeLessThan(3000);

            const budgetStart = Date.now();
            const budgetSync = await runCli(
              "cooperate",
              "sync",
              "--max-tokens",
              "4000",
              "--timeout-ms",
              "15000",
              ...scope,
            );
            expect(budgetSync.exitCode, JSON.stringify(budgetSync)).toBe(0);
            expect(budgetSync.body.kind).toBe("baseline");
            expect(Date.now() - budgetStart).toBeLessThan(4000);

            // `bsk evaluate --unverified` and `bsk click` succeed on the synchronized workspace.
            const evaluated = await runCli("evaluate", "document.title", "--unverified", ...scope);
            expect(evaluated.exitCode, JSON.stringify(evaluated)).toBe(0);
            expect(evaluated.body.value).toBe("Lark Base Ready");

            const clicked = await runCli(
              "click",
              "#add-row",
              "--context",
              budgetSync.body.context_id,
              ...scope,
            );
            expect(clicked.exitCode, JSON.stringify(clicked)).toBe(0);
            const rowCount = await runCli("read", "--selector", "#row-count", ...scope);
            expect(rowCount.body.items[0].values.text).toBe("1");
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            const shotPath = path.join(directory, "workspace.png");
            const shot = await runCli("screenshot", "--out", shotPath, ...scope);
            expect(shot.exitCode, JSON.stringify(shot)).toBe(0);

            // `bsk record start` / `stop` succeeds on a page whose hidden cross-origin
            // `accounts-rec.test/session-tools/refresh` OOPIF has already wedged before `armTab`.
            const traceDir = path.join(directory, "record-trace");
            const recordStart = Date.now();
            const recordProc = spawn(
              executable,
              [
                "record",
                "start",
                "--url",
                `${baseUrl}/record-wedged-child`,
                "--output",
                traceDir,
                "--json",
              ],
              { env, stdio: "ignore" },
            );
            const recExited = once(recordProc, "exit");
            await expect
              .poll(
                async () => {
                  try {
                    const stateRaw = await readFile(
                      path.join(env.BSK_HOME, "record-session.json"),
                      "utf8",
                    );
                    return Boolean(JSON.parse(stateRaw).session_id);
                  } catch {
                    return false;
                  }
                },
                { timeout: 15000 },
              )
              .toBe(true);
            expect(recordChildWedged).toBe(true);
            expect(Date.now() - recordStart).toBeLessThan(13000);
            const recStopped = await runCli("record", "stop", "--output", traceDir);
            expect(recStopped.exitCode, JSON.stringify(recStopped)).toBe(0);
            const [recExitCode] = await recExited;
            expect(recExitCode).toBe(0);

            // 2. Genuinely wedged main frame (`for (;;) {}`): settled `bsk sync --timeout-ms`
            // respects its wall-clock deadline without multiplying retries (Sync -> Wait -> Sync),
            // fails cleanly (`effect_state: "none"`) without freezing the ledger, and `bsk reload`
            // / `bsk navigate` still escape cleanly even after `bsk snapshot` trips `CdpReadGate`.
            const preWedged = await runCli("sync", ...scope);
            expect(preWedged.exitCode, JSON.stringify(preWedged)).toBe(0);
            const navWedged = await runCli(
              "navigate",
              `http://wedged1.test:${serverPort}/wedged`,
              "--wait-until",
              "load",
              "--context",
              preWedged.body.context_id,
              "--observation",
              preWedged.body.observation_id,
              ...scope,
            );
            expect(navWedged.exitCode, JSON.stringify(navWedged)).toBe(0);
            await new Promise((resolve) => setTimeout(resolve, 250));

            const wedgedSyncStart = Date.now();
            const wedgedSync = await runCli("sync", "--timeout-ms", "7000", ...scope);
            const wedgedSyncElapsed = Date.now() - wedgedSyncStart;
            expect(wedgedSync.exitCode).not.toBe(0);
            expect(wedgedSyncElapsed).toBeGreaterThanOrEqual(6500);
            expect(wedgedSyncElapsed).toBeLessThan(12000);
            expect(wedgedSync.body.message).toContain("A page frame is not responding: 0");
            expect(wedgedSync.body.data).toMatchObject({
              reason: "cooperation_sync_required",
              effect_state: "none",
            });
            expect(wedgedSync.body.data.recovery).toContain("navigate or reload");
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            // Follow the recovery hint with `bsk snapshot`, tripping `CdpReadGate` on the root target.
            const firstSnap = await runCli("snapshot", ...scope);
            expect(firstSnap.exitCode).not.toBe(0);
            expect(firstSnap.body.data?.reason).toBe("renderer_read_timeout");

            const blockedSnapStart = Date.now();
            const blockedSnap = await runCli("snapshot", ...scope);
            expect(blockedSnap.exitCode).not.toBe(0);
            expect(Date.now() - blockedSnapStart).toBeLessThan(2500);
            expect(blockedSnap.body.data).toMatchObject({
              reason: "renderer_read_timeout",
              phase: "blocked",
            });

            // Navigating from the `CdpReadGate`-tripped tab to a synchronously wedged destination
            // with `--timeout 6s` falls back to browser navigation and bounds post-commit handoff.
            const navEarlyWedgedStart = Date.now();
            const navEarlyWedged = await runCli(
              "navigate",
              `http://wedged2.test:${serverPort}/wedged-early`,
              "--timeout",
              "6s",
              ...scope,
            );
            expect(Date.now() - navEarlyWedgedStart).toBeLessThan(11000);
            expect(navEarlyWedged.exitCode, JSON.stringify(navEarlyWedged)).toBe(4);
            expect(navEarlyWedged.body.reached).toBe("timeout");
            expect(navEarlyWedged.body.error_text).toContain("after 6000ms");

            // Escaping with a tight `--timeout 3s` and `--wait-until networkidle` proportions
            // entry refresh and waits cleanly for `Page.getFrameTree` on the healthy destination.
            const escaped = await runCli(
              "navigate",
              `http://healthy.test:${serverPort}/escaped?next=wedged3.test`,
              "--wait-until",
              "networkidle",
              "--timeout",
              "3s",
              ...scope,
            );
            expect(escaped.exitCode, JSON.stringify(escaped)).toBe(0);
            expect(escaped.body.reached).toBe("networkidle");

            const afterEscapeSync = await runCli("sync", "--full", ...scope);
            expect(afterEscapeSync.exitCode, JSON.stringify(afterEscapeSync)).toBe(0);
            expect(afterEscapeSync.body.vom).toContain("Escaped Healthy Page");

            const escapedTitle = await runCli(
              "evaluate",
              "document.title",
              "--unverified",
              ...scope,
            );
            expect(escapedTitle.exitCode, JSON.stringify(escapedTitle)).toBe(0);
            expect(escapedTitle.body.value).toBe("Escaped");

            // 3. Cross-document link click into a wedged page while hover bypass and
            // daemon `ImplicitScopeRegistry` auto-injected `context_id` remain active:
            // `bsk navigate` and `bsk session stop` both escape cleanly without hanging.
            const waitForWedgedCommit = async (expectedHost: string) => {
              const deadline = Date.now() + 10000;
              while (Date.now() < deadline) {
                const listed = await runCli("tab", "list", "--scope", "agent", ...scope);
                const tabs = Array.isArray(listed.body.tabs)
                  ? (listed.body.tabs as { url?: unknown }[])
                  : [];
                if (
                  tabs.some(
                    (tab) =>
                      typeof tab.url === "string" &&
                      tab.url.startsWith(`http://${expectedHost}:`) &&
                      tab.url.endsWith("/wedged-early"),
                  )
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 150));
                  return;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              throw new Error(`Timed out waiting for ${expectedHost}/wedged-early tab commit`);
            };

            const hovered = await runCli("hover", "#ok", ...scope);
            expect(hovered.exitCode, JSON.stringify(hovered)).toBe(0);
            const clickedIntoWedged = await runCli("click", "#open-wedged", ...scope);
            expect(clickedIntoWedged.exitCode, JSON.stringify(clickedIntoWedged)).toBe(0);
            await waitForWedgedCommit("wedged3.test");

            const escapedWithImplicitCtx = await runCli(
              "navigate",
              `http://healthy.test:${serverPort}/escaped?next=wedged4.test`,
              ...scope,
            );
            expect(escapedWithImplicitCtx.exitCode, JSON.stringify(escapedWithImplicitCtx)).toBe(0);

            const resyncedEscaped = await runCli("sync", ...scope);
            expect(resyncedEscaped.exitCode, JSON.stringify(resyncedEscaped)).toBe(0);
            expect((await runCli("hover", "#ok", ...scope)).exitCode).toBe(0);
            expect((await runCli("click", "#open-wedged", ...scope)).exitCode).toBe(0);
            await waitForWedgedCommit("wedged4.test");

            const stopStarted = Date.now();
            const stopped = await runCli("session", "stop", session);
            expect(stopped.exitCode, JSON.stringify(stopped)).toBe(0);
            expect(Date.now() - stopStarted).toBeLessThan(10000);
          } finally {
            await runCli("session", "stop", session).catch(() => {});
          }
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  150000,
);

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "keeps scripted evaluate edits/clicks out of human intervention, reports hidden targets before RPC timeout, lets tab management escape failed-load agent tabs, and completes slow links in a minimized Agent Window",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-eval-coop-"));
    const executable = path.resolve(process.env.BSK_TEST_CLI ?? defaultCli);
    const fixtureHome = path.join(directory, "user");
    const env = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      KIMI_CODE_HOME: path.join(fixtureHome, ".kimi-code"),
      HERMES_HOME: path.join(fixtureHome, ".hermes"),
      DSH_HOME: path.join(fixtureHome, ".dsh"),
      CLAUDE_CONFIG_DIR: path.join(fixtureHome, ".claude"),
      CODEX_HOME: path.join(fixtureHome, ".codex"),
      BSK_HOME: path.join(directory, "state"),
      BSK_AUTO_START: "0",
      BSK_AUTO_UPDATE: "off",
    };
    for (const key of [
      "BSK_SESSION",
      "BSK_SCOPE",
      "CLAUDE_CODE_AGENT_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CURSOR_TRACE_ID",
      "DSH_SESSION_ID",
    ]) {
      delete (env as NodeJS.ProcessEnv)[key];
    }

    const daemon = spawn(executable, ["daemon", "start", "--foreground", "--port", "0"], {
      env,
      stdio: "ignore",
    });

    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      if (request.url?.startsWith("/healthy")) {
        response.end("<!doctype html><title>Healthy</title><h1>Healthy Recovery Tab</h1>");
        return;
      }
      if (request.url?.startsWith("/links")) {
        response.end(
          '<!doctype html><title>Links</title><a id="slow" href="/slow">Open report</a>',
        );
        return;
      }
      if (request.url?.startsWith("/slow")) {
        setTimeout(
          () =>
            response.end(
              `<!doctype html><title>Report</title><button id="next" onclick="this.textContent='Opened'">Open</button>`,
            ),
          2000,
        );
        return;
      }
      response.end(`<!doctype html>
        <title>Editor Regression</title>
        <input id="title" aria-label="Title" value="">
        <div id="editor" contenteditable="true" style="min-height:40px;border:1px solid #ccc"><p>Initial</p></div>
        <label id="agree-label"><input id="agree-cb" type="checkbox" style="display:none"><span>Agree terms</span></label>
        <input id="visible-cb" type="checkbox" aria-label="Visible check">
        <input id="opt-radio" type="radio" name="orig" aria-label="Original">
        <a id="broken-link" href="http://127.0.0.1:${closedPort}/">Open dead page</a>
        <script>
          document.getElementById('title').addEventListener('input', (e) => {
            const el = e.target;
            if (el.value !== el.value.trim()) el.value = el.value.trim();
          });
        </script>`);
    });

    const runCli = async (...args: string[]) => {
      try {
        const { stdout } = await promisify(execFile)(executable, [...args, "--json"], {
          env,
          timeout: 45000,
        });
        return { exitCode: 0, body: JSON.parse(stdout) };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string };
        if (failed.stdout) {
          return { exitCode: failed.code ?? 1, body: JSON.parse(failed.stdout) };
        }
        throw error;
      }
    };

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const serverPort = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${serverPort}`;
      let wsPort = 0;
      await expect
        .poll(
          async () => {
            try {
              wsPort = JSON.parse(
                await readFile(path.join(env.BSK_HOME, "daemon.json"), "utf8"),
              ).ws_port;
              return wsPort;
            } catch {
              return 0;
            }
          },
          { timeout: 15000 },
        )
        .toBeGreaterThan(0);

      const { copyPairingExtension, pairLocalBrowser } = await import(
        new URL("../../../../evals/browser/local-pairing.mjs", import.meta.url).href
      );
      const distPath = fileURLToPath(new URL("../../dist/chrome-mv3", import.meta.url));
      const extension = await copyPairingExtension(
        distPath,
        path.join(directory, "extension"),
        wsPort,
      );
      const manifestPath = path.join(extension, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.name = "BrowserSkill scripted input & failed-load tabs regression";
      await writeFile(manifestPath, JSON.stringify(manifest));

      const { withChrome } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );

      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: extension,
          extensionViaCdp: process.env.BSK_TEST_LOAD_CDP === "1",
          deviceScale: 1,
          zoom: 1,
        },
        async (send: BrowserSend) => {
          const worker = await attachVideoBackground(send, manifest.name);
          await pairLocalBrowser(send, { executable, env, worker });
          await expect
            .poll(async () => (await runCli("browsers")).body.length, { timeout: 15000 })
            .toBeGreaterThan(0);

          const started = await runCli("session", "start");
          expect(started.exitCode).toBe(0);
          const session = started.body.session_id as string;
          const scope = ["--session", session];

          try {
            const nav = await runCli("navigate", `${baseUrl}/`, ...scope);
            expect(nav.exitCode, JSON.stringify(nav)).toBe(0);
            const failedTabId = nav.body.tab_id as number;

            // 1. `bsk evaluate` calling `document.execCommand` on contenteditable/input
            // and `.click()` on checkbox/label/radio must NOT trigger false `human_intervention`.
            let synced = await runCli("sync", ...scope);
            expect(synced.exitCode, JSON.stringify(synced)).toBe(0);

            const evalEditor = await runCli(
              "evaluate",
              `(() => {
                const ed = document.getElementById('editor');
                ed.focus();
                document.execCommand('selectAll', false, null);
                document.execCommand('delete', false, null);
                document.execCommand('insertHTML', false, '<p>Body</p><p>Slot</p>');
                return ed.querySelectorAll('p').length;
              })()`,
              "--context",
              synced.body.context_id,
              "--observation",
              synced.body.observation_id,
              ...scope,
            );
            expect(evalEditor.exitCode, JSON.stringify(evalEditor)).toBe(0);
            expect(evalEditor.body).toMatchObject({ ok: true, value: 2 });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            synced = await runCli("sync", ...scope);
            expect(synced.exitCode, JSON.stringify(synced)).toBe(0);
            const evalControls = await runCli(
              "evaluate",
              `(() => {
                const title = document.getElementById('title');
                title.focus();
                document.execCommand('insertText', false, '  Draft  ');
                const cb = document.getElementById('agree-cb');
                cb.click();
                const radio = document.getElementById('opt-radio');
                radio.click();
                return { title: title.value, checked: cb.checked, radio: radio.checked };
              })()`,
              "--context",
              synced.body.context_id,
              "--observation",
              synced.body.observation_id,
              ...scope,
            );
            expect(evalControls.exitCode, JSON.stringify(evalControls)).toBe(0);
            expect(evalControls.body).toMatchObject({
              ok: true,
              value: { title: "Draft", checked: true, radio: true },
            });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            synced = await runCli("sync", ...scope);
            expect(synced.exitCode, JSON.stringify(synced)).toBe(0);
            const evalLabel = await runCli(
              "evaluate",
              `(() => {
                document.getElementById('agree-label').click();
                return document.getElementById('agree-cb').checked;
              })()`,
              "--context",
              synced.body.context_id,
              "--observation",
              synced.body.observation_id,
              ...scope,
            );
            expect(evalLabel.exitCode, JSON.stringify(evalLabel)).toBe(0);
            expect(evalLabel.body).toMatchObject({ ok: true, value: false });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            // 2. Genuine human interaction (unarmed native click on checkbox and native typing)
            // must STILL be detected as human intervention.
            const { targetInfos } = (await send("Target.getTargets")) as {
              targetInfos: { targetId: string; type: string; url: string }[];
            };
            const pageTarget = targetInfos.find(
              (target) => target.type === "page" && target.url === `${baseUrl}/`,
            );
            expect(pageTarget).toBeDefined();
            const { sessionId: humanSession } = (await send("Target.attachToTarget", {
              targetId: pageTarget!.targetId,
              flatten: true,
            })) as { sessionId: string };
            try {
              await send("Page.bringToFront", {}, humanSession);
              const cbPoint = (await send(
                "Runtime.evaluate",
                {
                  expression:
                    "(() => { const r = document.getElementById('visible-cb').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
                  returnByValue: true,
                },
                humanSession,
              )) as { result: { value: { x: number; y: number } } };
              await send(
                "Input.dispatchMouseEvent",
                { type: "mousePressed", button: "left", clickCount: 1, ...cbPoint.result.value },
                humanSession,
              );
              await send(
                "Input.dispatchMouseEvent",
                { type: "mouseReleased", button: "left", clickCount: 1, ...cbPoint.result.value },
                humanSession,
              );
              const blockedByHumanClick = await runCli(
                "evaluate",
                "1 + 1",
                "--unverified",
                ...scope,
              );
              expect(blockedByHumanClick.exitCode).not.toBe(0);
              expect(blockedByHumanClick.body.data?.reason).toBe("human_intervention");

              await new Promise((resolve) => setTimeout(resolve, 2200));
              synced = await runCli("sync", ...scope);
              expect(synced.exitCode, JSON.stringify(synced)).toBe(0);

              await send(
                "Runtime.evaluate",
                { expression: "document.getElementById('editor').focus()" },
                humanSession,
              );
              await send(
                "Input.dispatchKeyEvent",
                { type: "keyDown", key: "z", text: "z", unmodifiedText: "z" },
                humanSession,
              );
              await send("Input.dispatchKeyEvent", { type: "keyUp", key: "z" }, humanSession);
              const blockedByHumanTyping = await runCli(
                "evaluate",
                "1 + 1",
                "--unverified",
                ...scope,
              );
              expect(blockedByHumanTyping.exitCode).not.toBe(0);
              expect(blockedByHumanTyping.body.data?.reason).toBe("human_intervention");
            } finally {
              await send("Target.detachFromTarget", { sessionId: humanSession });
            }

            // Blur editing & wait past quiet window, then sync back to agent control.
            await new Promise((resolve) => setTimeout(resolve, 3200));
            synced = await runCli("sync", ...scope);
            expect(synced.exitCode, JSON.stringify(synced)).toBe(0);

            // 3. Clicking a permanently hidden target (`#agree-cb`) returns structured
            // `target_hidden` within the bounded default readiness window (5s) and before
            // explicit `--timeout` instead of losing the race to Daemon's RPC timeout.
            const defaultHiddenStart = Date.now();
            const defaultHidden = await runCli("click", "#agree-cb", ...scope);
            const defaultHiddenElapsed = Date.now() - defaultHiddenStart;
            expect(defaultHidden.exitCode).not.toBe(0);
            expect(defaultHiddenElapsed).toBeLessThan(12000);
            expect(defaultHidden.body.code).toBe("timeout");
            expect(defaultHidden.body.data).toMatchObject({
              reason: "target_hidden",
              effect_state: "none",
            });
            expect((await runCli("ledger", "status", ...scope)).body.frozen).toBe(false);

            const explicitHidden = await runCli(
              "click",
              "#agree-cb",
              "--timeout",
              "1500ms",
              ...scope,
            );
            expect(explicitHidden.exitCode).not.toBe(0);
            expect(explicitHidden.body.code).toBe("timeout");
            expect(explicitHidden.body.data).toMatchObject({
              reason: "target_hidden",
              effect_state: "none",
            });

            // 4. An agent-created tab stuck on a settled `page_load_failed` error page
            // must not deadlock `tab create`, `tab select`, or `tab close`.
            const clickedBroken = await runCli("click", "#broken-link", ...scope);
            expect(clickedBroken.exitCode, JSON.stringify(clickedBroken)).toBe(0);
            await expect
              .poll(
                async () => {
                  const targets = (await send("Target.getTargets")) as {
                    targetInfos: { type: string; url: string }[];
                  };
                  return targets.targetInfos.some(
                    (info) =>
                      info.type === "page" &&
                      (info.url.includes("chromewebdata") || info.url.includes(`:${closedPort}/`)),
                  );
                },
                { timeout: 10000 },
              )
              .toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 150));

            const created = await runCli("tab", "create", "--url", `${baseUrl}/healthy`, ...scope);
            expect(created.exitCode, JSON.stringify(created)).toBe(0);
            const healthyTabId = created.body.tab_id as number;
            expect(healthyTabId).not.toBe(failedTabId);

            const healthySync = await runCli(
              "sync",
              "--full",
              "--tab-id",
              String(healthyTabId),
              ...scope,
            );
            expect(healthySync.exitCode, JSON.stringify(healthySync)).toBe(0);
            expect(healthySync.body.vom).toContain("Healthy Recovery Tab");

            const selectedFailed = await runCli("tab", "select", String(failedTabId), ...scope);
            expect(selectedFailed.exitCode, JSON.stringify(selectedFailed)).toBe(0);

            const selectedHealthy = await runCli("tab", "select", String(healthyTabId), ...scope);
            expect(selectedHealthy.exitCode, JSON.stringify(selectedHealthy)).toBe(0);

            const closedFailed = await runCli("tab", "close", String(failedTabId), ...scope);
            expect(closedFailed.exitCode, JSON.stringify(closedFailed)).toBe(0);

            // 5. Chrome answers page commands only once a pending navigation commits. In a
            // hidden Agent Window that delays the command that turns focus emulation off,
            // which must not turn a delivered click or Enter into `input_cleanup_failed`.
            const evaluateIn = async <T>(expression: string, sessionId: string) => {
              const reply = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
                "Runtime.evaluate",
                { expression, returnByValue: true, awaitPromise: true },
                sessionId,
              );
              expect(reply.exceptionDetails).toBeUndefined();
              return reply.result.value;
            };
            const succeed = async (...args: string[]) => {
              const reply = await runCli(...args, ...scope);
              expect(reply.exitCode, JSON.stringify({ args, reply })).toBe(0);
              return reply;
            };
            await evaluateIn(
              `chrome.tabs.get(${healthyTabId}).then(tab =>
                chrome.windows.update(tab.windowId, { state: "minimized" })).then(() => true)`,
              worker.sessionId,
            );
            for (const action of [
              ["click", "#slow"],
              ["press", "Enter", "--selector", "#slow"],
            ]) {
              await succeed("sync");
              await succeed("navigate", `${baseUrl}/links`);
              await succeed("sync");
              const { targetInfos: pages } = await send<{
                targetInfos: { targetId: string; url: string }[];
              }>("Target.getTargets");
              const page = pages.find((target) => target.url === `${baseUrl}/links`);
              expect(page).toBeDefined();
              const { sessionId: observer } = await send<{ sessionId: string }>(
                "Target.attachToTarget",
                { targetId: page!.targetId, flatten: true },
              );
              // Focus emulation makes a hidden page report "visible", so this shows a leak.
              const pageState = () =>
                evaluateIn(
                  "({ path: location.pathname, visibility: document.visibilityState })",
                  observer,
                );
              try {
                expect(await pageState()).toEqual({ path: "/links", visibility: "hidden" });
                await succeed(...action);
                expect((await succeed("ledger", "status")).body.frozen).toBe(false);

                // The delayed command still reaches the next page before any later action.
                await succeed("sync");
                expect(await pageState()).toEqual({ path: "/slow", visibility: "hidden" });
                await succeed("click", "#next");
                expect(
                  await evaluateIn("document.querySelector('#next').textContent", observer),
                ).toBe("Opened");
              } finally {
                await send("Target.detachFromTarget", { sessionId: observer });
              }
            }
          } finally {
            await runCli("session", "stop", session).catch(() => {});
          }
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  120000,
);

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "preserves hover menus into sync, recovers pending tab new without bricking, and supports human plan, press selector+key, read --attr, and bounded get-html --full",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-hardcore-e2e-"));
    const executable = path.resolve(process.env.BSK_TEST_CLI ?? defaultCli);
    const fixtureHome = path.join(directory, "user");
    const env = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      KIMI_CODE_HOME: path.join(fixtureHome, ".kimi-code"),
      HERMES_HOME: path.join(fixtureHome, ".hermes"),
      DSH_HOME: path.join(fixtureHome, ".dsh"),
      CLAUDE_CONFIG_DIR: path.join(fixtureHome, ".claude"),
      CODEX_HOME: path.join(fixtureHome, ".codex"),
      BSK_HOME: path.join(directory, "state"),
      BSK_AUTO_START: "0",
      BSK_AUTO_UPDATE: "off",
    };
    for (const key of [
      "BSK_SESSION",
      "BSK_SCOPE",
      "CLAUDE_CODE_AGENT_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CURSOR_TRACE_ID",
      "DSH_SESSION_ID",
    ]) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
    const daemon = spawn(executable, ["daemon", "start", "--foreground", "--port", "0"], {
      env,
      stdio: "ignore",
    });
    const pendingResponses: Array<() => void> = [];
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      const reqUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/slow-pending") {
        // Hold headers for 4s so `bsk tab new` returns while the tab is still pending/unobservable.
        const finish = () => {
          if (!response.writableEnded) {
            response.end("<!doctype html><h1>Slow Pending Finished</h1>");
          }
        };
        const timer = setTimeout(finish, 4000);
        pendingResponses.push(() => {
          clearTimeout(timer);
          finish();
        });
        return;
      }
      if (reqUrl.pathname === "/makeup") {
        response.end("<!doctype html><h1>Makeup Category</h1>");
        return;
      }
      if (reqUrl.pathname === "/skincare") {
        response.end("<!doctype html><h1>Skincare Category</h1>");
        return;
      }
      if (reqUrl.pathname === "/search") {
        const q = reqUrl.searchParams.get("q") ?? "";
        response.end(
          `<!doctype html><h1>Search: ${q}</h1><main><a href="/items/1">Item One</a><a href="/items/2">Item Two</a></main>`,
        );
        return;
      }
      if (reqUrl.pathname === "/delayed-commit") {
        // Commit ~150ms after `bsk tab new` returns so real Page.frameNavigated -> invalidate(tabId) fires.
        const finish = () => {
          if (!response.writableEnded) {
            response.end("<!doctype html><h1>Delayed Commit Page</h1>");
          }
        };
        const timer = setTimeout(finish, 150);
        pendingResponses.push(() => {
          clearTimeout(timer);
          finish();
        });
        return;
      }
      if (reqUrl.pathname === "/fast") {
        response.end("<!doctype html><h1>Fast Tab Page</h1>");
        return;
      }
      if (reqUrl.pathname === "/recovered") {
        response.end("<!doctype html><h1>Recovered Navigation</h1>");
        return;
      }
      if (reqUrl.pathname === "/huge") {
        response.end(
          `<!doctype html><html><body><h1>Huge HTML</h1><p>${"x".repeat(48 * 1024)}</p></body></html>`,
        );
        return;
      }
      response.end(`<!doctype html>
        <style>
          .menu-bar { display: flex; gap: 24px; padding: 16px; }
          .menu { position: relative; display: inline-block; }
          .menu-trigger { display: inline-block; padding: 8px 16px; background: #eee; }
          .css-sub { display: none; position: absolute; top: 100%; left: 0; background: #fff; border: 1px solid #999; padding: 8px; }
          .css-menu:hover .css-sub { display: block; }
          .js-sub { display: none; position: absolute; top: 100%; left: 0; background: #fff; border: 1px solid #999; padding: 8px; }
          .js-sub.open { display: block; }
        </style>
        <h1>Storefront</h1>
        <nav class="menu-bar">
          <div class="menu css-menu">
            <a id="css-trigger" class="menu-trigger" href="/beauty">Beauty CSS</a>
            <div class="css-sub"><a id="css-makeup" href="/makeup">CSS Makeup</a></div>
          </div>
          <div id="js-menu" class="menu">
            <a id="js-trigger" class="menu-trigger" href="/care">Beauty JS</a>
            <div id="js-sub" class="js-sub"><a id="js-skincare" href="/skincare">JS Skincare</a></div>
          </div>
        </nav>
        <form action="/search">
          <input id="search" name="q" aria-label="Search store" />
        </form>
        <main>
          <a href="/org/repo-alpha">Repo Alpha</a>
          <a href="/org/repo-beta">Repo Beta</a>
        </main>
        <script>
          const jsMenu = document.getElementById('js-menu');
          const jsSub = document.getElementById('js-sub');
          let timer = null;
          jsMenu.addEventListener('mouseenter', () => {
            timer = setTimeout(() => jsSub.classList.add('open'), 280);
          });
          jsMenu.addEventListener('mouseleave', () => {
            if (timer) clearTimeout(timer);
            timer = null;
            jsSub.classList.remove('open');
          });
        </script>`);
    });

    const runRaw = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await promisify(execFile)(executable, args, {
          env,
          timeout: 25000,
        });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string; stderr?: string };
        return {
          exitCode: failed.code ?? 1,
          stdout: failed.stdout ?? "",
          stderr: failed.stderr ?? "",
        };
      }
    };
    const runJson = async (...args: string[]) => {
      const res = await runRaw(...args, "--json");
      return { ...res, body: res.stdout ? JSON.parse(res.stdout) : null };
    };

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      let port = 0;
      await expect
        .poll(
          async () => {
            try {
              port = JSON.parse(
                await readFile(path.join(env.BSK_HOME, "daemon.json"), "utf8"),
              ).ws_port;
              return port;
            } catch {
              return 0;
            }
          },
          { timeout: 15000 },
        )
        .toBeGreaterThan(0);

      const { copyPairingExtension, pairLocalBrowser } = await import(
        new URL("../../../../evals/browser/local-pairing.mjs", import.meta.url).href
      );
      const distPath = fileURLToPath(new URL("../../dist/chrome-mv3", import.meta.url));
      const extension = await copyPairingExtension(
        distPath,
        path.join(directory, "extension"),
        port,
      );
      const manifestPath = path.join(extension, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.name = "BrowserSkill hardcore regressions e2e";
      await writeFile(manifestPath, JSON.stringify(manifest));
      const { withChrome } = await import(
        new URL(
          "../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );

      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          extensionPath: extension,
          extensionViaCdp: process.env.BSK_TEST_LOAD_CDP === "1",
          deviceScale: 1,
          zoom: 1,
        },
        async (send: BrowserSend) => {
          const worker = await attachVideoBackground(send, manifest.name);
          await pairLocalBrowser(send, { executable, env, worker });
          await expect
            .poll(async () => (await runJson("browsers")).body.length, { timeout: 15000 })
            .toBeGreaterThan(0);

          const scope = ["--scope", "hardcore-e2e"];
          try {
            // 1. Hover persistence (Issue 3): both pure CSS `:hover` and 280ms JS `mouseenter`
            // dropdowns stay open into `bsk sync --find` and remain clickable in background Agent Window.
            const opened = await runJson("open", `${baseUrl}/`, ...scope);
            expect(opened.exitCode, JSON.stringify(opened)).toBe(0);
            const originTabId = opened.body.tab_id as number;

            const cssHover = await runRaw("hover", "#css-trigger", ...scope);
            expect(cssHover.exitCode, cssHover.stderr).toBe(0);
            const cssSync = await runRaw("sync", "--find", "CSS Makeup", ...scope);
            expect(cssSync.exitCode, cssSync.stderr).toBe(0);
            const cssRef = cssSync.stdout.match(/(@e\d+) link "CSS Makeup"/)?.[1];
            expect(cssRef, cssSync.stdout).toBeDefined();
            const cssClick = await runRaw("click", cssRef!, ...scope);
            expect(cssClick.exitCode, cssClick.stderr).toBe(0);
            const makeupSync = await runRaw("sync", ...scope);
            expect(makeupSync.stdout).toContain("Makeup Category");

            expect((await runRaw("open", `${baseUrl}/`, ...scope)).exitCode).toBe(0);
            const jsHover = await runRaw("hover", "#js-trigger", ...scope);
            expect(jsHover.exitCode, jsHover.stderr).toBe(0);
            const jsSync = await runRaw("sync", "--find", "JS Skincare", ...scope);
            expect(jsSync.exitCode, jsSync.stderr).toBe(0);
            const jsRef = jsSync.stdout.match(/(@e\d+) link "JS Skincare"/)?.[1];
            expect(jsRef, jsSync.stdout).toBeDefined();
            const jsClick = await runRaw("click", jsRef!, ...scope);
            expect(jsClick.exitCode, jsClick.stderr).toBe(0);
            const skincareSync = await runRaw("sync", ...scope);
            expect(skincareSync.stdout).toContain("Skincare Category");

            // 2. Human `bsk plan` + `press '#search' Enter` (Issues 5 & 7).
            expect((await runRaw("open", `${baseUrl}/`, ...scope)).exitCode).toBe(0);
            const planRes = await runRaw(
              "plan",
              ...scope,
              "--",
              "fill",
              "#search",
              "lipstick",
              "press",
              "#search",
              "Enter",
            );
            expect(planRes.exitCode, `${planRes.stdout}\n${planRes.stderr}`).toBe(0);
            expect(planRes.stdout).toMatch(/^\[plan ok completed=2\/2 /);
            expect(planRes.stdout).toContain("[state ");
            expect(planRes.stdout).toContain("obs=o");
            expect(planRes.stdout).not.toContain('"frame_gaps"');
            expect(planRes.stdout).toContain("Search: lipstick");

            // 3. `bsk read --selector 'main a' --attr href` + bounded `bsk get-html --full` (Issue 6).
            const readRes = await runRaw(
              "read",
              "--selector",
              "main a",
              "--attr",
              "href",
              ...scope,
            );
            expect(readRes.exitCode, readRes.stderr).toBe(0);
            expect(readRes.stdout).toContain('href="/items/1"');
            expect(readRes.stdout).toContain('href="/items/2"');

            expect((await runRaw("open", `${baseUrl}/huge`, ...scope)).exitCode).toBe(0);
            const hugeHuman = await runRaw("get-html", "--full", ...scope);
            expect(hugeHuman.exitCode, hugeHuman.stderr).toBe(0);
            expect(hugeHuman.stdout.length).toBeLessThanOrEqual(32 * 1024 + 2);
            expect(hugeHuman.stderr).toContain("HTML stdout capped at 32768");

            const outFile = path.join(directory, "huge.html");
            const hugeOut = await runRaw("get-html", "--full", "--out", outFile, ...scope);
            expect(hugeOut.exitCode, hugeOut.stderr).toBe(0);
            expect((await readFile(outFile, "utf8")).length).toBeGreaterThan(48 * 1024);

            // 4. `bsk tab new <pending-url>` must never brick the session (Issue 4).
            expect((await runRaw("open", `${baseUrl}/`, ...scope)).exitCode).toBe(0);
            const pendingNew = await runJson("tab", "new", `${baseUrl}/slow-pending`, ...scope);
            expect(pendingNew.exitCode, JSON.stringify(pendingNew)).toBe(0);
            const pendingTabId = pendingNew.body.tab_id as number;
            expect(pendingTabId).not.toBe(originTabId);

            // Immediately switch back to origin tab and close pending tab while still loading.
            const selBack = await runRaw("tab", "select", String(originTabId), ...scope);
            expect(selBack.exitCode, selBack.stderr).toBe(0);
            const closePending = await runRaw("tab", "close", String(pendingTabId), ...scope);
            expect(closePending.exitCode, closePending.stderr).toBe(0);

            // Verify real async commit (~150ms) firing Page.frameNavigated -> controller.invalidate(tabId)
            // after `bsk tab new` returns still allows `tab select`, `tab close`, and `open` without sync.
            const delayedNew = await runJson("tab", "new", `${baseUrl}/delayed-commit`, ...scope);
            expect(delayedNew.exitCode, JSON.stringify(delayedNew)).toBe(0);
            const delayedTabId = delayedNew.body.tab_id as number;
            await new Promise((resolve) => setTimeout(resolve, 350));
            const switchBack = await runRaw("tab", "select", String(originTabId), ...scope);
            expect(switchBack.exitCode, switchBack.stderr).toBe(0);
            const closeDelayed = await runRaw("tab", "close", String(delayedTabId), ...scope);
            expect(closeDelayed.exitCode, closeDelayed.stderr).toBe(0);

            const delayedForOpen = await runJson(
              "tab",
              "new",
              `${baseUrl}/delayed-commit`,
              ...scope,
            );
            expect(delayedForOpen.exitCode, JSON.stringify(delayedForOpen)).toBe(0);
            const delayedOpenTabId = delayedForOpen.body.tab_id as number;
            await new Promise((resolve) => setTimeout(resolve, 350));
            const openOnDelayed = await runRaw("open", `${baseUrl}/recovered`, ...scope);
            expect(openOnDelayed.exitCode, openOnDelayed.stderr).toBe(0);
            expect(openOnDelayed.stdout).toContain("Recovered Navigation");
            const closeDelayedOpen = await runRaw(
              "tab",
              "close",
              String(delayedOpenTabId),
              ...scope,
            );
            expect(closeDelayedOpen.exitCode, closeDelayedOpen.stderr).toBe(0);
          } finally {
            await runRaw("close", ...scope).catch(() => {});
          }
        },
      );
    } finally {
      for (const finish of pendingResponses) finish();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill();
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  120000,
);

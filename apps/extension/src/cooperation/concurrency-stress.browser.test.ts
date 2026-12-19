// @vitest-environment node
// Real CLI, daemon, and extension concurrency stress test with isolated runtime state.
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

const execFileAsync = promisify(execFile);

const defaultCli = fileURLToPath(
  new URL(
    `../../../../target/debug/bsk${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "handles 5 concurrent heavy-SPA sessions plus in-flight navigation cancellation without timeouts or leaked windows",
  async () => {
    // Keep the daemon's Unix socket path below macOS's length limit.
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-stress-"));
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

    const slowTimers = new Set<ReturnType<typeof setTimeout>>();
    const server = createServer((request, response) => {
      const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (parsedUrl.pathname === "/slow-nav") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        const timer = setTimeout(() => {
          slowTimers.delete(timer);
          if (!response.writableEnded) {
            response.end("<!doctype html><p>slow loaded</p>");
          }
        }, 8_000);
        slowTimers.add(timer);
        request.on("close", () => {
          clearTimeout(timer);
          slowTimers.delete(timer);
        });
        return;
      }
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      const rawIdx = parsedUrl.searchParams.get("w") ?? "0";
      const workerIdx = /^\d+$/.test(rawIdx) ? rawIdx : "0";
      response.end(`<!doctype html>
        <title>Concurrency Stress ${workerIdx}</title>
        <button id="save-btn" type="button">Save ${workerIdx}</button>
        <div id="cards"></div>
        <script>
          window.__clicks = 0;
          document.getElementById("save-btn").addEventListener("click", () => {
            window.__clicks += 1;
          });
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(".card{padding:4px} .card:focus-within{outline:1px solid blue}");
          const cards = document.getElementById("cards");
          for (let i = 0; i < 300; i += 1) {
            const host = document.createElement("div");
            host.className = "card-host";
            const root = host.attachShadow({ mode: "open" });
            root.adoptedStyleSheets = [sheet];
            root.innerHTML = '<div class="card"><button type="button">Item ' + i + '</button></div>';
            cards.appendChild(host);
          }
        </script>`);
    });

    const allOutputs: string[] = [];
    const runCli = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync(executable, [...args, "--json"], {
          env,
          timeout: 60_000,
        });
        const raw = `${stdout ?? ""}\n${stderr ?? ""}`;
        allOutputs.push(raw);
        return { exitCode: 0, body: JSON.parse(stdout), raw };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string; stderr?: string };
        const raw = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
        allOutputs.push(raw);
        if (failed.stdout) {
          return { exitCode: failed.code ?? 1, body: JSON.parse(failed.stdout), raw };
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
          { timeout: 15_000 },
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
      manifest.name = "BrowserSkill 5-session concurrency stress regression";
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
            .poll(async () => (await runCli("browsers")).body.length, { timeout: 15_000 })
            .toBeGreaterThan(0);

          const evaluateWorker = async <T>(expression: string) => {
            const reply = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              { expression, returnByValue: true, awaitPromise: true },
              worker.sessionId,
            );
            expect(reply.exceptionDetails).toBeUndefined();
            return reply.result.value;
          };

          const initialWindowCount = await evaluateWorker<number>(
            "chrome.windows.getAll().then(ws => ws.length)",
          );

          const startedSessions = new Set<string>();
          const runWorker = async (idx: number) => {
            const started = await runCli("session", "start");
            expect(started.exitCode, started.raw).toBe(0);
            const sessionId = started.body.session_id as string;
            expect(sessionId).toEqual(expect.any(String));
            startedSessions.add(sessionId);
            const scope = ["--session", sessionId];

            const nav = await runCli("navigate", `${baseUrl}/?w=${idx}`, ...scope);
            expect(nav.exitCode, nav.raw).toBe(0);

            const synced = await runCli("sync", ...scope);
            expect(synced.exitCode, synced.raw).toBe(0);
            expect(synced.body.context_id).toEqual(expect.any(String));
            expect(synced.body.observation_id).toEqual(expect.any(String));

            const clicked = await runCli("click", "#save-btn", ...scope);
            expect(clicked.exitCode, clicked.raw).toBe(0);

            const shot = await runCli("screenshot", ...scope);
            expect(shot.exitCode, shot.raw).toBe(0);
            expect(shot.body.path).toEqual(expect.any(String));
            expect(shot.body.byte_size).toBeGreaterThan(0);
            await rm(String(shot.body.path), { force: true });

            const followUpSync = await runCli("sync", ...scope);
            expect(followUpSync.exitCode, followUpSync.raw).toBe(0);
            expect(followUpSync.body.context_id).toEqual(expect.any(String));

            const evaluated = await runCli(
              "evaluate",
              "({ clicks: window.__clicks, shadows: document.querySelectorAll('.card-host').length })",
              "--unverified",
              ...scope,
            );
            expect(evaluated.exitCode, evaluated.raw).toBe(0);
            expect(evaluated.body).toMatchObject({
              ok: true,
              value: { clicks: 1, shadows: 300 },
            });

            const stopped = await runCli("session", "stop", sessionId);
            expect(stopped.exitCode, stopped.raw).toBe(0);
            startedSessions.delete(sessionId);
          };

          const runCancelledSlowNav = async () => {
            const started = await runCli("session", "start");
            expect(started.exitCode, started.raw).toBe(0);
            const sessionId = started.body.session_id as string;
            startedSessions.add(sessionId);
            const child = spawn(
              executable,
              ["navigate", `${baseUrl}/slow-nav`, "--session", sessionId, "--json"],
              { env, stdio: ["ignore", "pipe", "pipe"] },
            );
            let navOut = "";
            child.stdout.on("data", (chunk) => {
              navOut += String(chunk);
            });
            child.stderr.on("data", (chunk) => {
              navOut += String(chunk);
            });
            await new Promise((resolve) => setTimeout(resolve, 400));
            child.kill("SIGINT");
            await Promise.race([
              once(child, "exit"),
              new Promise((resolve) => setTimeout(resolve, 5_000)),
            ]);
            allOutputs.push(navOut);

            const stopped = await runCli("session", "stop", sessionId);
            expect(stopped.exitCode, stopped.raw).toBe(0);
            startedSessions.delete(sessionId);
          };

          try {
            await Promise.all([
              ...Array.from({ length: 5 }, (_, idx) => runWorker(idx)),
              runCancelledSlowNav(),
            ]);

            const finalStatus = await runCli("status");
            expect(finalStatus.exitCode, finalStatus.raw).toBe(0);
            expect(finalStatus.body.sessions).toHaveLength(0);

            await expect
              .poll(() => evaluateWorker<number>("chrome.windows.getAll().then(ws => ws.length)"), {
                timeout: 10_000,
              })
              .toBe(initialWindowCount);

            const combinedOutput = allOutputs.join("\n");
            expect(combinedOutput).not.toContain("A page frame is not responding");
            expect(combinedOutput).not.toContain("cancel_cleanup_timeout");
            expect(combinedOutput).not.toContain("Background execution cleanup timed out");
          } finally {
            await Promise.all(
              Array.from(startedSessions, (sessionId) =>
                runCli("session", "stop", sessionId).catch(() => {}),
              ),
            );
          }
        },
      );
    } finally {
      for (const timer of slowTimers) clearTimeout(timer);
      slowTimers.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill("SIGTERM");
        await Promise.race([
          exited,
          new Promise<void>((resolve) =>
            setTimeout(() => {
              if (daemon.exitCode === null && daemon.signalCode === null) {
                daemon.kill("SIGKILL");
              }
              resolve();
            }, 5_000),
          ),
        ]);
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

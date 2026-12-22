// @vitest-environment node
// BSK_TEST_CHROME=/path/to/chrome runs against a disposable browser/profile.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;

const entry = `
import { ChromiumCdp } from '@/browser-driver/chromium-cdp';
import { DEFAULT_INTERACTION_PREFERENCES, InteractionPreferenceStore } from '@/lib/interaction-preferences';
import { SessionManager } from '@/session-manager/manager';
import { attachSessionEventHandler } from '@/session-manager/event-handler';
import { OrphanAgentWindowLedger } from '@/session-manager/orphan-window-ledger';
import { ReusableAgentWindowLedger } from '@/session-manager/reusable-window-ledger';
import { AgentWindowRouting } from '@/session-manager/window-routing';
import { handleSessionStart, handleSessionStop } from '@/tools/session';
import { handleSnapshot } from '@/tools/observation';
import { handleTabBorrow, handleTabCreate, handleTabList, handleTabReturn } from '@/tools/tabs';
const check = (ok, message) => { if (!ok) throw new Error(message); };
const ok = (result) => { check(!result.code, JSON.stringify(result)); return result; };
const wait = async (fn) => {
  const until = Date.now() + 10000;
  while (!(await fn())) {
    if (Date.now() > until) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const prefsFor = (reuseAgentWindow) => {
  const store = new InteractionPreferenceStore();
  store.ready = async () => {};
  store.readyOrFallback = async () => {};
  store.get = () => ({ ...DEFAULT_INTERACTION_PREFERENCES, reuseAgentWindow });
  return store;
};
globalThis.run = async (url) => {
  const manager = new SessionManager();
  const cdp = new ChromiumCdp(chrome.debugger);
  const router = new AgentWindowRouting(manager, chrome);
  const events = attachSessionEventHandler({ manager, transport: { send() {} }, cdp });
  const stopDeps = {
    cdp,
    tabsQuery: chrome.tabs,
    tabManagement: { tabs: chrome.tabs, windows: chrome.windows },
  };
  const evalTab = async (tabId, expression) => (await cdp.send(tabId, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  })).result.value;
  try {
    const openUserTab = async (windowId, targetUrl, makeActive) => {
      const tab = await chrome.tabs.create({ windowId, url: 'chrome://newtab/', active: false });
      await wait(async () => manager.findByWindowId(windowId)?.userAddedTabs?.has(tab.id) === true);
      await chrome.tabs.update(tab.id, { url: targetUrl, ...(makeActive ? { active: true } : {}) });
      await wait(async () => {
        const live = await chrome.tabs.get(tab.id);
        return Boolean(live.url && live.url.startsWith(targetUrl) && live.status === 'complete');
      });
      return tab;
    };
    // 1. Happy path reuse + doc identity + no eviction + implicit targeting skips user tab.
    globalThis.phase = 'happy-path';
    const s1 = ok(await handleSessionStart(manager, { session_id: 's1' }, { preferences: prefsFor(true) }));
    const winId = s1.agent_window_id;
    const userTab = await openUserTab(winId, url, true);
    await chrome.scripting.executeScript({
      target: { tabId: userTab.id },
      func: () => { window.__bskReuseMarker = 'alive-user-doc'; },
    });
    const s1Stop = ok(await handleSessionStop(manager, { session_id: 's1' }, stopDeps));
    check(s1Stop.window_released === true, 's1 did not release window');

    const s2 = ok(await handleSessionStart(manager, { session_id: 's2' }, { preferences: prefsFor(true) }));
    check(s2.agent_window_id === winId, 's2 did not reuse released window');
    const ctx2 = manager.get('s2');
    const s2Home = [...ctx2.agentCreatedTabs][0];
    check(!ctx2.agentCreatedTabs.has(userTab.id), 'pre-existing user tab became agent-owned');
    check(ctx2.userAddedTabs?.has(userTab.id) === true, 'pre-existing user tab missing from userAddedTabs');
    // Background reuse must leave the user's active tab active and home tab inactive.
    check((await chrome.tabs.get(userTab.id)).active === true, 'background reuse stole active tab');
    check((await chrome.tabs.get(s2Home)).active === false, 'background reuse activated home tab');
    router.sync();
    await new Promise((r) => setTimeout(r, 400));
    check((await chrome.tabs.get(userTab.id)).windowId === winId, 'user tab was evicted');

    const snap = ok(await handleSnapshot(manager, { session_id: 's2' }, { cdp, tabsApi: chrome.tabs }));
    check(snap.tab_id === s2Home, 'snapshot targeted pre-existing user tab instead of home tab');
    const [{ result: marker }] = await chrome.scripting.executeScript({
      target: { tabId: userTab.id },
      func: () => window.__bskReuseMarker,
    });
    check(marker === 'alive-user-doc', 'user document was reloaded or lost');

    // 1b. Pre-existing user tab keeps user scope, can be borrowed/returned in place, and re-borrowed.
    globalThis.phase = 'in-place-borrow';
    const userScope = ok(await handleTabList(manager, { session_id: 's2', scope: 'user' }, chrome.tabs));
    check(userScope.tabs.some((t) => t.tab_id === userTab.id && t.scope === 'user'), 'user tab missing from scope=user');
    const agentScope = ok(await handleTabList(manager, { session_id: 's2', scope: 'agent' }, chrome.tabs));
    check(!agentScope.tabs.some((t) => t.tab_id === userTab.id), 'unborrowed user tab leaked into scope=agent');
    const borrowed = ok(await handleTabBorrow(manager, { session_id: 's2', tab_id: userTab.id }, { cdp, approveBorrow: async () => true }));
    check(borrowed.original_window_id === winId && borrowed.agent_window_id === winId, 'in-place borrow changed window');
    check((await chrome.tabs.get(userTab.id)).windowId === winId, 'in-place borrow moved tab');
    const returned = ok(await handleTabReturn(manager, { session_id: 's2', tab_id: userTab.id }, { cdp }));
    check(returned.returned_to_window_id === winId, 'in-place return moved tab');
    check(ctx2.userAddedTabs?.has(userTab.id) === true, 'in-place return did not restore userAddedTabs');
    const userScopeAfter = ok(await handleTabList(manager, { session_id: 's2', scope: 'user' }, chrome.tabs));
    check(userScopeAfter.tabs.some((t) => t.tab_id === userTab.id), 'returned tab missing from scope=user');
    // Re-borrow in place before stopping so stopSession proves it returns in place & releases window.
    ok(await handleTabBorrow(manager, { session_id: 's2', tab_id: userTab.id }, { cdp, approveBorrow: async () => true }));
    const [{ result: markerAfterBorrow }] = await chrome.scripting.executeScript({
      target: { tabId: userTab.id },
      func: () => window.__bskReuseMarker,
    });
    check(markerAfterBorrow === 'alive-user-doc', 'in-place borrow reloaded user document');

    // 2. Toggle off opens a new window.
    globalThis.phase = 'toggle-off';
    const s2Stop = ok(await handleSessionStop(manager, { session_id: 's2' }, stopDeps));
    check(s2Stop.window_released === true, 's2 did not release window');
    const sOff = ok(await handleSessionStart(manager, { session_id: 's-off' }, { preferences: prefsFor(false) }));
    check(sOff.agent_window_id !== winId, 'toggle off still reused window');
    ok(await handleSessionStop(manager, { session_id: 's-off' }, stopDeps));

    // 3. Concurrent starts never share the same released window.
    globalThis.phase = 'concurrent';
    const [ca, cb] = await Promise.all([
      handleSessionStart(manager, { session_id: 'ca' }, { preferences: prefsFor(true) }),
      handleSessionStart(manager, { session_id: 'cb' }, { preferences: prefsFor(true) }),
    ]);
    ok(ca); ok(cb);
    check(ca.agent_window_id !== cb.agent_window_id, 'concurrent starts shared one window');
    const reused = ca.agent_window_id === winId ? 'ca' : (cb.agent_window_id === winId ? 'cb' : null);
    check(reused !== null, 'neither concurrent start reused the idle window');
    const other = reused === 'ca' ? 'cb' : 'ca';
    ok(await handleSessionStop(manager, { session_id: other }, stopDeps));

    // 4. Closing pre-existing user tab does not terminate the reused session.
    globalThis.phase = 'user-tab-close';
    const extraUser = await openUserTab(winId, url, false);
    await chrome.tabs.remove(userTab.id);
    check(manager.has(reused), 'closing pre-existing user tab killed reused session');

    // 5. Simulated SW restart orphan reaping preserves reused window and in-place borrowed tab.
    globalThis.phase = 'orphan-reap';
    await manager.stageBorrowedTab(reused, { tabId: extraUser.id, originalWindowId: winId, originalIndex: 1, inPlace: true });
    await new OrphanAgentWindowLedger().readAll();
    const restarted = new SessionManager({
      orphanLedger: new OrphanAgentWindowLedger(),
      reusableLedger: new ReusableAgentWindowLedger(),
    });
    const report = await restarted.reapOrphanAgentWindows({
      queryWindowTabs: (w) => chrome.tabs.query({ windowId: w }),
      removeWindow: (w) => chrome.windows.remove(w),
      returnBorrowedTab: async () => { throw new Error('in-place borrow must not invoke returnBorrowedTab'); },
    });
    check(!report.closedWindowIds.includes(winId), 'orphan reap closed reused window');
    check(report.preservedWindowIds.includes(winId), 'orphan reap did not preserve reused window');
    check((await chrome.tabs.get(extraUser.id)).windowId === winId, 'extra user tab missing after reap');
    await manager.unstageBorrowedTab(reused, extraUser.id);

    // 5b. Post-release focus skips the released window.
    globalThis.phase = 'focus-skip';
    ok(await handleSessionStop(manager, { session_id: reused }, stopDeps));
    const focusedWin = await chrome.windows.get(winId);
    if (!focusedWin.focused) {
      manager.noteWindowFocused(winId);
      await new Promise((r) => setTimeout(r, 100));
    }
    const afterFocus = ok(await handleSessionStart(manager, { session_id: 'after-focus' }, { preferences: prefsFor(true) }));
    check(afterFocus.agent_window_id !== winId, 'focused or post-release-focused window was reused');
    ok(await handleSessionStop(manager, { session_id: 'after-focus' }, stopDeps));

    // 6. Incognito isolation.
    globalThis.phase = 'incognito';
    const priv = ok(await handleSessionStart(manager, { session_id: 'priv', incognito: true }, { preferences: prefsFor(true) }));
    check(priv.agent_window_id !== winId, 'incognito session reused normal window');
    const privTab = ok(await handleTabCreate(manager, { session_id: 'priv', url }, { cdp }));
    await wait(async () => (await chrome.tabs.get(privTab.tab_id)).status === 'complete');
    check((await evalTab(privTab.tab_id, 'location.href')).startsWith(url), 'incognito tab failed to load');
    ok(await handleSessionStop(manager, { session_id: 'priv' }, stopDeps));

    // 7. Closed candidate falls back cleanly to windows.create.
    globalThis.phase = 'closed-fallback';
    await chrome.windows.remove(winId);
    const fallback = ok(await handleSessionStart(manager, { session_id: 'fb' }, { preferences: prefsFor(true) }));
    check(fallback.agent_window_id !== winId, 'closed window reused');
    ok(await handleSessionStop(manager, { session_id: 'fb' }, stopDeps));

    return {
      reused: true,
      inPlaceBorrow: true,
      toggleOff: true,
      concurrent: true,
      userTabCloseSafe: true,
      orphanReapSafe: true,
      focusSkipped: true,
      incognitoIsolated: true,
      closedFallback: true,
    };
  } finally {
    globalThis.phase = 'cleanup';
    await cdp.detachAll();
    cdp.dispose();
    await manager.stopAll();
    events.dispose();
    router.dispose();
  }
};`;

describe.skipIf(!process.env.BSK_TEST_CHROME)("Agent Window reuse in real Chrome", () => {
  it("reuses idle released windows safely across sessions", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bsk-reuse-"));
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>Reuse fixture</title><main>Hello reuse</main>");
    });
    try {
      const require = createRequire(import.meta.url);
      const { build } = await import(
        require.resolve("vite", { paths: [require.resolve("vitest")] })
      );
      await writeFile(path.join(directory, "entry.js"), entry);
      await build({
        configFile: false,
        logLevel: "error",
        define: {
          __BSK_EXT_VERSION__: JSON.stringify("0.0.0"),
          __BSK_DAEMON_WS_URL__: JSON.stringify("ws://127.0.0.1:1"),
        },
        resolve: {
          alias: {
            "@": path.resolve("src"),
            "@browser-skill/i18n": path.resolve("../../packages/i18n/src/index.ts"),
          },
        },
        build: {
          outDir: directory,
          emptyOutDir: false,
          lib: {
            entry: path.join(directory, "entry.js"),
            formats: ["iife"],
            name: "Regression",
            fileName: () => "regression.js",
          },
        },
      });
      await writeFile(
        path.join(directory, "manifest.json"),
        JSON.stringify({
          manifest_version: 3,
          name: "Reuse regression",
          version: "1.0",
          background: { service_worker: "worker.js" },
          permissions: ["debugger", "tabs", "scripting", "storage", "webNavigation"],
          host_permissions: ["http://127.0.0.1/*"],
        }),
      );
      await writeFile(
        path.join(directory, "worker.js"),
        "chrome.runtime.onInstalled.addListener(() => {});",
      );
      await writeFile(
        path.join(directory, "regression.html"),
        '<!doctype html><script src="loader.js"></script><script src="regression.js"></script>',
      );
      await writeFile(
        path.join(directory, "loader.js"),
        "addEventListener('error', event => { globalThis.bootError = event.message; });",
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const { withChrome } = await import(
        new URL(
          "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );
      await withChrome(
        {
          executable: process.env.BSK_TEST_CHROME,
          deviceScale: 1,
          zoom: 1,
          extensionPath: directory,
        },
        async (send: Send) => {
          let origin = "";
          await expect
            .poll(
              async () => {
                const { targetInfos } = await send<{
                  targetInfos: { type: string; url: string }[];
                }>("Target.getTargets");
                const worker = targetInfos.find(
                  (t) => t.type === "service_worker" && t.url.endsWith("/worker.js"),
                );
                origin = worker ? worker.url.slice(0, -"/worker.js".length) : "";
                return origin;
              },
              { timeout: 10000 },
            )
            .not.toBe("");
          const attach = async (pageUrl: string) => {
            const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
              url: pageUrl,
            });
            const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
              targetId,
              flatten: true,
            });
            return async (expression: string) => {
              const result = await send<{ result: { value: unknown }; exceptionDetails?: unknown }>(
                "Runtime.evaluate",
                { expression, returnByValue: true, awaitPromise: true },
                sessionId,
              );
              expect(result.exceptionDetails).toBeUndefined();
              return result.result.value;
            };
          };
          // Enable incognito access on this disposable profile.
          const settings = await attach("chrome://extensions/");
          await expect
            .poll(() => settings("typeof chrome.developerPrivate"), { timeout: 5000 })
            .toBe("object");
          const extensionId = new URL(origin).host;
          await settings(
            "chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})",
          );
          await settings(
            `new Promise((resolve,reject)=>chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(extensionId)},incognitoAccess:true},()=>chrome.runtime.lastError?reject(new Error(chrome.runtime.lastError.message)):resolve(true)))`,
          );
          await expect
            .poll(
              async () => {
                const info = (await settings(
                  `new Promise(resolve=>chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extensionId)},resolve))`,
                )) as { state: string; incognitoAccess: { isActive: boolean } };
                return info.state === "ENABLED" && info.incognitoAccess.isActive;
              },
              { timeout: 10000 },
            )
            .toBe(true);

          const evaluate = await attach(`${origin}/regression.html`);
          await expect
            .poll(() => evaluate("globalThis.bootError || typeof globalThis.run"), {
              timeout: 5000,
            })
            .toBe("function");
          await evaluate(
            `globalThis.run(${JSON.stringify(url)}).then(value=>globalThis.done={value},error=>globalThis.done={error:error.stack});void 0`,
          );
          let done: { value?: unknown; error?: string } | undefined;
          let phase = "";
          await expect
            .poll(
              async () => {
                const state = (await evaluate(
                  "({done:globalThis.done,phase:globalThis.phase})",
                )) as { done: typeof done; phase: string };
                if (state.phase !== phase) {
                  phase = state.phase;
                  console.log(phase);
                }
                done = state.done;
                return done;
              },
              { timeout: 30000 },
            )
            .toBeDefined();
          expect(done?.error).toBeUndefined();
          expect(done?.value).toEqual({
            reused: true,
            inPlaceBorrow: true,
            toggleOff: true,
            concurrent: true,
            userTabCloseSafe: true,
            orphanReapSafe: true,
            focusSkipped: true,
            incognitoIsolated: true,
            closedFallback: true,
          });
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  }, 60000);
});

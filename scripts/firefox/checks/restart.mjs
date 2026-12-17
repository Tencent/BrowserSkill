// Full enhance-restart rehearsal on a throwaway profile:
// normal launch -> build windows/tabs/groups -> write managed user.js block -> quit by pid ->
// relaunch with --remote-debugging-port -> compare what came back.

import { existsSync } from "node:fs";
import { bidiServerFile } from "../lib/bidi.mjs";
import { profileLockPid, readProfilePrefs, setManagedBlock } from "../lib/firefox.mjs";
import { PROBE_ID, result } from "../lib/harness.mjs";
import {
  describeWindows,
  sleep,
  waitTabsComplete,
  webdriverFlag,
  windowSignature,
} from "./util.mjs";

const ENHANCE_PREFS = {
  "browser.sessionstore.resume_session_once": true,
  "remote.prefs.recommended": false,
};

export default {
  id: "restart",
  title: "Graceful quit + relaunch with --remote-debugging-port",
  covers: ["V1", "V3", "V5", "V6", "V11", "V15"],
  async run(ctx) {
    const mode = ctx.options.quitMode;
    const quitId = mode === "windows-rm" ? "V11" : "V6";
    const origin = ctx.server.origin;
    const u = (p) => ctx.server.url(p);
    const out = [];
    const profile = ctx.profile(`restart-${mode}`);
    const probe = ctx.newProbe();
    const { hub } = probe;

    // Phase 1: a "normal" Firefox with some real-looking state.
    const normal = await ctx.launch({ profile });
    const first = await normal.installProbe(probe);
    const w1 = await hub.call("windows.create", {
      url: [u("/page/a"), u("/page/b"), u("/page/c")],
    });
    const w2 = await hub.call("windows.create", { url: [u("/page/d"), u("/page/e")] });
    await waitTabsComplete(
      hub,
      [...w1.tabs, ...w2.tabs].map((t) => t.id),
    );
    await hub.call("tabs.update", w1.tabs[0].id, { url: u("/page/a2") });
    await waitTabsComplete(hub, [w1.tabs[0].id]);
    await hub.call("tabs.update", w1.tabs[1].id, { pinned: true });
    let groupSetup = "ok";
    try {
      const g1 = await hub.call("tabs.group", { tabIds: [w1.tabs[2].id] });
      await hub.call("tabGroups.update", g1, { title: "bsk-g1", color: "blue" });
      const g2 = await hub.call("tabs.group", { tabIds: [w2.tabs[0].id, w2.tabs[1].id] });
      await hub.call("tabGroups.update", g2, { title: "bsk-g2", color: "red" });
    } catch (e) {
      groupSetup = `failed: ${e.message}`;
    }

    const before = await describeWindows(hub, { origin });
    for (const w of before) {
      await hub.call("sessions.setWindowValue", w.windowId, "bsk", { oldWindowId: w.windowId });
      for (const t of w.tabs) {
        await hub.call("sessions.setTabValue", t.tabId, "bsk", { oldTabId: t.tabId, path: t.path });
      }
    }
    const lockBefore = normal.lock;
    // Give session store a moment to persist the extension values.
    await sleep(1500);

    setManagedBlock(profile, ENHANCE_PREFS);
    const quit = await normal.quit(mode);
    if (!quit.exited) {
      await normal.kill();
      out.push(
        result(quitId, "fail", `quit via ${mode} did not finish within timeout`, {
          quit,
          hint: "A quit confirmation or beforeunload prompt may be blocking (RestartBlocked).",
        }),
      );
      return out;
    }

    const prefsAfterQuit = readProfilePrefs(profile);
    const uuidMap = JSON.parse(prefsAfterQuit["extensions.webextensions.uuids"] ?? "{}");
    const lockAfterQuit = await profileLockPid(profile);
    const bidiFileBefore = existsSync(bidiServerFile(profile));

    // Phase 2: relaunch the way the daemon will.
    const enhanced = await ctx.launch({ profile, enhanced: true });
    let bidiOk = false;
    let webdriver = null;
    let tree = [];
    try {
      const bidi = await enhanced.openBidi();
      bidiOk = true;
      tree = (await bidi.send("browsingContext.getTree", { maxDepth: 0 })).contexts;
      webdriver = await webdriverFlag(bidi, u("/page/webdriver")).catch(
        (e) => `error: ${e.message}`,
      );
    } catch (e) {
      out.push(
        result("V3", "fail", `BiDi not usable: ${e.message}`, { bidiInfo: enhanced.bidiInfo }),
      );
    }

    const second = await enhanced.installProbe(probe);
    await sleep(1500);
    const after = await describeWindows(hub, { origin });
    const crashPages = (await hub.call("tabs.query", {}))
      .map((t) => t.url)
      .filter((url) => /^about:(sessionrestore|welcomeback)/.test(url));

    const beforeSigs = before.map(windowSignature).sort();
    const afterSigs = after.map(windowSignature).sort();
    const missing = beforeSigs.filter((s) => !afterSigs.includes(s));

    let tabValues = 0;
    let tabTotal = 0;
    let windowValues = 0;
    for (const w of after) {
      if (await hub.call("sessions.getWindowValue", w.windowId, "bsk")) windowValues += 1;
      for (const t of w.tabs) {
        tabTotal += 1;
        if (await hub.call("sessions.getTabValue", t.tabId, "bsk")) tabValues += 1;
      }
    }
    const resumeOnceNow = await enhanced.readPref("browser.sessionstore.resume_session_once");

    setManagedBlock(profile, null);
    const quit2 = await enhanced.quit(mode);
    if (!quit2.exited) await enhanced.kill();

    out.push(
      result(
        "V1",
        missing.length === 0 && crashPages.length === 0 ? "pass" : "fail",
        missing.length === 0
          ? `all ${before.length} windows restored (tabs, pinned, groups)`
          : `${missing.length}/${before.length} windows not restored as before`,
        { before: beforeSigs, after: afterSigs, crashPages, groupSetup, bidiContexts: tree.length },
      ),
    );
    out.push(
      result(
        quitId,
        quit.exited && crashPages.length === 0 ? "pass" : "fail",
        `quit via ${mode}: exited after ${quit.afterMs} ms${crashPages.length ? ", crash-restore page shown" : ""}`,
        { quit, relaunchQuit: quit2 },
      ),
    );
    if (bidiOk) {
      out.push(
        result(
          "V3",
          "pass",
          `WebDriverBiDiServer.json after ${enhanced.timings.bidiFileMs} ms, session opened`,
          {
            bidiInfo: enhanced.bidiInfo,
            fileExistedBeforeLaunch: bidiFileBefore,
            fileLeftAfterCleanQuit: quit2.bidiFileLeftBehind,
            navigatorWebdriver: webdriver,
          },
        ),
      );
    }
    const allValues = tabTotal > 0 && tabValues === tabTotal && windowValues === after.length;
    out.push(
      result(
        "V5",
        allValues ? "pass" : "warn",
        `sessions values survived: tabs ${tabValues}/${tabTotal}, windows ${windowValues}/${after.length}`,
        {
          note: "Probe is a temporary add-on reinstalled after restart; a signed, permanently installed build is the authoritative case.",
          uuidBefore: first.hello.uuid,
          uuidAfter: second.hello.uuid,
          hostPermission: first.hostPermission,
          resumeSessionOnceAfterRestore: resumeOnceNow,
          resumeSessionOnceNote:
            "user.js re-applies its prefs at every startup, so the managed block must be removed right after a successful restore.",
        },
      ),
    );
    const lockOk =
      process.platform === "win32" ? lockBefore.pid != null : lockBefore.pid === normal.spawnPid;
    const uuidOk = uuidMap[PROBE_ID] === first.hello.uuid;
    out.push(
      result(
        "V15",
        lockOk && uuidOk ? "pass" : "fail",
        `lock owner ${lockBefore.pid} via ${lockBefore.method} (spawned ${normal.spawnPid}); prefs.js uuid ${uuidOk ? "matches" : "does not match"} moz-extension origin`,
        {
          lockBefore,
          lockAfterQuit,
          uuidMap,
          helloUuid: first.hello.uuid,
          origin: first.hello.origin,
        },
      ),
    );
    return out;
  },
};

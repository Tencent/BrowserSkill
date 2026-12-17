// V2: does remote.prefs.recommended=false keep the user's prefs untouched when Firefox is started
// with --remote-debugging-port? Diffs every pref across launches, with a normal/normal run as the
// noise floor and a default enhanced run as the control.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { result } from "../lib/harness.mjs";
import { diffKeys, sleep, webdriverFlag } from "./util.mjs";

const DUMP = `
  const out = {};
  for (const n of Services.prefs.getChildList("")) {
    const t = Services.prefs.getPrefType(n);
    try {
      out[n] = t === Services.prefs.PREF_BOOL ? Services.prefs.getBoolPref(n)
        : t === Services.prefs.PREF_INT ? Services.prefs.getIntPref(n)
        : Services.prefs.getStringPref(n);
    } catch {
      out[n] = "<unreadable>";
    }
  }
  return out;`;

// Prefs that Nimbus experiments/rollouts may flip at any time after startup; they differ between
// launches for reasons unrelated to the Remote Agent.
const NIMBUS_PREFS = `
  const { FeatureManifest } = ChromeUtils.importESModule("resource://nimbus/FeatureManifest.sys.mjs");
  const names = new Set();
  for (const feature of Object.values(FeatureManifest)) {
    for (const v of Object.values(feature.variables ?? {})) {
      if (v.fallbackPref) names.add(v.fallbackPref);
      if (v.setPref) names.add(typeof v.setPref === "string" ? v.setPref : v.setPref.pref);
    }
  }
  return [...names];`;

const WATCH = [
  "browser.safebrowsing.malware.enabled",
  "browser.safebrowsing.phishing.enabled",
  "dom.disable_open_during_load",
  "app.update.disabledForTesting",
  "extensions.update.enabled",
  "browser.sessionstore.resume_from_crash",
  "datareporting.healthreport.uploadEnabled",
  "network.captive-portal-service.enabled",
];

async function dump(ctx, name, { enhanced, prefs }) {
  const browser = await ctx.launch({ profile: ctx.profile(`prefs-${name}`, prefs), enhanced });
  await sleep(3000);
  const values = await browser.rdp.evalChrome(DUMP, { timeoutMs: 60000 });
  const nimbus = await browser.rdp.evalChrome(NIMBUS_PREFS).catch(() => []);
  let webdriver = null;
  if (enhanced) {
    const bidi = await browser.openBidi();
    webdriver = await webdriverFlag(bidi, ctx.server.url("/page/webdriver"));
  }
  await browser.kill();
  return { values, webdriver, nimbus };
}

const BACKGROUND_PREF =
  /^(app\.update\.lastUpdateTime\.|nimbus\.|browser\.topsites\.contile\.|browser\.search\.serpEventTelemetryCategorization\.|browser\.newtabpage\.activity-stream\.discoverystream\.|services\.settings\.)|\.(lastFetch|lastUpdate|lastUpdateTime|lastSync|lastCheck)$/;

export default {
  id: "prefs",
  title: "RecommendedPreferences side effects",
  covers: ["V2"],
  async run(ctx) {
    const a = await dump(ctx, "normal-a", { enhanced: false });
    const b = await dump(ctx, "normal-b", { enhanced: false });
    const off = await dump(ctx, "enhanced-recommended-off", {
      enhanced: true,
      prefs: { "remote.prefs.recommended": false },
    });
    const on = await dump(ctx, "enhanced-default", { enhanced: true });

    const noise = new Set(diffKeys(a.values, b.values).map((d) => d.name));
    const nimbus = new Set(a.nimbus);
    const ignore = (k) => noise.has(k) || k === "remote.prefs.recommended";
    const isNimbus = (d) => nimbus.has(d.name);
    const offAll = diffKeys(a.values, off.values, ignore);
    // Timer-driven background services write these whenever they happen to fire; a single
    // control pair does not reliably catch them.
    const isBackground = (d) => BACKGROUND_PREF.test(d.name);
    const offDiff = offAll.filter((d) => !isNimbus(d) && !isBackground(d));
    const onDiff = diffKeys(a.values, on.values, ignore).filter(
      (d) => !isNimbus(d) && !isBackground(d),
    );
    const nimbusDiff = offAll.filter(isNimbus);
    const backgroundDiff = offAll.filter(isBackground);
    writeFileSync(
      join(ctx.outDir, "prefs-diff.json"),
      JSON.stringify({ noise: [...noise], nimbusDiff, offDiff, onDiff }, null, 2),
    );

    const watch = Object.fromEntries(
      WATCH.map((k) => [k, { normal: a.values[k], off: off.values[k], default: on.values[k] }]),
    );
    const sensitive = onDiff.length > 0;
    const clean = offDiff.length === 0;
    return [
      result(
        "V2",
        clean && sensitive ? "pass" : clean ? "warn" : "fail",
        clean
          ? `recommended=false changed 0 prefs (default enhanced run changed ${onDiff.length})`
          : `recommended=false still changed ${offDiff.length} prefs`,
        {
          offDiff: offDiff.slice(0, 50),
          nimbusDiff,
          backgroundDiff,
          nimbusPrefsKnown: nimbus.size,
          onDiffCount: onDiff.length,
          noiseCount: noise.size,
          watch,
          navigatorWebdriver: { off: off.webdriver, default: on.webdriver },
          fullDiff: "prefs-diff.json",
          note: sensitive
            ? undefined
            : "control run changed nothing; the check could not observe the effect",
        },
      ),
    ];
  },
};

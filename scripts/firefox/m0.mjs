#!/usr/bin/env node
/**
 * Firefox 0.5 M0 validation harness (see FIREFOX_V0.5_PLAN.md section 13).
 * Every check runs on a throwaway profile under --out; the user's own Firefox profile and any
 * already-running Firefox are never touched (quit is always by pid of the instance we started).
 *
 * Usage:
 *   node scripts/firefox/m0.mjs                       # all checks
 *   node scripts/firefox/m0.mjs --only V1,V14         # by validation id or check id
 *   node scripts/firefox/m0.mjs --firefox "/Applications/Firefox ESR.app/Contents/MacOS/firefox" --only V12
 *   node scripts/firefox/m0.mjs --only restart --quit all
 *
 * Options:
 *   --firefox <path>             Firefox binary (default: platform install location)
 *   --only <ids>                 comma separated V-ids or check ids
 *   --quit <mode|all>            macos-terminate | sigterm | windows-rm | rdp-menu (default: per platform)
 *   --dialog-runs <n>            runs per dialog/console variant for V14 (default 5)
 *   --event-page-phase-ms <ms>   duration of each V10 phase (default 120000)
 *   --dialog-delay-ms <ms>       V14: server delay between <head> and <body>, like a real page (default 150)
 *   --bidi-abrupt-wait-ms <ms>   V4: how long to wait for the slot after an abrupt disconnect (default 30000)
 *   --out <dir>                  output directory (default: a new temp dir)
 *   --keep                       leave Firefox instances running for inspection
 *   --list                       list checks and exit
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import apiSurface from "./checks/api-surface.mjs";
import bidiSession from "./checks/bidi-session.mjs";
import capture from "./checks/capture.mjs";
import contextMap from "./checks/context-map.mjs";
import dialogHook from "./checks/dialog-hook.mjs";
import eventPage from "./checks/event-page.mjs";
import prefs from "./checks/prefs.mjs";
import restart from "./checks/restart.mjs";
import {
  defaultFirefoxPath,
  defaultQuitMode,
  quitModesForPlatform,
  readAppInfo,
} from "./lib/firefox.mjs";
import { createContext, result } from "./lib/harness.mjs";
import { startServer } from "./lib/server.mjs";

const CHECKS = [
  apiSurface,
  restart,
  prefs,
  bidiSession,
  capture,
  contextMap,
  dialogHook,
  eventPage,
];

const { values } = parseArgs({
  options: {
    firefox: { type: "string" },
    only: { type: "string" },
    quit: { type: "string" },
    "dialog-runs": { type: "string", default: "5" },
    "event-page-phase-ms": { type: "string", default: "120000" },
    "dialog-delay-ms": { type: "string", default: "150" },
    "bidi-abrupt-wait-ms": { type: "string", default: "30000" },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
  },
});

if (values.list) {
  for (const c of CHECKS)
    console.log(`${c.id.padEnd(14)} ${c.covers.join(",").padEnd(24)} ${c.title}`);
  process.exit(0);
}

const wanted = values.only?.split(",").map((s) => s.trim().toLowerCase());
const selected = CHECKS.filter(
  (c) => !wanted || wanted.includes(c.id) || c.covers.some((v) => wanted.includes(v.toLowerCase())),
);
if (!selected.length) {
  console.error(`no checks match --only ${values.only}; use --list`);
  process.exit(2);
}

const quitModes =
  values.quit === "all" ? quitModesForPlatform() : [values.quit ?? defaultQuitMode()];
const outDir = resolve(
  values.out ??
    mkdtempSync(join(tmpdir(), `bsk-firefox-m0-${new Date().toISOString().slice(0, 10)}-`)),
);
mkdirSync(outDir, { recursive: true });
const firefoxPath = values.firefox ?? defaultFirefoxPath();
const log = (msg) => console.log(`[m0] ${msg}`);

const appInfo = await readAppInfo(firefoxPath);
log(`Firefox ${appInfo.version ?? "?"} channel=${appInfo.channel ?? "?"} at ${firefoxPath}`);
log(`output: ${outDir}`);
if (appInfo.packaging !== "native") {
  log(
    `warning: ${appInfo.packaging} packaging; enhanced-mode restart is expected to be unsupported`,
  );
}

const server = await startServer();
const results = [];
let ctx;

async function shutdown(code) {
  process.exitCode = code;
  await ctx?.cleanup();
  await server.close();
  process.exit(code);
}
process.on("SIGINT", () => shutdown(130));

for (const check of selected) {
  const modes = check.id === "restart" ? quitModes : [null];
  for (const quitMode of modes) {
    ctx = createContext({
      firefoxPath,
      appInfo,
      outDir,
      server,
      log,
      options: {
        keep: values.keep,
        quitMode,
        dialogRuns: Number(values["dialog-runs"]),
        eventPagePhaseMs: Number(values["event-page-phase-ms"]),
        dialogDelayMs: Number(values["dialog-delay-ms"]),
        bidiAbruptWaitMs: Number(values["bidi-abrupt-wait-ms"]),
      },
    });
    const label = quitMode ? `${check.id} (${quitMode})` : check.id;
    log(`running ${label}: ${check.title}`);
    const started = Date.now();
    try {
      const rows = await check.run(ctx);
      for (const r of rows) results.push({ ...r, check: label, elapsedMs: Date.now() - started });
    } catch (e) {
      results.push({
        ...result(check.covers.join("/"), "error", e.message, { stack: e.stack }),
        check: label,
        elapsedMs: Date.now() - started,
      });
    } finally {
      await ctx.cleanup();
    }
  }
}

writeFileSync(
  join(outDir, "report.json"),
  JSON.stringify({ firefox: appInfo, platform: process.platform, results }, null, 2),
);
console.log("");
for (const r of results) {
  console.log(`${r.id.padEnd(8)} ${r.status.padEnd(6)} ${r.check.padEnd(26)} ${r.summary}`);
}
console.log(`\nfirefox ${appInfo.version} channel=${appInfo.channel}`);
console.log(`report: ${join(outDir, "report.json")}`);
void shutdown(results.some((r) => r.status === "fail" || r.status === "error") ? 1 : 0);

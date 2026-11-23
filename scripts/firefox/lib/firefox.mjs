// Firefox process management for the M0 harness: locate, profile, launch, quit, lock owner.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

export const BLOCK_BEGIN = "// >>> bsk-enhance (managed by BrowserSkill, do not edit) >>>";
export const BLOCK_END = "// <<< bsk-enhance <<<";

// Only silences first-run UI so tests are deterministic; nothing here touches
// session restore, quit warnings, safe browsing or update behaviour.
export const BASE_PREFS = {
  "devtools.chrome.enabled": true,
  "devtools.debugger.remote-enabled": true,
  "devtools.debugger.prompt-connection": false,
  "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false,
  "trailhead.firstrun.didSeeAboutWelcome": true,
  "browser.startup.homepage_override.mstone": "ignore",
  "startup.homepage_welcome_url": "",
  "startup.homepage_welcome_url.additional": "",
  "datareporting.policy.dataSubmissionPolicyBypassNotification": true,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  // Keep rapid successive JS dialogs in standard alert/confirm/prompt types so
  // Firefox WebDriver BiDi emits `browsingContext.userPromptOpened` reliably.
  "dom.successive_dialog_time_limit": 0,
  // Allow `beforeunload` prompts to fire without requiring a prior trusted OS gesture.
  "dom.require_user_interaction_for_beforeunload": false,
};

export function defaultFirefoxPath() {
  if (process.platform === "darwin") return "/Applications/Firefox.app/Contents/MacOS/firefox";
  if (process.platform === "win32") return "C:\\Program Files\\Mozilla Firefox\\firefox.exe";
  return "firefox";
}

export async function readAppInfo(firefoxPath) {
  const info = { path: firefoxPath, version: null, channel: null, packaging: "native" };
  try {
    const { stdout } = await run(firefoxPath, ["--version"], { timeout: 20000 });
    info.version = stdout.trim().replace(/^Mozilla Firefox\s*/, "");
  } catch (e) {
    info.versionError = e.message;
  }
  const appDir = dirname(resolve(firefoxPath));
  const candidates = [
    join(appDir, "..", "Resources", "defaults", "pref", "channel-prefs.js"),
    join(appDir, "defaults", "pref", "channel-prefs.js"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const m = readFileSync(file, "utf8").match(/"app\.update\.channel",\s*"([^"]+)"/);
    if (m) info.channel = m[1];
  }
  if (/\/snap\//.test(firefoxPath)) info.packaging = "snap";
  if (process.env.FLATPAK_ID || firefoxPath.startsWith("/app/")) info.packaging = "flatpak";
  return info;
}

export function userPrefLine(name, value) {
  return `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`;
}

export function withManagedBlock(text, prefs) {
  const base = withoutManagedBlock(text).replace(/\n*$/, "");
  const lines = Object.entries(prefs).map(([k, v]) => userPrefLine(k, v));
  return `${base ? `${base}\n` : ""}${BLOCK_BEGIN}\n${lines.join("\n")}\n${BLOCK_END}\n`;
}

export function withoutManagedBlock(text) {
  const start = text.indexOf(BLOCK_BEGIN);
  if (start === -1) return text;
  const end = text.indexOf(BLOCK_END, start);
  if (end === -1) return text;
  const before = text.slice(0, start).replace(/\n*$/, "");
  const after = text.slice(end + BLOCK_END.length).replace(/^\n*/, "");
  return [before, after].filter(Boolean).join("\n") + (before || after ? "\n" : "");
}

export function parsePrefsJs(text) {
  const prefs = {};
  const re = /^\s*user_pref\("((?:[^"\\]|\\.)*)",\s*(.*)\);\s*$/gm;
  for (const m of text.matchAll(re)) {
    const name = JSON.parse(`"${m[1]}"`);
    try {
      prefs[name] = JSON.parse(m[2]);
    } catch {
      prefs[name] = m[2];
    }
  }
  return prefs;
}

export function readProfilePrefs(profile) {
  const file = join(profile, "prefs.js");
  return existsSync(file) ? parsePrefsJs(readFileSync(file, "utf8")) : {};
}

export function createProfile(root, name, prefs = {}) {
  const dir = join(root, "profiles", name);
  mkdirSync(dir, { recursive: true });
  const all = { ...BASE_PREFS, ...prefs };
  writeFileSync(
    join(dir, "user.js"),
    `${Object.entries(all)
      .map(([k, v]) => userPrefLine(k, v))
      .join("\n")}\n`,
  );
  return dir;
}

export function setManagedBlock(profile, prefs) {
  const file = join(profile, "user.js");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  writeFileSync(file, prefs ? withManagedBlock(text, prefs) : withoutManagedBlock(text));
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

export function buildArgs({ profile, rdpPort, enhanced }) {
  const args = ["--new-instance", "--profile", profile];
  if (rdpPort) args.push("--start-debugger-server", String(rdpPort));
  if (enhanced) args.push("--remote-debugging-port", "0");
  return args;
}

export function launch({ firefoxPath, args }) {
  const child = spawn(firefoxPath, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1" },
  });
  child.unref();
  return { pid: child.pid, startedAt: Date.now() };
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export async function waitExit(pid, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isAlive(pid)) return { exited: true, afterMs: Date.now() - start };
    await sleep(200);
  }
  return { exited: false, afterMs: Date.now() - start };
}

const RM_SCRIPT = join(here, "..", "quit-windows-rm.ps1");

async function windowsRm(mode, profile) {
  const { stdout } = await run(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      RM_SCRIPT,
      "-LockFile",
      join(profile, "parent.lock"),
      "-Mode",
      mode,
    ],
    { timeout: 60000 },
  );
  return JSON.parse(stdout.trim() || "{}");
}

// Pid of the process holding the profile lock; this is what the daemon will use to tell which
// Firefox instance owns a given profile.
export async function profileLockPid(profile) {
  if (process.platform === "win32") {
    const res = await windowsRm("list", profile);
    return { pid: res.processes?.[0]?.pid ?? null, method: "RmGetList", raw: res };
  }
  if (process.platform === "linux") {
    try {
      const target = readlinkSync(join(profile, "lock"));
      const m = target.match(/\+(\d+)$/);
      if (m) return { pid: Number(m[1]), method: "lock-symlink", raw: target };
    } catch {
      // fall through to lsof
    }
  }
  try {
    const { stdout } = await run("lsof", ["-t", "--", join(profile, ".parentlock")]);
    const pids = stdout.split(/\s+/).filter(Boolean).map(Number);
    return { pid: pids[0] ?? null, method: "lsof .parentlock", raw: pids };
  } catch (e) {
    return { pid: null, method: "lsof .parentlock", error: e.message };
  }
}

export function quitModesForPlatform() {
  if (process.platform === "darwin") return ["macos-terminate", "sigterm", "rdp-menu"];
  if (process.platform === "win32") return ["windows-rm", "rdp-menu"];
  return ["sigterm", "rdp-menu"];
}

export function defaultQuitMode() {
  return quitModesForPlatform()[0];
}

export async function requestQuit({ mode, pid, profile, rdp }) {
  const requestedAt = Date.now();
  if (mode === "macos-terminate") {
    // Targets one process id, never the app name, so other Firefox instances are untouched.
    const script = `ObjC.import("AppKit"); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}); app.isNil() ? "missing" : (app.terminate ? "sent" : "refused")`;
    const { stdout } = await run("osascript", ["-l", "JavaScript", "-e", script], {
      timeout: 15000,
    });
    return { mode, requestedAt, detail: stdout.trim() };
  }
  if (mode === "sigterm") {
    process.kill(pid, "SIGTERM");
    return { mode, requestedAt, detail: "signal sent" };
  }
  if (mode === "windows-rm") {
    return { mode, requestedAt, detail: await windowsRm("shutdown", profile) };
  }
  if (mode === "rdp-menu") {
    // Same path as File > Quit: canQuitApplication() then eAttemptQuit. The RDP socket usually
    // dies with the browser before the eval result is polled, which is expected.
    const detail = await rdp
      .evalChrome(
        `const win = Services.wm.getMostRecentWindow("navigator:browser");
         Services.tm.dispatchToMainThread(() => win.goQuitApplication({}));
         return true;`,
        { timeoutMs: 10000 },
      )
      .then(
        () => "goQuitApplication dispatched",
        (e) => `goQuitApplication dispatched (rdp: ${e.message})`,
      );
    return { mode, requestedAt, detail };
  }
  throw new Error(`unknown quit mode ${mode}`);
}

export function forceKill(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

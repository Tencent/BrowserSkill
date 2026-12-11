// Shared plumbing for M0 checks: launch/quit Firefox on throwaway profiles, attach RDP/BiDi,
// install the probe extension, and track everything for cleanup.

import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BidiClient, bidiServerFile, waitBidiServerInfo } from "./bidi.mjs";
import {
  buildArgs,
  createProfile,
  forceKill,
  freePort,
  isAlive,
  launch,
  profileLockPid,
  requestQuit,
  waitExit,
} from "./firefox.mjs";
import { RdpClient } from "./rdp.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const PROBE_SOURCE = join(here, "..", "probe-extension");
export const PROBE_ID = "bsk-m0-probe@browserskill.test";

export class Browser {
  constructor(ctx, { profile, enhanced }) {
    this.ctx = ctx;
    this.profile = profile;
    this.enhanced = enhanced;
    this.pid = null;
    this.rdp = null;
    this.bidiInfo = null;
    this.bidi = null;
    this.timings = {};
  }

  async start() {
    this.rdpPort = await freePort();
    this.args = buildArgs({
      profile: this.profile,
      rdpPort: this.rdpPort,
      enhanced: this.enhanced,
    });
    const { pid, startedAt } = launch({ firefoxPath: this.ctx.firefoxPath, args: this.args });
    this.spawnPid = pid;
    this.startedAt = startedAt;
    this.ctx.track(this);
    this.rdp = await RdpClient.connect(this.rdpPort, { timeoutMs: 60000 });
    this.timings.rdpReadyMs = Date.now() - startedAt;
    if (!this.ctx.appInfo.channel) {
      this.ctx.appInfo.channel = await this.rdp.evalChrome(
        `return ChromeUtils.importESModule("resource://gre/modules/AppConstants.sys.mjs").AppConstants.MOZ_UPDATE_CHANNEL;`,
      );
    }
    const lock = await profileLockPid(this.profile);
    this.pid = lock.pid ?? pid;
    this.lock = lock;
    if (this.enhanced) {
      this.bidiInfo = await waitBidiServerInfo(this.profile, { startedAt, timeoutMs: 60000 });
      this.timings.bidiFileMs = this.bidiInfo.foundAfterMs;
    }
    return this;
  }

  async openBidi(capabilities = {}) {
    if (!this.bidiInfo) throw new Error("browser was not started in enhanced mode");
    this.bidi = await BidiClient.connect(this.bidiInfo.url);
    this.session = await this.bidi.newSession(capabilities);
    return this.bidi;
  }

  async installProbe(probe) {
    const before = probe.hub.connectCount;
    const addon = await this.rdp.installTemporaryAddon(probe.dir);
    const hello = await probe.hub.waitConnected(before, 30000);
    let hostPermission = hello.hostPermission ? "granted-at-install" : "missing";
    if (!hello.hostPermission) {
      await this.rdp.evalChrome(`
        const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
        const policy = WebExtensionPolicy.getByID(${JSON.stringify(addon.id)});
        await ExtensionPermissions.add(${JSON.stringify(addon.id)}, { permissions: [], origins: ["<all_urls>"] }, policy.extension);
        return true;`);
      hostPermission = "granted-by-harness";
    }
    return { addon, hello, hostPermission };
  }

  readPref(name) {
    return this.rdp.evalChrome(`
      const n = ${JSON.stringify(name)};
      const t = Services.prefs.getPrefType(n);
      if (t === Services.prefs.PREF_BOOL) return Services.prefs.getBoolPref(n);
      if (t === Services.prefs.PREF_INT) return Services.prefs.getIntPref(n);
      if (t === Services.prefs.PREF_STRING) return Services.prefs.getStringPref(n);
      return null;`);
  }

  // Quit the way the daemon would (by pid), then wait for the process to go away.
  // Firefox can relaunch itself during startup, so the spawned pid goes stale; like the daemon,
  // always resolve the owner of the profile lock right before acting on the process.
  async refreshPid() {
    const lock = await profileLockPid(this.profile);
    if (lock.pid) this.pid = lock.pid;
    this.selfRelaunched = this.pid !== this.spawnPid;
    return this.pid;
  }

  async quit(mode, { timeoutMs = 45000 } = {}) {
    await this.refreshPid();
    const request = await requestQuit({
      mode,
      pid: this.pid,
      profile: this.profile,
      rdp: this.rdp,
    });
    this.bidi?.close();
    const exit = await waitExit(this.pid, timeoutMs);
    this.rdp?.close();
    if (exit.exited) this.ctx.untrack(this);
    return {
      ...request,
      ...exit,
      pid: this.pid,
      spawnPid: this.spawnPid,
      selfRelaunched: this.selfRelaunched,
      bidiFileLeftBehind: existsSync(bidiServerFile(this.profile)),
    };
  }

  async kill() {
    this.bidi?.close();
    this.rdp?.close();
    await this.refreshPid().catch(() => {});
    for (const pid of new Set([this.pid, this.spawnPid])) if (isAlive(pid)) forceKill(pid);
    await waitExit(this.pid, 10000);
    this.ctx.untrack(this);
  }
}

export function createContext({ firefoxPath, appInfo, outDir, server, options, log }) {
  const live = new Set();
  const ctx = {
    firefoxPath,
    appInfo,
    outDir,
    server,
    options,
    log,
    track: (b) => live.add(b),
    untrack: (b) => live.delete(b),
    profile(name, prefs) {
      return createProfile(outDir, `${name}-${randomUUID().slice(0, 8)}`, prefs);
    },
    async launch({ profile, enhanced = false }) {
      return new Browser(ctx, { profile, enhanced }).start();
    },
    newProbe() {
      const token = randomUUID();
      const dir = join(outDir, "probes", token);
      mkdirSync(dir, { recursive: true });
      cpSync(PROBE_SOURCE, dir, { recursive: true });
      writeFileSync(
        join(dir, "config.js"),
        `globalThis.BSK_PROBE = ${JSON.stringify({ url: `ws://127.0.0.1:${server.port}/probe`, token })};\n`,
      );
      return { token, dir, hub: server.hub(token) };
    },
    async cleanup() {
      if (options.keep) {
        for (const b of live) log(`kept Firefox pid ${b.pid} profile ${b.profile}`);
        return;
      }
      for (const b of [...live]) await b.kill();
    },
  };
  return ctx;
}

export function result(id, status, summary, details = {}) {
  return { id, status, summary, details };
}

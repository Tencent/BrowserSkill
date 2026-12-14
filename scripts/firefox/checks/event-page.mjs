// V10: does an open WebSocket keep the MV3 event page alive, and do heartbeats or alarms help?

import { result } from "../lib/harness.mjs";
import { sleep } from "./util.mjs";

async function observe(hub, ms, { heartbeatMs = 0 } = {}) {
  const startConnects = hub.connectCount;
  const startStarts = hub.lastHello?.startedAt;
  const disconnects = [];
  const onDisconnect = (d) => disconnects.push(d.at);
  hub.on("disconnected", onDisconnect);
  const began = Date.now();
  let nextBeat = began + heartbeatMs;
  while (Date.now() - began < ms) {
    if (heartbeatMs && Date.now() >= nextBeat) {
      nextBeat += heartbeatMs;
      await hub.request("state", {}, { timeoutMs: 5000 }).catch(() => {});
    }
    await sleep(500);
  }
  hub.off("disconnected", onDisconnect);
  const restarts = hub.hellos.filter((h) => h.receivedAt >= began && h.startedAt !== startStarts);
  return {
    durationMs: ms,
    heartbeatMs,
    disconnects: disconnects.map((at) => at - began),
    reconnects: hub.connectCount - startConnects,
    backgroundRestarts: restarts.length,
    connectedAtEnd: hub.socket != null,
  };
}

async function wake(browser, hub) {
  if (hub.socket) return "already-connected";
  const before = hub.connectCount;
  await browser.rdp.evalChrome(`
    const w = Services.wm.getMostRecentWindow("navigator:browser");
    const t = w.gBrowser.addTab("about:blank", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    w.gBrowser.selectedTab = t;
    return true;`);
  try {
    await hub.waitConnected(before, 15000);
    return "woken-by-tab-activation";
  } catch {
    return "did-not-wake";
  }
}

export default {
  id: "event-page",
  title: "Event page suspension with an open WebSocket",
  covers: ["V10"],
  async run(ctx) {
    const phaseMs = ctx.options.eventPagePhaseMs;
    const browser = await ctx.launch({ profile: ctx.profile("eventpage") });
    const probe = ctx.newProbe();
    await browser.installProbe(probe);
    const { hub } = probe;
    const idleTimeout = await browser.readPref("extensions.background.idle.timeout");
    await hub.request("configure", { alarms: false });

    const phases = {};
    phases.idle = await observe(hub, phaseMs);
    phases.idle.wake = await wake(browser, hub);
    phases.heartbeat20s = await observe(hub, phaseMs, { heartbeatMs: 20000 });
    phases.heartbeat20s.wake = await wake(browser, hub);
    await hub.request("configure", { alarms: true });
    phases.alarms30s = await observe(hub, phaseMs);
    phases.alarms30s.wake = await wake(browser, hub);
    await browser.kill();

    const idleDropped = phases.idle.disconnects.length > 0;
    const heartbeatHeld = phases.heartbeat20s.disconnects.length === 0;
    return [
      result(
        "V10",
        heartbeatHeld ? "pass" : "warn",
        `idle WS ${idleDropped ? `dropped after ${phases.idle.disconnects[0]} ms` : "kept alive"}; 20 s heartbeat ${heartbeatHeld ? "kept alive" : "did NOT keep alive"}; alarms phase reconnects ${phases.alarms30s.reconnects}`,
        { idleTimeoutPref: idleTimeout, phases },
      ),
    ];
  },
};

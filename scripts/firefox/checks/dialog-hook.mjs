// V14: can a per-tab MAIN-world hook injected at webNavigation.onCommitted (decision D10, option B)
// beat page scripts to alert()/console? Option A (registerContentScripts at document_start) runs as
// the baseline. BiDi is only the ground-truth observer for prompts that slipped through.

import { randomUUID } from "node:crypto";
import { result } from "../lib/harness.mjs";
import { CONSOLE_VARIANTS, DIALOG_VARIANTS } from "../lib/server.mjs";
import { sleep } from "./util.mjs";

const STRATEGIES = ["commit", "registered"];
// Fire while <head> is still being parsed, before or around the commit-time injection.
const EARLY = new Set(["head-inline", "iframe-head-inline", "console-head", "timeout-0"]);

export default {
  id: "dialog-hook",
  title: "Dialog/console hook timing in controlled tabs",
  covers: ["V14"],
  async run(ctx) {
    const runs = ctx.options.dialogRuns;
    const browser = await ctx.launch({ profile: ctx.profile("dialog"), enhanced: true });
    const bidi = await browser.openBidi({ unhandledPromptBehavior: { default: "ignore" } });
    await bidi.send("session.subscribe", { events: ["browsingContext.userPromptOpened"] });
    const prompts = [];
    bidi.on("browsingContext.userPromptOpened", (p) => {
      prompts.push(p.message);
      bidi
        .send("browsingContext.handleUserPrompt", { context: p.context, accept: false })
        .catch(() => {});
    });

    const probe = ctx.newProbe();
    await browser.installProbe(probe);
    const { hub } = probe;
    const injections = [];
    hub.on("hookInjected", (d) => injections.push(d));
    const win = await hub.call("windows.create", { url: "about:blank" });
    const tabId = win.tabs[0].id;

    const table = {};
    for (const strategy of STRATEGIES) {
      if (strategy === "commit") {
        await hub.request("unregisterHook");
        await hub.request("track", { tabId });
      } else {
        await hub.request("untrack", { tabId });
        // Match patterns cannot carry a port; this still only matches the local test server.
        await hub.request("registerHook", { matches: ["http://127.0.0.1/*"] });
      }
      for (const variant of [...DIALOG_VARIANTS, ...CONSOLE_VARIANTS]) {
        const row = { intercepted: 0, missed: 0, unknown: 0 };
        for (let i = 0; i < runs; i++) {
          const nonce = `${strategy}-${variant}-${i}-${randomUUID().slice(0, 8)}`;
          const message = `bsk:${nonce}`;
          const url = ctx.server.url(
            `/dialog/${variant}?n=${nonce}&delay=${ctx.options.dialogDelayMs}`,
          );
          const done = hub
            .waitEvent(
              "webNavigation.onCompleted",
              (d) => d.tabId === tabId && d.frameId === 0 && d.url === url,
              15000,
            )
            .catch(() => null);
          await hub.call("tabs.update", tabId, { url });
          await done;
          await sleep(variant === "timeout-300" ? 700 : 300);
          const frames = await hub.request("readHook", { tabId }).catch(() => []);
          const hooked = frames.some(
            (f) =>
              f.hook?.dialogs?.some((d) => d.message === message) ||
              f.hook?.console?.some((c) => c.text === message),
          );
          const slipped = prompts.includes(message);
          if (hooked) row.intercepted += 1;
          else if (slipped || variant.startsWith("console")) row.missed += 1;
          else row.unknown += 1;
        }
        table[`${strategy}/${variant}`] = row;
      }
    }
    await hub.request("unregisterHook");
    await browser.kill();

    const commitRows = Object.entries(table).filter(([k]) => k.startsWith("commit/"));
    const lateMisses = commitRows.filter(
      ([k, r]) => !EARLY.has(k.split("/")[1]) && (r.missed || r.unknown),
    );
    const earlyMisses = commitRows.filter(([k, r]) => EARLY.has(k.split("/")[1]) && r.missed);
    const status = lateMisses.length ? "fail" : earlyMisses.length ? "warn" : "pass";
    const rate = (k) => {
      const r = table[k];
      return `${r.intercepted}/${r.intercepted + r.missed + r.unknown}`;
    };
    const injectMs = injections.filter((d) => d.ok).map((d) => d.injectMs);
    return [
      result(
        "V14",
        status,
        `commit-time hook: head-inline ${rate("commit/head-inline")}, iframe ${rate("commit/iframe-head-inline")}, console-head ${rate("commit/console-head")}; baseline registered head-inline ${rate("registered/head-inline")}`,
        {
          table,
          runsPerVariant: runs,
          bodyDelayMs: ctx.options.dialogDelayMs,
          injectMs: injectMs.length
            ? {
                min: Math.min(...injectMs),
                max: Math.max(...injectMs),
                avg: injectMs.reduce((a, b) => a + b, 0) / injectMs.length,
              }
            : null,
          injectionErrors: injections.filter((d) => !d.ok).slice(0, 5),
        },
      ),
    ];
  },
};

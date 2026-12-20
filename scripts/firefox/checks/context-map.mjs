// V9: map extension tab ids <-> BiDi top-level contexts when URLs and titles are identical,
// using window geometry first and a browsingContext.activate probe to disambiguate.

import { result } from "../lib/harness.mjs";
import { sleep, waitTabsComplete } from "./util.mjs";

function sameRect(ext, bidi) {
  return (
    ext.left === bidi.x &&
    ext.top === bidi.y &&
    ext.width === bidi.width &&
    ext.height === bidi.height
  );
}

export default {
  id: "context-map",
  title: "Tab <-> BiDi context mapping",
  covers: ["V9"],
  async run(ctx) {
    const browser = await ctx.launch({ profile: ctx.profile("ctxmap"), enhanced: true });
    const bidi = await browser.openBidi();
    const probe = ctx.newProbe();
    await browser.installProbe(probe);
    const { hub } = probe;
    const same = ctx.server.url("/page/same");

    const winA = await hub.call("windows.create", {
      url: [same, same, same],
      left: 40,
      top: 40,
      width: 900,
      height: 700,
    });
    const winB = await hub.call("windows.create", {
      url: [same, same],
      left: 120,
      top: 120,
      width: 800,
      height: 600,
    });
    const ourTabs = [...winA.tabs, ...winB.tabs];
    await waitTabsComplete(
      hub,
      ourTabs.map((t) => t.id),
    );
    for (const t of ourTabs) await hub.request("setMarker", { tabId: t.id, marker: `tab-${t.id}` });

    const extWindows = await hub.call("windows.getAll", { populate: true });
    const { clientWindows } = await bidi.send("browser.getClientWindows");
    const { contexts } = await bidi.send("browsingContext.getTree", { maxDepth: 0 });

    const windowMap = {};
    const ambiguousWindows = [];
    for (const w of extWindows.filter((x) => [winA.id, winB.id].includes(x.id))) {
      const matches = clientWindows.filter((c) => sameRect(w, c));
      if (matches.length === 1) windowMap[w.id] = matches[0].clientWindow;
      else ambiguousWindows.push({ windowId: w.id, matches: matches.length });
    }

    const focusedBefore = (await hub.call("windows.getLastFocused")).id;
    const mapping = [];
    for (const [extWindowId, clientWindow] of Object.entries(windowMap)) {
      for (const c of contexts.filter((x) => x.clientWindow === clientWindow)) {
        await bidi.send("browsingContext.activate", { context: c.context });
        await sleep(200);
        const [active] = await hub.call("tabs.query", {
          active: true,
          windowId: Number(extWindowId),
        });
        const marker = await bidi.send("script.evaluate", {
          expression: "sessionStorage.getItem('bsk-marker')",
          target: { context: c.context },
          awaitPromise: false,
        });
        mapping.push({
          context: c.context,
          tabId: active?.id ?? null,
          verified: marker.result?.value === `tab-${active?.id}`,
        });
      }
    }
    const focusedAfter = (await hub.call("windows.getLastFocused")).id;
    await browser.kill();

    const expected = ourTabs.length;
    const verified = mapping.filter((m) => m.verified).length;
    const unique = new Set(mapping.map((m) => m.tabId)).size === mapping.length;
    const ok = verified === expected && unique && ambiguousWindows.length === 0;
    return [
      result(
        "V9",
        ok ? "pass" : "fail",
        `${verified}/${expected} contexts mapped and verified; windows by geometry ${Object.keys(windowMap).length}/2`,
        {
          mapping,
          ambiguousWindows,
          focusChanged: focusedBefore !== focusedAfter,
          focusedBefore,
          focusedAfter,
          clientWindows,
          extWindows: extWindows.map((w) => ({
            id: w.id,
            left: w.left,
            top: w.top,
            width: w.width,
            height: w.height,
          })),
        },
      ),
    ];
  },
};

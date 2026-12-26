// V8: tabs.captureTab on a background tab, a minimized window, and the full length of a long page.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { result } from "../lib/harness.mjs";
import { close, dataUrlToBuffer, decodePng, hex } from "../lib/png.mjs";
import { sleep, waitTabsComplete } from "./util.mjs";

async function capture(hub, folder, name, tabId, options) {
  try {
    const dataUrl = await hub.call("tabs.captureTab", tabId, { format: "png", ...options });
    const buffer = dataUrlToBuffer(dataUrl);
    writeFileSync(join(folder, `${name}.png`), buffer);
    return { png: decodePng(buffer), bytes: buffer.length };
  } catch (e) {
    return { error: e.message };
  }
}

function centerColor(png) {
  return png.pixel ? hex(png.pixel(png.width >> 1, png.height >> 1)) : null;
}

export default {
  id: "capture",
  title: "tabs.captureTab coverage",
  covers: ["V8"],
  async run(ctx) {
    const folder = join(ctx.outDir, "capture");
    mkdirSync(folder, { recursive: true });
    const browser = await ctx.launch({ profile: ctx.profile("capture") });
    const probe = ctx.newProbe();
    await browser.installProbe(probe);
    const { hub } = probe;
    const u = (p) => ctx.server.url(p);

    const win = await hub.call("windows.create", {
      url: [u("/page/fg?color=3366cc"), u("/page/bg?color=cc6633")],
      width: 1000,
      height: 800,
    });
    const minimized = await hub.call("windows.create", { url: u("/page/min?color=33cc66") });
    const longWin = await hub.call("windows.create", { url: u("/long"), width: 900, height: 700 });
    const [fgTab, bgTab] = win.tabs;
    const minTab = minimized.tabs[0];
    const longTab = longWin.tabs[0];
    await waitTabsComplete(hub, [fgTab.id, bgTab.id, minTab.id, longTab.id]);
    await hub.call("tabs.update", fgTab.id, { active: true });
    await hub.call("windows.update", minimized.id, { state: "minimized" });
    await sleep(1000);

    const cases = {};
    const bg = await capture(hub, folder, "background-tab", bgTab.id, {});
    cases.backgroundTab = bg.error
      ? { ok: false, error: bg.error }
      : {
          ok: close(bg.png.pixel?.(bg.png.width >> 1, bg.png.height >> 1) ?? [0, 0, 0], "cc6633"),
          center: centerColor(bg.png),
          size: [bg.png.width, bg.png.height],
        };

    const min = await capture(hub, folder, "minimized-window", minTab.id, {});
    cases.minimizedWindow = min.error
      ? { ok: false, error: min.error }
      : {
          ok: close(
            min.png.pixel?.(min.png.width >> 1, min.png.height >> 1) ?? [0, 0, 0],
            "33cc66",
          ),
          center: centerColor(min.png),
          size: [min.png.width, min.png.height],
        };

    const metrics = await hub.request("pageMetrics", { tabId: longTab.id });
    const rect = { x: 0, y: 0, width: metrics.scrollWidth, height: metrics.scrollHeight };
    const full = await capture(hub, folder, "full-page", longTab.id, { rect, scale: 1 });
    if (full.error) {
      cases.fullPage = { ok: false, error: full.error, rect };
    } else {
      const { png } = full;
      const bands = ["ff0000", "ffff00", "00ff00", "00ffff", "0000ff"];
      const samples = bands.map((c, i) => {
        const y = Math.floor(((i + 0.5) / bands.length) * png.height);
        const got = png.pixel ? hex(png.pixel(png.width >> 1, y)) : null;
        return { expected: c, got, ok: got != null && close(png.pixel(png.width >> 1, y), c) };
      });
      cases.fullPage = {
        ok: samples.every((s) => s.ok) && Math.abs(png.height - rect.height) <= 2,
        rect,
        size: [png.width, png.height],
        samples,
        bytes: full.bytes,
      };
    }
    await browser.kill();

    const core = cases.backgroundTab.ok && cases.fullPage.ok;
    return [
      result(
        "V8",
        core ? (cases.minimizedWindow.ok ? "pass" : "warn") : "fail",
        `background tab ${cases.backgroundTab.ok ? "ok" : "FAILED"}, full page ${cases.fullPage.ok ? "ok" : "FAILED"}, minimized window ${cases.minimizedWindow.ok ? "ok" : "not usable"}`,
        { ...cases, images: folder, devicePixelRatio: metrics.devicePixelRatio },
      ),
    ];
  },
};

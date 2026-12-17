// V4: only one BiDi session; how the slot behaves after a graceful session.end versus an abrupt
// disconnect (daemon crash), and whether a dropped session can be rejoined by id.
// V7: browsingContext.startScreencast output (foreground and background tab).

import { mkdirSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { BidiClient, BidiError } from "../lib/bidi.mjs";
import { result } from "../lib/harness.mjs";
import { sleep } from "./util.mjs";

const WEBM_MAGIC = "1a45dfa3";

function inspectVideo(path) {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  const head = Buffer.alloc(4);
  readSync(fd, head, 0, 4, 0);
  return { path, size, webm: head.toString("hex") === WEBM_MAGIC };
}

async function acquire(client, waitMs, since) {
  let lastError = null;
  while (Date.now() - since < waitMs) {
    try {
      const session = await client.newSession();
      return { ok: true, ms: Date.now() - since, sessionId: session.sessionId };
    } catch (e) {
      lastError = e.message;
      await sleep(200);
    }
  }
  return { ok: false, ms: null, lastError };
}

async function loadedContext(bidi, url, { background = false } = {}) {
  const { context } = await bidi.send("browsingContext.create", { type: "tab", background });
  await bidi.send("browsingContext.navigate", { context, url, wait: "complete" });
  return context;
}

async function record(bidi, context, folder, ms) {
  const started = await bidi.send("browsingContext.startScreencast", {
    context,
    destinationFolder: folder,
    video: { frameRate: 15 },
  });
  await sleep(ms);
  const stopped = await bidi.send("browsingContext.stopScreencast", {
    screencast: started.screencast,
  });
  await sleep(500);
  return inspectVideo(stopped.path ?? started.path);
}

async function screencast(ctx, bidi) {
  const folder = join(ctx.outDir, "screencast");
  mkdirSync(folder, { recursive: true });
  const details = {};
  try {
    const fg = await loadedContext(bidi, ctx.server.url("/anim"));
    await bidi.send("browsingContext.activate", { context: fg });
    details.foreground = await record(bidi, fg, folder, 3000);
    const bg = await loadedContext(bidi, ctx.server.url("/anim"), { background: true });
    await bidi.send("browsingContext.activate", { context: fg });
    details.background = await record(bidi, bg, folder, 3000).catch((e) => ({ error: e.message }));
  } catch (e) {
    details.error = e.message;
  }
  const ok = details.foreground?.webm && details.foreground.size > 10_000;
  return result(
    "V7",
    ok ? "pass" : "fail",
    ok
      ? `foreground ${details.foreground.size} B webm; background ${details.background?.size ?? details.background?.error} B`
      : `screencast failed: ${details.error ?? JSON.stringify(details.foreground)}`,
    details,
  );
}

async function rejoin(url, sessionId) {
  try {
    const client = await BidiClient.connect(url.replace(/\/session$/, `/session/${sessionId}`));
    const status = await client.send("session.status");
    client.close();
    return { ok: true, status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export default {
  id: "bidi-session",
  title: "BiDi session exclusivity and screencast",
  covers: ["V4", "V7"],
  async run(ctx) {
    const waitMs = ctx.options.bidiAbruptWaitMs;
    const browser = await ctx.launch({ profile: ctx.profile("bidi"), enhanced: true });
    const url = browser.bidiInfo.url;
    const owner = await browser.openBidi();

    const intruder = await BidiClient.connect(url);
    let rejected;
    try {
      await intruder.newSession();
      rejected = { error: null };
    } catch (e) {
      rejected = { error: e instanceof BidiError ? e.error : e.message, message: e.message };
    }
    intruder.close();

    await owner.send("session.end");
    owner.close();
    const endedAt = Date.now();
    const second = await BidiClient.connect(url);
    const graceful = await acquire(second, 5000, endedAt);

    let v7 = result("V7", "skip", "no BiDi session available for screencast");
    let abrupt = { skipped: "graceful hand-over failed" };
    if (graceful.ok) {
      v7 = await screencast(ctx, second);
      second.close();
      const droppedAt = Date.now();
      const third = await BidiClient.connect(url);
      abrupt = await acquire(third, waitMs, droppedAt);
      third.close();
      abrupt.rejoin = await rejoin(url, graceful.sessionId);
    }
    await browser.kill();

    const exclusive = rejected.error === "session not created";
    const abruptText = abrupt.ok
      ? `re-acquired ${abrupt.ms} ms after abrupt disconnect`
      : `slot still taken ${waitMs} ms after abrupt disconnect`;
    return [
      result(
        "V4",
        exclusive && graceful.ok ? (abrupt.ok ? "pass" : "warn") : "fail",
        `second client ${exclusive ? "rejected" : "NOT rejected"}; after session.end re-acquired in ${graceful.ms ?? "never"} ms; ${abruptText}; rejoin by id ${abrupt.rejoin?.ok ? "works" : "impossible"}`,
        { rejected, graceful, abrupt },
      ),
      v7,
    ];
  },
};

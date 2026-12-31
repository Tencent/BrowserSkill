// Run from the repository root. JSON contains timings and synthetic output
// samples for offline tokenization. No compiler or model API in the timed loop.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { attachPairingBackground, copyIsolatedExtension } from "../../../local-pairing.mjs";
import { withChrome } from "../snapshot-coordinates/chrome.mjs";
import { createMcpRegressionClient } from "./mcp-client.mjs";

// Optional capture runs change live DOM and AX evidence between timed calls.
// Trace separately to avoid instrumentation in the headline latency numbers.
const paired = process.env.BSK_BENCH_PAIRED === "1";
const trace = process.env.BSK_BENCH_TRACE === "1";
const input = process.env.BSK_BENCH_INPUT === "1";
const withFrame = process.env.BSK_BENCH_FRAME === "1";
const changes = trace || process.env.BSK_BENCH_CHANGES === "1";
const cli = resolve(process.env.BSK_TEST_CLI ?? "target/release/bsk");
const source = resolve(process.env.BSK_BENCH_EXTENSION ?? "apps/extension/dist/chrome-mv3");
const executable = process.env.BSK_TEST_CHROME;
const rounds = Number(process.env.BSK_BENCH_ROUNDS ?? 10);
assert(executable && Number.isInteger(rounds) && rounds > 0);
const home = await mkdtemp(join(tmpdir(), "bsk-observe-"));
const env = {
  ...process.env,
  HOME: home,
  DSH_HOME: home,
  CLAUDE_CONFIG_DIR: home,
  BSK_HOME: home,
  BSK_AUTO_START: "0",
  BSK_AUTO_UPDATE: "off",
};
delete env.BSK_SESSION;
delete env.BSK_SCOPE;
const exec = promisify(execFile);
async function bsk(...args) {
  return (await exec(cli, args, { env, timeout: 45000, maxBuffer: 8 * 1024 * 1024 })).stdout;
}
async function poll(fn) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const result = await fn().catch(() => false);
    if (result) return result;
    await delay(100);
  }
  throw new Error("Isolated daemon or extension did not start");
}
const orders = `<h1>Orders</h1><form><label>Filter<input></label><button>Search</button></form>
<p id="result">Orders ready</p>
<table><thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Actions</th></tr></thead><tbody>
${Array.from({ length: 200 }, (_, i) => `<tr><td>ORD-${2000 + i}</td><td>Customer ${i}</td><td>Processing</td><td><button onclick="document.querySelector('p').textContent='Selected '+this.textContent">View order ${i}</button></td></tr>`).join("")}
</tbody></table>`;
const form = `<form>${Array.from({ length: 160 }, (_, i) => `<input aria-label="Field ${i}" value="record-${i}">`).join("")}</form>`;
const frame = withFrame
  ? `<iframe title="Actions" srcdoc="${Array.from({ length: 100 }, (_, i) => `<button>Frame action ${i}</button>`).join("")}"></iframe>`
  : "";
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=UTF-8");
  res.end("<!doctype html><title>Orders</title>" + (req.url === "/form" ? form : orders) + frame);
});
// Keep both synchronization points outside the timer in paired runs.
async function rendezvous(message) {
  const reply = once(process, "message", { signal: AbortSignal.timeout(90000) });
  process.send(message);
  assert.notEqual((await reply)[0], "cancel", "Paired benchmark cancelled");
}

const samples = {};
let defaultCompact = false;
let compactWaitPosts = false;
const pageArgs = () => (defaultCompact ? ["--full", "--json"] : ["--json"]);
async function measure(key, round, run) {
  if (paired) await rendezvous({ key, round });
  const start = performance.now();
  const text = await run();
  const ms = performance.now() - start;
  if (paired) {
    // Ignore the volatile session and viewport header. Compare every rendered
    // layer, control, value and action ref on forced and changed captures.
    const compare = key.startsWith("orders.full") || key.endsWith(".changed");
    if (compare) assert(text.includes("@layers "));
    await rendezvous({ done: true, body: compare ? text.slice(text.indexOf("@layers ")) : null });
  }
  if (round >= 0) {
    const sample = (samples[key] ??= { ms: [], bytes: [], text });
    sample.ms.push(ms);
    sample.bytes.push(Buffer.byteLength(text));
  }
  return text;
}

async function startTrace(send, extensionPath) {
  const { sessionId } = await attachPairingBackground(send, extensionPath);
  async function evaluate(expression) {
    const reply = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    assert(!reply.exceptionDetails, reply.exceptionDetails?.text);
    return reply.result.value;
  }
  // The disposable MV3 worker records timestamps only, never command data.
  await evaluate(`(() => {
    const dispatch = chrome.debugger.sendCommand.bind(chrome.debugger);
    globalThis.captureTrace = [];
    chrome.debugger.sendCommand = async (...args) => {
      const start = performance.now();
      const result = await dispatch(...args);
      captureTrace.push([args[1], start, performance.now()]);
      return result;
    };
  })()`);
  return () => evaluate("captureTrace.splice(0)");
}

async function changePage(send, url) {
  const target = (await send("Target.getTargets")).targetInfos.find((t) => t.url === url);
  const { sessionId } = await send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  return async (expression) => {
    const result = await send("Runtime.evaluate", { expression }, sessionId);
    assert(!result.exceptionDetails, result.exceptionDetails?.text);
    return result.result.value;
  };
}

// Apply only against the exact previous receipt. Check reconstructed page text
// against a subsequent full sync outside the measured input/receipt calls.
async function checkCompactSync(key, i, sync, previous, expected) {
  const receipt = JSON.parse(await measure(key, i, () => sync("--compact", "--json")));
  return checkReceipt(key, i, sync, previous, expected, receipt);
}

async function checkReceipt(key, i, sync, previous, expected, receipt) {
  let text = receipt.observation?.text;
  if (receipt.observation_patch) {
    assert.equal(receipt.previous_observation_id, previous.observation_id);
    assert.equal(receipt.previous_context_id, previous.context_id);
    assert(!receipt.unchanged && !receipt.vom_omitted);
    if (defaultCompact || key.endsWith(".sync") || key === "orders.ticker") {
      assert(!receipt.observation);
    }
    const lines = previous.observation.text.split("\n");
    for (const patch of receipt.observation_patch.lines) {
      assert.equal(lines[patch.line - 1], patch.previous);
      lines[patch.line - 1] = patch.text;
    }
    if (text !== undefined) assert.equal(text, lines.join("\n"));
    text = lines.join("\n");
  }
  assert(text.includes(expected));
  const next = JSON.parse(await sync(...pageArgs()));
  assert.equal(text, next.observation.text);
  if (i >= 0 && receipt.observation_patch) {
    samples[key].patches = (samples[key].patches ?? 0) + 1;
  }
  return next;
}

async function measureInput(session, sync, skipTracking, evaluate) {
  let previous = JSON.parse(await sync(...pageArgs()));
  for (let i = -2; i < rounds; i++) {
    for (const [key, index] of [
      ["click", 2],
      ["click.inPage", 3],
      ["press.inPage", 4],
    ]) {
      const label = "View order " + index;
      const ref = previous.observation.text.match(new RegExp('(@e\\d+) button "' + label + '"'))[1];
      const args = key === "press.inPage" ? ["press", "Enter", "--ref", ref] : ["click", ref];
      args.push("--session", session, "--context", previous.context_id, "--json");
      // A build predating the opt-out still performs the same in-page action.
      if (key.endsWith(".inPage") && skipTracking) args.push("--no-popup-tracking");
      await measure("orders." + key, i, () => bsk(...args));
      previous = await checkCompactSync(
        "orders." + key + ".sync",
        i,
        sync,
        previous,
        "Selected " + label,
      );
    }
  }
  // Default post-action receipts, with a separate full sync outside each timer.
  for (const kind of ["step", "plan"]) {
    for (let i = -2; i < rounds; i++) {
      const index = (kind === "step" ? 6 : 10) + (i % 2 ? 0 : 2);
      const click = (n) => {
        const line = previous.observation.text
          .split("\n")
          .find((l) => l.includes('button "View order ' + n + '"'));
        return { action: "click", ref: line.match(/@(e\d+)/)[1] };
      };
      const args =
        kind === "step"
          ? ["--action", "click", "--params", JSON.stringify({ ref: click(index).ref })]
          : ["--steps", JSON.stringify([click(index - 1), click(index)])];
      const key = "orders." + kind;
      const result = JSON.parse(
        await measure(key, i, () =>
          bsk(kind, ...(kind === "plan" ? ["--json"] : []), ...args, "--session", session),
        ),
      );
      assert(result.ok);
      if (kind === "step") assert.equal(result.rpc_calls, 2);
      else assert.equal(result.completed, 2);
      previous = await checkReceipt(
        key,
        i,
        sync,
        previous,
        "Selected View order " + index,
        result.post,
      );
    }
  }
  // Twelve distinct mutation batches at the same leaf, above the ten full
  // uniqueness walks allowed per second. Only the final sync is timed.
  for (let i = -2; i < rounds; i++) {
    const marker = "Ticker-" + (i + 2) + "-";
    for (let tick = 0; tick < 12; tick++) {
      await evaluate('document.querySelector("#result").firstChild.data="' + marker + tick + '"');
    }
    previous = await checkCompactSync("orders.ticker", i, sync, previous, marker + "11");
  }
}

// Adding a row forces a new baseline after each click. A preview must never
// become a candidate for --baseline or replace the full saved observation.
async function measureReviewPosts(session, sync) {
  const saved = join(home, "reviews.json");
  let count = 250;
  const modes = defaultCompact
    ? [
        [],
        ["--until-visible", "button"],
        ["--save-full", saved],
        ["--json"],
        ["--full"],
        ["--max-tokens", "100000"],
        ["--match-text", "Review 249 "],
      ]
    : [[]];
  for (const flags of modes) {
    for (const kind of ["step", "plan"]) {
      const full = JSON.parse(await sync(...pageArgs()));
      const ref = full.observation.text.match(/@(e\d+) button "See more reviews"/)[1];
      const args =
        kind === "step"
          ? ["--action", "click", "--params", JSON.stringify({ ref })]
          : ["--steps", JSON.stringify([{ action: "click", ref }])];
      const jsonFlag = kind === "plan" && !flags.includes("--json") ? ["--json"] : [];
      const run = () => bsk(kind, ...jsonFlag, ...args, "--session", session, ...flags);
      const save = flags.includes("--save-full");
      const wait = flags.includes("--until-visible");
      const suffix = wait ? ".wait" : save ? ".save" : "";
      const timed = !flags.length || wait || save;
      const result = JSON.parse(
        timed ? await measure("reviews." + kind + suffix, 0, run) : await run(),
      );
      const post = result.post;
      assert(result.ok);
      assert.equal(post.kind, "baseline");
      const last = "Review " + count++ + " ";
      if (defaultCompact && (!flags.length || (compactWaitPosts && (wait || save)))) {
        assert(post.presentation.filtered && !post.presentation.complete);
        assert(post.presentation.omitted_lines > 0 && post.observation.truncated);
        assert.equal(post.observation.capture_truncated, false);
        assert.equal(post.presentation.recover, "bsk sync --full");
        if (post.presentation.strategy === "incremental_diff") {
          assert(post.observation.text.includes("@vom-diff 1"));
          assert(post.observation.text.includes(last));
          assert(!post.observation.text.includes("Review 10 "));
        } else {
          assert(!post.observation.text.includes(last));
          assert(post.observation.text.includes("See more reviews"));
        }
        const restored = JSON.parse(await sync("--full", "--json"));
        assert(restored.observation.text.includes(last));
      } else {
        assert(post.observation.text.includes(last));
        assert(!post.observation.truncated);
      }
      if (save) {
        const file = JSON.parse(await readFile(saved, "utf8"));
        assert(file.post.observation.text.includes(last));
        assert(!file.post.observation.truncated);
        await rm(saved);
      }
    }
  }
}

let daemon;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  daemon = spawn(cli, ["daemon", "start", "--foreground", "--port", "0"], { env, stdio: "ignore" });
  const port = await poll(
    async () => JSON.parse(await readFile(join(home, "daemon.json"), "utf8")).ws_port,
  );
  const extensionPath = await copyIsolatedExtension(source, join(home, "extension"), port);
  const syncHelp = await bsk("sync", "--help");
  const slimDefault = syncHelp.includes("--full");
  defaultCompact = syncHelp.includes("--no-compact");
  compactWaitPosts = input && (await bsk("plan", "--help")).includes("Actions after --");
  const compact = process.env.BSK_BENCH_COMPACT !== "0" && syncHelp.includes("--compact");
  const skipTracking = input && (await bsk("click", "--help")).includes("--no-popup-tracking");
  await withChrome(
    {
      executable,
      extensionPath,
      extensionViaCdp: true,
      headless: true,
      disableGpu: false,
      deviceScale: 1,
      zoom: 1,
      startupTimeout: 30000,
    },
    async (send) => {
      await poll(async () => JSON.parse(await bsk("browsers", "--json")).length);
      const readTrace = trace ? await startTrace(send, extensionPath) : undefined;
      const mcp = await createMcpRegressionClient(cli, env);
      try {
        for (const page of ["orders", "form"]) {
          const url = "http://127.0.0.1:" + server.address().port + "/" + page;
          const opened = await measure(page + ".open.json", 0, () =>
            bsk(
              "open",
              url,
              "--json",
              ...(compact === defaultCompact ? [] : [compact ? "--compact" : "--full"]),
            ),
          );
          const {
            session_id: session,
            observation: { text },
          } = JSON.parse(opened);
          assert(session);
          try {
            const initial = JSON.parse(opened);
            assert(initial.observation_origin?.payload_sha256);
            if (compact) assert(!("vom" in initial));
            else assert.equal(initial.vom, text);
            const sync = (...args) => bsk("sync", "--session", session, ...args);
            const viaMcp = async (slim) => {
              const reply = await mcp.rpc("tools/call", {
                name: "bsk_session",
                arguments: { action: "sync", session, ...(slim ? { compact: true } : {}) },
              });
              assert(!reply.isError, reply.content[0].text);
              return reply.content.map((block) => block.text).join("\n");
            };
            if (page === "orders") {
              assert.equal(text.match(/@e\d+ button "View order \d+"/g)?.length, 200);
              assert(text.includes("ORD-2199"));
            } else assert(text.includes("record-159"));
            for (let i = -2; i < rounds; i++) {
              if (page === "orders") {
                // Flipping the budget forces a new capture in both builds.
                const capped = await measure("orders.full.capped", i, () =>
                  sync("--max-tokens", "100000"),
                );
                const full = await measure("orders.full", i, () => sync());
                assert(!capped.includes("unchanged=true") && !full.includes("unchanged=true"));
                assert(capped.includes("ORD-2199"));
                assert.equal(capped.match(/@e\d+ button "View order \d+"/g)?.length, 200);
                // Chrome can resize the viewport as the debugger banner appears.
                assert.equal(
                  capped.slice(capped.indexOf("@layers ")).trimEnd(),
                  text.slice(text.indexOf("@layers ")).trimEnd(),
                );
                assert(full.includes("ORD-2199"));
                if (full.includes("[presentation truncated=true")) {
                  assert(full.length <= 13 * 1024);
                  const restored = await sync("--full");
                  assert.equal(restored.match(/@e\d+ button "View order \d+"/g)?.length, 200);
                } else {
                  assert.equal(full.match(/@e\d+ button "View order \d+"/g)?.length, 200);
                  assert.equal(
                    full.slice(full.indexOf("@layers ")).trimEnd(),
                    text.slice(text.indexOf("@layers ")).trimEnd(),
                  );
                }
              }
              const normal = await measure(page + ".sync", i, () => sync());
              const marker = page === "orders" ? "ORD-2199" : "record-159";
              if (slimDefault && normal.includes("unchanged=true")) {
                assert.match(normal.split("\n")[0], /\bobs=o\d+\b/);
                assert(!normal.includes("@vom 1") && !normal.includes(marker));
                // Outside the measured call, check that the current page is recoverable.
                assert((await sync("--full")).includes(marker));
              } else {
                assert(normal.includes(marker));
              }
              if (page === "orders") {
                const receipt = JSON.parse(await measure("orders.json", i, () => sync("--json")));
                assert(receipt.unchanged);
                if (defaultCompact) {
                  assert(receipt.vom_omitted && !receipt.observation && !("vom" in receipt));
                  const expanded = JSON.parse(await sync("--no-compact", "--json"));
                  assert.equal(expanded.vom, expanded.observation.text);
                  assert(expanded.vom.includes(marker));
                } else assert.equal(receipt.vom, receipt.observation.text);
                await measure("orders.mcp", i, () => viaMcp(false));
              }
              if (compact) {
                const slim = await measure(page + ".compact", i, () => sync("--compact"));
                assert(
                  slim.includes("vom_omitted=true") && !slim.includes("@vom 1"),
                  slim.slice(0, 250),
                );
                if (page === "orders") {
                  const json = JSON.parse(
                    await measure("orders.compact.json", i, () => sync("--json", "--compact")),
                  );
                  assert(
                    json.vom_omitted &&
                      !json.observation &&
                      json.observation_id !== json.previous_observation_id,
                  );
                  const m = await measure("orders.compact.mcp", i, () => viaMcp(true));
                  const meta = JSON.parse(m);
                  assert(meta.vom_omitted && meta.previous_observation_id === json.observation_id);
                }
              }
            }
            const evaluate = (changes || input || page === "form") && (await changePage(send, url));
            if (changes) {
              for (let i = -2; i < rounds; i++) {
                const marker = "Revision-" + (i + 2);
                const expression =
                  page === "orders"
                    ? `document.querySelector("tbody td").textContent = "Order ${marker}";
                     document.querySelector("tbody button").setAttribute("aria-label", "View ${marker}")`
                    : `document.querySelector("input").setAttribute("aria-label", "Field ${marker}");
                     document.querySelectorAll("input")[159].value = "Tail-${marker}"`;
                await evaluate(expression);
                if (trace) await readTrace();
                const output = await measure(page + ".changed", i, () => sync());
                assert(!output.includes("unchanged=true"));
                const isDiff = output.includes("strategy=incremental_diff");
                if (withFrame && !isDiff)
                  assert.equal(output.match(/@e\d+ button "Frame action \d+"/g)?.length, 100);
                if (page === "orders") {
                  assert(output.includes("Order " + marker) && output.includes("View " + marker));
                  if (isDiff) {
                    assert(output.includes("@vom-diff 1"));
                    const restored = await sync("--full");
                    assert.equal(restored.match(/@e\d+ button "View /g)?.length, 200);
                    assert(restored.includes("ORD-2199"));
                    if (withFrame)
                      assert.equal(restored.match(/@e\d+ button "Frame action \d+"/g)?.length, 100);
                  } else if (output.includes("[presentation truncated=true")) {
                    assert(output.includes("ORD-2199"));
                    const restored = await sync("--full");
                    assert.equal(restored.match(/@e\d+ button "View /g)?.length, 200);
                  } else {
                    assert.equal(output.match(/@e\d+ button "View /g)?.length, 200);
                    assert(output.includes("ORD-2199"));
                  }
                } else {
                  assert(output.includes("Field " + marker) && output.includes("Tail-" + marker));
                }
                if (trace) {
                  const calls = await readTrace();
                  const one = (name) => {
                    const matches = calls.filter(([method]) => method === name);
                    assert.equal(matches.length, 1, name);
                    return matches[0];
                  };
                  const [, domStart, domEnd] = one("DOMSnapshot.captureSnapshot");
                  const trees = calls.filter(
                    ([method]) => method === "Accessibility.getFullAXTree",
                  );
                  assert.equal(trees.length, withFrame ? 2 : 1);
                  const axStart = Math.min(...trees.map((entry) => entry[1]));
                  const axEnd = Math.max(...trees.map((entry) => entry[2]));
                  // Includes decoding and live form enrichment in both schedules.
                  const identity = calls.find(
                    ([method, start]) =>
                      start >= Math.max(domEnd, axEnd) &&
                      ["Page.createIsolatedWorld", "DOM.getDocument"].includes(method),
                  );
                  assert(identity);
                  if (i >= 0) {
                    const timings = samples[page + ".changed"];
                    (timings.domMs ??= []).push(domEnd - domStart);
                    (timings.axMs ??= []).push(axEnd - axStart);
                    (timings.afterTreesMs ??= []).push(identity[1] - Math.max(domEnd, axEnd));
                    (timings.captureMs ??= []).push(identity[1] - Math.min(domStart, axStart));
                    (timings.overlapMs ??= []).push(
                      Math.max(0, Math.min(domEnd, axEnd) - Math.max(domStart, axStart)),
                    );
                  }
                }
              }
            }
            if (page === "form") {
              // Change a value outside the first 64 fields, without DOM mutation or input events.
              assert.equal(
                await evaluate("document.querySelectorAll('input')[159].value='new-tail'"),
                "new-tail",
              );
              const updated = await sync(...(compact ? ["--compact"] : []));
              assert(updated.includes("new-tail") && !updated.includes("unchanged=true"));
            } else {
              if (compact) {
                for (const flag of ["--wait-for", "--match-text"]) {
                  const receipt = JSON.parse(await sync("--compact", "--json", flag, "ORD-2199"));
                  assert(receipt.observation.text.includes("ORD-2199") && !receipt.vom_omitted);
                }
              }
              if (input) await measureInput(session, sync, skipTracking, evaluate);
              const ref = text.match(/(@e\d+) button "View order 199"/)[1];
              await bsk("click", ref, "--session", session);
              assert(
                (await sync("--wait-for", "Selected View order 199")).includes(
                  "Selected View order 199",
                ),
              );
              if (input) {
                await evaluate(`(() => {
                  const reviews = Array.from({ length: 250 }, (_, i) => {
                    const row = document.createElement("p");
                    row.textContent = "Review " + i + " " + "A fairly detailed product review. ".repeat(4);
                    return row;
                  });
                  const button = document.createElement("button");
                  button.textContent = "See more reviews";
                  let count = reviews.length;
                  button.onclick = () => {
                    const row = document.createElement("p");
                    row.textContent = "Review " + count++ + " " + "Another detailed product review. ".repeat(4);
                    button.before(row);
                  };
                  document.body.replaceChildren(...reviews, button);
                })()`);
                const view = await measure("reviews.preview", 0, () => sync());
                assert.match(view, /@e\d+ button "See more reviews"/);
                if (defaultCompact) {
                  assert(view.includes('recover="bsk sync --full"'));
                  assert(!view.includes("Review 249 "));
                  const expanded = await sync("--full");
                  assert(expanded.includes("Review 249 ") && expanded.includes("Review 0 "));
                  assert(!expanded.includes("omitted_lines="));
                } else assert(view.includes("Review 249 "));
                await measureReviewPosts(session, sync);
              }
            }
          } finally {
            await bsk("close", "--session", session);
          }
        }
        console.log(
          JSON.stringify({
            chrome: (await send("Browser.getVersion")).product,
            rounds,
            changes,
            withFrame,
            trace,
            compact,
            defaultCompact,
            input,
            skipTracking,
            samples,
          }),
        );
      } finally {
        await mcp.dispose();
      }
    },
  );
} finally {
  server.close();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill();
    const timeout = setTimeout(() => daemon.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timeout);
  }
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}

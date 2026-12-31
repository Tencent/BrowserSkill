// Compare two extension builds under changing host load. A separate baseline
// CLI is optional when the comparison also covers CLI output or input flags.
// Each worker owns a separate daemon, extension copy, and Chrome profile.
// Only one timed command runs at a time. Alternate the leader each round.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";

const before = process.env.BSK_BENCH_BASE_EXTENSION;
assert(before, "Set BSK_BENCH_BASE_EXTENSION to the baseline extension directory");
const outputs = ["", ""];
const workers = [before, process.env.BSK_BENCH_EXTENSION].map((extension, index) => {
  const worker = fork(new URL("./observation.bench.mjs", import.meta.url), [], {
    env: {
      ...process.env,
      ...(index === 0 && process.env.BSK_BENCH_BASE_CLI
        ? { BSK_TEST_CLI: process.env.BSK_BENCH_BASE_CLI }
        : {}),
      BSK_BENCH_EXTENSION: extension ?? "apps/extension/dist/chrome-mv3",
      BSK_BENCH_CHANGES: "1",
      BSK_BENCH_PAIRED: "1",
      BSK_BENCH_COMPACT: "0",
    },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  worker.stdout.setEncoding("utf8").on("data", (chunk) => {
    outputs[index] += chunk;
  });
  return worker;
});

let failed = false;
function cancel() {
  failed = true;
  for (const worker of workers) {
    if (worker.connected) worker.send("cancel");
  }
}
const ready = [null, null];
let next;
let firstBody;
let current;
const exits = workers.map(async (worker, index) => {
  worker.on("message", (message) => {
    if (failed) return;
    if (message.done) {
      if (next) {
        firstBody = message.body;
        next.send("start");
        next = undefined;
      } else {
        if (message.body !== firstBody) {
          console.error("Observation output mismatch", current);
          cancel();
          return;
        }
        // Both timers stopped. Allow setup for the following pair.
        for (const peer of workers) peer.send("continue");
      }
      return;
    }
    ready[index] = message;
    if (!ready[1 - index]) return;
    if (message.key !== ready[1 - index].key || message.round !== ready[1 - index].round) {
      cancel();
      return;
    }
    current = message;
    ready.fill(null);
    const first = Math.abs(message.round % 2);
    next = workers[1 - first];
    workers[first].send("start");
  });
  const [code] = await once(worker, "close");
  assert.equal(code, 0);
});

try {
  await Promise.all(exits);
} catch (error) {
  // Let the peer run its normal profile and daemon cleanup on failure.
  cancel();
  await Promise.allSettled(exits);
  throw error;
}
console.log(JSON.stringify({ before: JSON.parse(outputs[0]), after: JSON.parse(outputs[1]) }));

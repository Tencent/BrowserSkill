import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// #641: a local upload after a fresh sync failed before the page received the file.
export async function runUploadScenarios({ send, bsk, base, directory }) {
  const file = join(directory, "fixture.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGMQVDKmKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAJUHmBC0a0BbAAAAAElFTkSuQmCC",
    "base64",
  );
  await writeFile(file, png);
  const results = [];
  for (const debug of [false, true]) {
    const { session_id: session } = await bsk(["session", "start"]);
    const scope = ["--session", session];
    const sync = () => bsk(["cooperate", "sync", ...scope]);
    const upload = (target, ctx, failure) =>
      bsk(
        [
          "upload",
          ...target,
          "--file",
          file,
          ...scope,
          "--context",
          ctx.context_id,
          "--observation",
          ctx.observation_id,
        ],
        failure,
      );
    let human, targetId;
    try {
      if (debug) await bsk(["debug", "start", ...scope, "--name", "local-upload"]);
      const url = base + "/upload";
      await bsk(["navigate", url, ...scope]);
      const first = await sync();
      assert.equal(first.control_policy, "target");
      // The label and native input can have the same accessible name.
      let ref;
      for (const [, candidate] of first.observation.text.matchAll(
        /(@e\d+) button "Choose image"/g,
      )) {
        const { html } = await bsk(["get-html", "--ref", candidate, ...scope]);
        if (html.startsWith("<input")) {
          ref = candidate;
          break;
        }
      }
      assert(ref, first.observation.text);
      const input = await upload([ref], await sync());
      assert.deepEqual(input.file_names, ["fixture.png"]);
      const drop = ["--mode", "drop", "--selector", "#zone"];
      const dropped = await upload(drop, await sync());
      assert.deepEqual(dropped.file_names, ["fixture.png"]);
      if (debug) {
        const { operations } = await bsk(["debug", "operations", ...scope]);
        assert.equal(
          operations.filter((op) => op.method === "tool.upload" && op.state === "completed").length,
          2,
        );
      }
      // Connect the second CDP client only after both transfers.
      const targets = await send("Target.getTargets");
      targetId = targets.targetInfos.find((t) => t.url === url)?.targetId;
      assert(targetId);
      ({ sessionId: human } = await send("Target.attachToTarget", { targetId, flatten: true }));
      const read = async (expression) => {
        const reply = await send(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true },
          human,
        );
        assert(!reply.exceptionDetails, JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      };
      assert.equal(await read("preview.decode().then(() => preview.naturalWidth)"), 32);
      const ctx = await sync();
      const point = await read(
        "(() => { const r = document.querySelector('#human').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()",
      );
      for (const type of ["mousePressed", "mouseReleased"])
        await send(
          "Input.dispatchMouseEvent",
          { type, button: "left", clickCount: 1, ...point },
          human,
        );
      const blocked = await upload(drop, ctx, "human_intervention");
      assert.equal(blocked.data.effect_state, "none");
      assert.deepEqual(await read("window.receipts"), [
        ["input", "fixture.png", png.length],
        ["drop", "fixture.png", png.length],
      ]);
      results.push({ debug, input: true, drop: true, humanRevokedContext: true });
    } finally {
      await bsk(["session", "stop", session]).catch(() => {});
      if (human) await send("Target.detachFromTarget", { sessionId: human }).catch(() => {});
      if (targetId) await send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  return results;
}

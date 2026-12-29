import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { BidiClient } from "./lib/bidi.mjs";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  parsePrefsJs,
  withManagedBlock,
  withoutManagedBlock,
} from "./lib/firefox.mjs";
import { close, decodePng } from "./lib/png.mjs";
import { parsePackets } from "./lib/rdp.mjs";
import { acceptKey, decodeFrames, encodeFrame, handleUpgrade, OPCODE } from "./lib/ws.mjs";

test("BiDi connection close rejects outstanding event waits", async () => {
  const server = createServer();
  const sockets = new Set();
  server.on("connection", (socket) => sockets.add(socket));
  server.on("upgrade", (req, socket) => {
    handleUpgrade(req, socket, (conn) => {
      conn.once("message", (text) => {
        const { id } = JSON.parse(text);
        conn.send(JSON.stringify({ id, type: "success", result: {} }));
        conn.close();
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = await BidiClient.connect(`ws://127.0.0.1:${server.address().port}/session`);
    const waiting = client.waitForEvent("browsingContext.load", () => true, 30000);
    const waitingStarted = Date.now();
    await client.newSession();
    await assert.rejects(waiting, /BiDi connection closed/);
    assert.ok(Date.now() - waitingStarted < 5000, "close must not wait for the event timeout");
    assert.equal(client.closed, true);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("BiDi event wait still resolves a matching event", async () => {
  const server = createServer();
  const sockets = new Set();
  server.on("connection", (socket) => sockets.add(socket));
  server.on("upgrade", (req, socket) => {
    handleUpgrade(req, socket, (conn) => {
      conn.once("message", (text) => {
        const { id, method, params } = JSON.parse(text);
        conn.send(
          JSON.stringify({
            type: "event",
            method,
            params: { value: params.expected },
          }),
        );
        conn.send(JSON.stringify({ id, type: "success", result: {} }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = await BidiClient.connect(`ws://127.0.0.1:${server.address().port}/session`);
    const waiting = client.waitForEvent("browsingContext.load");
    await client.send("browsingContext.load", { expected: 42 });
    assert.deepEqual(await waiting, { value: 42 });
    client.close();
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("websocket accept key matches RFC 6455 example", () => {
  assert.equal(acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("websocket frames round-trip masked, across length encodings and split reads", () => {
  for (const size of [0, 5, 125, 126, 65535, 70000]) {
    const text = "x".repeat(size);
    const frame = encodeFrame(OPCODE.text, text, { mask: true });
    const partial = decodeFrames(frame.subarray(0, frame.length - 1));
    assert.equal(partial.frames.length, 0);
    const { frames, rest } = decodeFrames(Buffer.concat([frame, encodeFrame(OPCODE.ping, "p")]));
    assert.equal(rest.length, 0);
    assert.equal(frames[0].payload.toString(), text);
    assert.equal(frames[1].opcode, OPCODE.ping);
  }
});

test("RDP packets are parsed by byte length, including multi-byte UTF-8", () => {
  const a = Buffer.from(JSON.stringify({ from: "root", text: "标签页" }));
  const b = Buffer.from(JSON.stringify({ from: "x" }));
  const wire = Buffer.concat([Buffer.from(`${a.length}:`), a, Buffer.from(`${b.length}:`), b]);
  const { packets, rest } = parsePackets(wire.subarray(0, wire.length - 2));
  assert.deepEqual(packets, [{ from: "root", text: "标签页" }]);
  assert.ok(rest.length > 0);
  assert.equal(parsePackets(wire).packets.length, 2);
});

test("managed user.js block is appended once, replaced, and removed without touching user lines", () => {
  const user = 'user_pref("privacy.resistFingerprinting", true);\n';
  const once = withManagedBlock(user, { "a.b": true });
  const twice = withManagedBlock(once, { "a.b": false, "c.d": "x" });
  assert.equal(twice.split(BLOCK_BEGIN).length, 2);
  assert.ok(twice.startsWith(user));
  assert.match(twice, /user_pref\("a\.b", false\);\nuser_pref\("c\.d", "x"\);\n\/\/ <<</);
  assert.ok(twice.trimEnd().endsWith(BLOCK_END));
  assert.equal(withoutManagedBlock(twice), user);
  assert.equal(withoutManagedBlock(withManagedBlock("", { x: 1 })), "");
});

test("prefs.js parser handles escaped strings, ints and bools", () => {
  const prefs = parsePrefsJs(
    [
      "// Mozilla User Preferences",
      'user_pref("extensions.webextensions.uuids", "{\\"probe@test\\":\\"1234-abcd\\"}");',
      'user_pref("browser.startup.page", 3);',
      'user_pref("privacy.sanitize.sanitizeOnShutdown", false);',
    ].join("\n"),
  );
  assert.deepEqual(JSON.parse(prefs["extensions.webextensions.uuids"]), {
    "probe@test": "1234-abcd",
  });
  assert.equal(prefs["browser.startup.page"], 3);
  assert.equal(prefs["privacy.sanitize.sanitizeOnShutdown"], false);
});

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
}

test("PNG decoder samples pixels through sub/up filters", () => {
  const width = 4;
  const height = 3;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const filter = y === 0 ? 1 : 2;
    const row = [filter];
    for (let x = 0; x < width; x++) {
      if (y === 0) row.push(x === 0 ? 0x33 : 0, x === 0 ? 0x66 : 0, x === 0 ? 0xcc : 0, 255);
      else row.push(0, 0, 0, 0);
    }
    rows.push(...row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const img = decodePng(png);
  assert.equal(img.width, 4);
  assert.deepEqual(img.pixel(3, 2), [0x33, 0x66, 0xcc]);
  assert.ok(close(img.pixel(1, 1), "3366cc"));
});

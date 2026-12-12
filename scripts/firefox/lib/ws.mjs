// Minimal RFC 6455 server side, enough for the probe extension channel (text frames only).

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 };

export function acceptKey(key) {
  return createHash("sha1")
    .update(key + GUID)
    .digest("base64");
}

export function encodeFrame(opcode, payload, { mask = false } = {}) {
  const data = typeof payload === "string" ? Buffer.from(payload) : Buffer.from(payload ?? []);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = randomBytes(4);
  for (let i = 0; i < len; i++) data[i] ^= key[i % 4];
  return Buffer.concat([header, key, data]);
}

export function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buffer.length < pos + 2) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buffer.length < pos + 8) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    let key = null;
    if (masked) {
      if (buffer.length < pos + 4) break;
      key = buffer.subarray(pos, pos + 4);
      pos += 4;
    }
    if (buffer.length < pos + len) break;
    const payload = Buffer.from(buffer.subarray(pos, pos + len));
    if (key) for (let i = 0; i < len; i++) payload[i] ^= key[i % 4];
    frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload });
    offset = pos + len;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export class WsConnection extends EventEmitter {
  #socket;
  #buffer = Buffer.alloc(0);
  #fragments = [];
  #open = true;

  constructor(socket, request) {
    super();
    this.#socket = socket;
    this.origin = request.headers.origin ?? null;
    this.path = request.url;
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("close", () => this.#onClose());
    socket.on("error", () => this.#onClose());
  }

  get open() {
    return this.#open;
  }

  send(text) {
    if (this.#open) this.#socket.write(encodeFrame(OPCODE.text, text));
  }

  close(code = 1000) {
    if (!this.#open) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code);
    this.#socket.write(encodeFrame(OPCODE.close, body));
    this.#socket.end();
    this.#onClose();
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const { frames, rest } = decodeFrames(this.#buffer);
    this.#buffer = Buffer.from(rest);
    for (const frame of frames) this.#onFrame(frame);
  }

  #onFrame({ fin, opcode, payload }) {
    if (opcode === OPCODE.ping) {
      this.#socket.write(encodeFrame(OPCODE.pong, payload));
      return;
    }
    if (opcode === OPCODE.pong) return;
    if (opcode === OPCODE.close) {
      this.close();
      return;
    }
    this.#fragments.push(payload);
    if (!fin) return;
    const message = Buffer.concat(this.#fragments).toString("utf8");
    this.#fragments = [];
    this.emit("message", message);
  }

  #onClose() {
    if (!this.#open) return;
    this.#open = false;
    this.emit("close");
  }
}

export function handleUpgrade(request, socket, onConnection) {
  const key = request.headers["sec-websocket-key"];
  if (!key || request.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      "",
      "",
    ].join("\r\n"),
  );
  socket.setNoDelay(true);
  onConnection(new WsConnection(socket, request));
}

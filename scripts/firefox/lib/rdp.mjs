// Firefox DevTools Remote Debugging Protocol client (length-prefixed JSON over TCP).
// Used only by the M0 harness to install temporary add-ons and run privileged probes.

import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export function parsePackets(buffer) {
  const packets = [];
  let offset = 0;
  while (offset < buffer.length) {
    const colon = buffer.indexOf(0x3a, offset);
    if (colon === -1) break;
    const len = Number(buffer.subarray(offset, colon).toString("ascii"));
    if (!Number.isInteger(len)) throw new Error("malformed RDP packet header");
    if (buffer.length < colon + 1 + len) break;
    packets.push(JSON.parse(buffer.subarray(colon + 1, colon + 1 + len).toString("utf8")));
    offset = colon + 1 + len;
  }
  return { packets, rest: buffer.subarray(offset) };
}

export class RdpClient {
  #socket;
  #buffer = Buffer.alloc(0);
  #queues = new Map();
  #evalResults = new Map();
  #evalWaiters = new Map();
  #greeting;
  #consoleActor = null;
  #seq = 0;

  static async connect(port, { host = "127.0.0.1", timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const client = new RdpClient();
        await client.#open(port, host);
        return client;
      } catch (e) {
        lastError = e;
        await sleep(250);
      }
    }
    throw new Error(`RDP not reachable on ${host}:${port}: ${lastError?.message}`);
  }

  #open(port, host) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host);
      let greeted = false;
      this.#greeting = (packet) => {
        greeted = true;
        resolve(packet);
      };
      socket.once("error", (e) => {
        if (!greeted) reject(e);
      });
      socket.on("data", (chunk) => this.#onData(chunk));
      socket.on("close", () => {
        for (const [, queue] of this.#queues) {
          for (const p of queue) p.reject(new Error("RDP connection closed"));
        }
        this.#queues.clear();
        for (const [, waiter] of this.#evalWaiters)
          waiter.reject(new Error("RDP connection closed"));
        this.#evalWaiters.clear();
      });
      this.#socket = socket;
      setTimeout(() => {
        if (!greeted) {
          socket.destroy();
          reject(new Error("RDP greeting timeout"));
        }
      }, 5000);
    });
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const { packets, rest } = parsePackets(this.#buffer);
    this.#buffer = Buffer.from(rest);
    for (const packet of packets) this.#dispatch(packet);
  }

  #dispatch(packet) {
    if (this.#greeting) {
      const greet = this.#greeting;
      this.#greeting = null;
      greet(packet);
      return;
    }
    if (packet.type === "evaluationResult") {
      const waiter = this.#evalWaiters.get(packet.resultID);
      if (waiter) {
        this.#evalWaiters.delete(packet.resultID);
        waiter.resolve(packet);
      } else {
        this.#evalResults.set(packet.resultID, packet);
      }
      return;
    }
    if (packet.type && !packet.error) return;
    const pending = this.#queues.get(packet.from)?.shift();
    if (!pending) return;
    if (packet.error) pending.reject(new Error(`${packet.error}: ${packet.message ?? ""}`));
    else pending.resolve(packet);
  }

  request(to, type, extra = {}, { timeoutMs = 30000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`RDP ${type} timed out after ${timeoutMs} ms`)),
        timeoutMs,
      );
      const entry = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      if (!this.#queues.has(to)) this.#queues.set(to, []);
      this.#queues.get(to).push(entry);
      const body = Buffer.from(JSON.stringify({ to, type, ...extra }));
      this.#socket.write(`${body.length}:`);
      this.#socket.write(body);
    });
  }

  async installTemporaryAddon(addonPath) {
    const root = await this.request("root", "getRoot");
    const reply = await this.request(root.addonsActor, "installTemporaryAddon", {
      addonPath,
      openDevTools: false,
    });
    return reply.addon;
  }

  async #chromeConsole() {
    if (this.#consoleActor) return this.#consoleActor;
    const { processDescriptor } = await this.request("root", "getProcess", { id: 0 });
    const { process } = await this.request(processDescriptor.actor, "getTarget");
    this.#consoleActor = process.consoleActor;
    return this.#consoleActor;
  }

  async #evaluate(text, timeoutMs) {
    const consoleActor = await this.#chromeConsole();
    const { resultID } = await this.request(consoleActor, "evaluateJSAsync", {
      text,
      eager: false,
    });
    const packet =
      this.#evalResults.get(resultID) ??
      (await new Promise((resolve, reject) => {
        const settle = (fn, value) => {
          clearTimeout(timer);
          fn(value);
        };
        const timer = setTimeout(() => {
          this.#evalWaiters.delete(resultID);
          reject(new Error("RDP evaluation timed out"));
        }, timeoutMs);
        this.#evalWaiters.set(resultID, {
          resolve: (p) => settle(resolve, p),
          reject: (e) => settle(reject, e),
        });
      }));
    this.#evalResults.delete(resultID);
    if (packet.hasException || packet.exceptionMessage) {
      throw new Error(`chrome eval threw: ${packet.exceptionMessage ?? "unknown"}`);
    }
    return this.#gripToValue(packet.result);
  }

  async #gripToValue(grip) {
    if (grip && typeof grip === "object") {
      if (grip.type === "longString") {
        const { substring } = await this.request(grip.actor, "substring", {
          start: 0,
          end: grip.length,
        });
        return substring;
      }
      if (grip.type === "undefined" || grip.type === "null") return null;
    }
    return grip;
  }

  // Runs `body` (async function body, may `return` a JSON-serialisable value) in the parent
  // process with system privileges. RDP rejects top-level await, so the result is parked on a
  // global and polled.
  async evalChrome(body, { timeoutMs = 30000 } = {}) {
    const key = JSON.stringify(`e${++this.#seq}`);
    await this.#evaluate(
      `(() => {
        const store = (globalThis.__bskEval ??= {});
        store[${key}] = null;
        (async () => { ${body} })().then(
          (v) => { store[${key}] = { ok: true, value: JSON.stringify(v === undefined ? null : v) }; },
          (e) => { store[${key}] = { ok: false, error: String((e && e.stack) || e) }; },
        );
        return "started";
      })()`,
      timeoutMs,
    );
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await this.#evaluate(
        `(() => { const r = globalThis.__bskEval?.[${key}]; if (!r) return ""; delete globalThis.__bskEval[${key}]; return JSON.stringify(r); })()`,
        timeoutMs,
      );
      if (raw) {
        const result = JSON.parse(raw);
        if (!result.ok) throw new Error(`chrome eval failed: ${result.error}`);
        return JSON.parse(result.value);
      }
      await sleep(50);
    }
    throw new Error("chrome eval result timed out");
  }

  close() {
    this.#socket?.destroy();
  }
}

// WebDriver BiDi client on top of Node's built-in WebSocket.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export class BidiError extends Error {
  constructor(error, message) {
    super(`${error}: ${message}`);
    this.error = error;
  }
}

export class BidiClient {
  #ws;
  #seq = 0;
  #pending = new Map();
  #listeners = new Map();
  #eventWaiters = new Set();
  closed = false;

  static async connect(url, { timeoutMs = 10000 } = {}) {
    const client = new BidiClient();
    await client.#open(url, timeoutMs);
    return client;
  }

  #open(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`BiDi connect timeout: ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`BiDi connect failed: ${e.message ?? url}`));
      });
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const [, p] of this.#pending) p.reject(new Error("BiDi connection closed"));
        this.#pending.clear();
        for (const cancel of this.#eventWaiters) cancel();
        this.#eventWaiters.clear();
      });
      ws.addEventListener("message", (e) => this.#onMessage(e.data));
      this.#ws = ws;
    });
  }

  #onMessage(data) {
    const msg = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    if (msg.type === "event") {
      for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params);
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (!pending) return;
    this.#pending.delete(msg.id);
    if (msg.type === "error") pending.reject(new BidiError(msg.error, msg.message));
    else pending.resolve(msg.result);
  }

  send(method, params = {}, { timeoutMs = 30000 } = {}) {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`BiDi ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, new Set());
    this.#listeners.get(method).add(fn);
    return () => this.#listeners.get(method)?.delete(fn);
  }

  waitForEvent(method, predicate = () => true, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("BiDi connection closed"));
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer);
        off();
        this.#eventWaiters.delete(cancel);
        fn(value);
      };
      const cancel = () => finish(reject, new Error("BiDi connection closed"));
      const timer = setTimeout(() => {
        finish(reject, new Error(`BiDi event ${method} not seen within ${timeoutMs} ms`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        if (!predicate(params)) return;
        finish(resolve, params);
      });
      this.#eventWaiters.add(cancel);
    });
  }

  async newSession(capabilities = {}) {
    return this.send("session.new", { capabilities: { alwaysMatch: capabilities } });
  }

  close() {
    if (!this.closed) this.#ws.close();
  }
}

export function bidiServerFile(profile) {
  return join(profile, "WebDriverBiDiServer.json");
}

export async function waitBidiServerInfo(profile, { timeoutMs = 30000, startedAt = Date.now() }) {
  const file = bidiServerFile(profile);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const info = JSON.parse(readFileSync(file, "utf8"));
        if (info.ws_port) {
          return {
            ...info,
            url: `ws://${info.ws_host}:${info.ws_port}/session`,
            foundAfterMs: Date.now() - startedAt,
          };
        }
      } catch {
        // partially written; retry
      }
    }
    await sleep(100);
  }
  throw new Error(`WebDriverBiDiServer.json not written within ${timeoutMs} ms`);
}

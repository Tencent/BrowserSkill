// Local HTTP server for test pages plus the WebSocket endpoint the probe extension dials.

import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { handleUpgrade } from "./ws.mjs";

const NONCE_RE = /^[a-z0-9-]{1,64}$/;

export const DIALOG_VARIANTS = [
  "head-inline",
  "body-end",
  "domcontentloaded",
  "load",
  "timeout-0",
  "timeout-300",
  "iframe-head-inline",
];

export const CONSOLE_VARIANTS = ["console-head", "console-load"];

function html({ title, head = "", body = "", style = "" }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${
    style ? `<style>${style}</style>` : ""
  }${head}</head><body>${body}</body></html>`;
}

function pageFor(url) {
  const parts = url.pathname.split("/").filter(Boolean);
  const query = url.searchParams;
  const nonce = query.get("n") ?? "none";
  if (!NONCE_RE.test(nonce)) return null;
  const message = JSON.stringify(`bsk:${nonce}`);
  const mark = "window.__bskPage = { firedAt: performance.now() };";
  const alertJs = `${mark} alert(${message});`;
  const consoleJs = `${mark} console.log(${message});`;

  if (parts[0] === "page" && parts[1]) {
    const name = parts[1].replace(/[^a-z0-9-]/gi, "");
    const color = /^[0-9a-f]{6}$/i.test(query.get("color") ?? "") ? query.get("color") : "ffffff";
    return html({
      title: name,
      style: `html,body{margin:0;height:100%;background:#${color}}`,
      body: `<h1>${name}</h1>`,
    });
  }

  if (parts[0] === "long") {
    const bands = ["ff0000", "ffff00", "00ff00", "00ffff", "0000ff"];
    const bandHeight = 1200;
    return html({
      title: "long",
      style: "html,body{margin:0}div{width:100%}",
      body: bands
        .map((c) => `<div style="height:${bandHeight}px;background:#${c}"></div>`)
        .join(""),
    });
  }

  if (parts[0] === "anim") {
    return html({
      title: "anim",
      style:
        "html,body{margin:0;height:100%}#box{width:200px;height:200px;background:#e33;position:absolute;animation:m 1s linear infinite alternate}@keyframes m{from{left:0}to{left:600px}}",
      body: '<div id="box"></div><h1 id="n">0</h1><script>let i=0;(function f(){document.getElementById("n").textContent=i++;requestAnimationFrame(f)})()</script>',
    });
  }

  if (parts[0] === "dialog" && parts[1]) {
    const variant = parts[1];
    const scripts = {
      "head-inline": { head: `<script>${alertJs}</script>` },
      "body-end": { body: `<p>body</p><script>${alertJs}</script>` },
      domcontentloaded: {
        head: `<script>document.addEventListener("DOMContentLoaded",()=>{${alertJs}})</script>`,
      },
      load: { head: `<script>addEventListener("load",()=>{${alertJs}})</script>` },
      "timeout-0": { head: `<script>setTimeout(()=>{${alertJs}},0)</script>` },
      "timeout-300": { head: `<script>setTimeout(()=>{${alertJs}},300)</script>` },
      "iframe-head-inline": {
        body: `<iframe src="/dialog/head-inline?n=${nonce}" width="300" height="100"></iframe>`,
      },
      "console-head": { head: `<script>${consoleJs}</script>` },
      "console-load": { head: `<script>addEventListener("load",()=>{${consoleJs}})</script>` },
    }[variant];
    if (!scripts) return null;
    return html({ title: `dialog ${variant}`, ...scripts });
  }

  return null;
}

class ProbeHub extends EventEmitter {
  socket = null;
  connectCount = 0;
  hellos = [];
  #seq = 0;
  #pending = new Map();

  attach(socket, hello) {
    this.socket = socket;
    this.connectCount += 1;
    this.hellos.push({ ...hello, receivedAt: Date.now(), origin: socket.origin });
    socket.on("message", (text) => this.#onMessage(text));
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      for (const [, p] of this.#pending) p.reject(new Error("probe disconnected"));
      this.#pending.clear();
      this.emit("disconnected", { at: Date.now() });
    });
    this.emit("connected", this.hellos.at(-1));
  }

  get lastHello() {
    return this.hellos.at(-1) ?? null;
  }

  waitConnected(afterCount, timeoutMs = 20000) {
    if (this.connectCount > afterCount) return Promise.resolve(this.lastHello);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("connected", onConnected);
        reject(new Error(`probe did not connect within ${timeoutMs} ms`));
      }, timeoutMs);
      const onConnected = (hello) => {
        clearTimeout(timer);
        resolve(hello);
      };
      this.once("connected", onConnected);
    });
  }

  async request(method, params = {}, { timeoutMs = 15000 } = {}) {
    if (!this.socket) await this.waitConnected(this.connectCount, timeoutMs);
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`probe ${method} timed out after ${timeoutMs} ms`));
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
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  call(path, ...args) {
    return this.request("call", { path, args });
  }

  waitEvent(name, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(name, onEvent);
        reject(new Error(`probe event ${name} not seen within ${timeoutMs} ms`));
      }, timeoutMs);
      const onEvent = (data) => {
        if (!predicate(data)) return;
        clearTimeout(timer);
        this.off(name, onEvent);
        resolve(data);
      };
      this.on(name, onEvent);
    });
  }

  #onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.event) {
      this.emit(msg.event, msg.data);
      this.emit("probe-event", msg);
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (!pending) return;
    this.#pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error.message ?? String(msg.error)));
    else pending.resolve(msg.result);
  }
}

export async function startServer() {
  const hubs = new Map();
  const hubFor = (token) => {
    if (!hubs.has(token)) hubs.set(token, new ProbeHub());
    return hubs.get(token);
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = pageFor(url);
    if (body == null) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    // ?delay=ms holds <body> back like a real page still downloading, while <head> scripts run.
    const delay = Math.min(Number(url.searchParams.get("delay")) || 0, 5000);
    const split = body.indexOf("<body>");
    if (!delay || split === -1) {
      res.end(body);
      return;
    }
    res.write(body.slice(0, split));
    setTimeout(() => res.end(body.slice(split)), delay);
  });

  server.on("upgrade", (req, socket) => {
    if (!req.url.startsWith("/probe")) {
      socket.destroy();
      return;
    }
    handleUpgrade(req, socket, (conn) => {
      const timer = setTimeout(() => conn.close(1008), 5000);
      conn.once("message", (text) => {
        clearTimeout(timer);
        let hello;
        try {
          hello = JSON.parse(text);
        } catch {
          conn.close(1008);
          return;
        }
        if (hello.type !== "hello" || typeof hello.token !== "string") {
          conn.close(1008);
          return;
        }
        hubFor(hello.token).attach(conn, hello);
      });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    origin,
    url: (path) => `${origin}${path}`,
    hub: hubFor,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

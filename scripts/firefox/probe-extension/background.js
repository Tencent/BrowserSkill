/* global BSK_PROBE */
// Event-page side of the M0 probe. Dials the harness over WebSocket (the same way the real
// extension dials the daemon) and executes a fixed set of commands. No eval: Firefox MV3 forbids it.

const startedAt = Date.now();
const tracked = new Set();
let socket = null;
let connects = 0;
let reconnectTimer = null;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function emit(event, data) {
  send({ event, data });
}

function resolvePath(path) {
  const parts = path.split(".");
  let parent = null;
  let value = browser;
  for (const part of parts) {
    parent = value;
    value = value?.[part];
  }
  return { parent, value };
}

async function recordStart() {
  const { starts = [] } = await browser.storage.session.get("starts");
  starts.push(startedAt);
  await browser.storage.session.set({ starts });
  return starts;
}
const startsReady = recordStart();

function pageScript(tabId, func, args = [], { world = "ISOLATED", allFrames = false } = {}) {
  return browser.scripting.executeScript({ target: { tabId, allFrames }, world, func, args });
}

const handlers = {
  async call({ path, args = [] }) {
    const { parent, value } = resolvePath(path);
    if (typeof value !== "function") throw new Error(`${path} is not a function`);
    return await value.apply(parent, args);
  },

  async has({ paths }) {
    return Object.fromEntries(paths.map((p) => [p, typeof resolvePath(p).value]));
  },

  async state() {
    const session = await browser.storage.session.get(["starts", "lastAlarmAt"]);
    const local = await browser.storage.local.get("config");
    return { startedAt, connects, ...session, config: local.config ?? {} };
  },

  async configure(config) {
    await browser.storage.local.set({ config });
    if (config.alarms) await browser.alarms.create("bsk-wake", { periodInMinutes: 0.5 });
    else await browser.alarms.clear("bsk-wake");
    return config;
  },

  async track({ tabId }) {
    tracked.add(tabId);
    return [...tracked];
  },

  async untrack({ tabId }) {
    tracked.delete(tabId);
    return [...tracked];
  },

  async registerHook({ matches }) {
    await browser.scripting.unregisterContentScripts({ ids: ["bsk-hook"] }).catch(() => {});
    await browser.scripting.registerContentScripts([
      {
        id: "bsk-hook",
        matches,
        js: ["hook.js"],
        runAt: "document_start",
        world: "MAIN",
        allFrames: true,
        persistAcrossSessions: false,
      },
    ]);
    return true;
  },

  async unregisterHook() {
    await browser.scripting.unregisterContentScripts({ ids: ["bsk-hook"] }).catch(() => {});
    return true;
  },

  async readHook({ tabId }) {
    const results = await pageScript(
      tabId,
      () => ({
        url: location.href,
        hook: window.__bskHook ?? null,
        page: window.__bskPage ?? null,
      }),
      [],
      { world: "MAIN", allFrames: true },
    );
    return results.map((r) => ({ frameId: r.frameId, ...r.result }));
  },

  async setMarker({ tabId, marker }) {
    await pageScript(tabId, (m) => sessionStorage.setItem("bsk-marker", m), [marker]);
    return true;
  },

  async pageMetrics({ tabId }) {
    const [r] = await pageScript(tabId, () => ({
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      innerWidth,
      innerHeight,
      devicePixelRatio,
    }));
    return r.result;
  },

  async contentProbe({ tabId }) {
    const [r] = await pageScript(tabId, () => ({
      openOrClosedShadowRoot: "openOrClosedShadowRoot" in document.documentElement,
      runtimeGetFrameId: typeof browser?.runtime?.getFrameId,
      exportFunction: typeof exportFunction,
      cloneInto: typeof cloneInto,
      wrappedJSObject: typeof window.wrappedJSObject,
    }));
    return r.result;
  },

  async testInjectImmediately({ tabId }) {
    try {
      const [r] = await browser.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        injectImmediately: true,
        func: () => document.readyState,
      });
      return { ok: true, readyState: r.result };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  },
};

async function onMessage(text) {
  const { id, method, params } = JSON.parse(text);
  try {
    const handler = handlers[method];
    if (!handler) throw new Error(`unknown method ${method}`);
    send({ id, result: (await handler(params ?? {})) ?? null });
  } catch (e) {
    send({ id, error: { message: String(e?.message ?? e) } });
  }
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const ws = new WebSocket(BSK_PROBE.url);
  socket = ws;
  ws.addEventListener("open", async () => {
    connects += 1;
    const starts = await startsReady;
    ws.send(
      JSON.stringify({
        type: "hello",
        token: BSK_PROBE.token,
        startedAt,
        starts,
        connects,
        uuid: new URL(browser.runtime.getURL("/")).host,
        hostPermission: await browser.permissions.contains({ origins: ["<all_urls>"] }),
        permissions: await browser.permissions.getAll(),
        browserInfo: await browser.runtime.getBrowserInfo(),
      }),
    );
  });
  ws.addEventListener("message", (e) => onMessage(e.data));
  ws.addEventListener("close", () => {
    if (socket === ws) socket = null;
    reconnectTimer = setTimeout(connect, 1000);
  });
}

browser.tabs.onActivated.addListener((info) => emit("tabs.onActivated", info));

browser.webNavigation.onCommitted.addListener(async (details) => {
  emit("webNavigation.onCommitted", details);
  if (!tracked.has(details.tabId)) return;
  const started = performance.now();
  try {
    await browser.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [details.frameId] },
      world: "MAIN",
      injectImmediately: true,
      files: ["hook.js"],
    });
    emit("hookInjected", { ...details, ok: true, injectMs: performance.now() - started });
  } catch (e) {
    emit("hookInjected", { ...details, ok: false, error: String(e) });
  }
});

browser.webNavigation.onCompleted.addListener((details) =>
  emit("webNavigation.onCompleted", details),
);

browser.alarms.onAlarm.addListener(async (alarm) => {
  await browser.storage.session.set({ lastAlarmAt: Date.now() });
  emit("alarm", { name: alarm.name, at: Date.now() });
  connect();
});

connect();

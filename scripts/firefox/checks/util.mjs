import { setTimeout as sleep } from "node:timers/promises";

export { sleep };

export async function waitTabsComplete(hub, tabIds, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const pending = new Set(tabIds);
  while (pending.size && Date.now() < deadline) {
    for (const id of [...pending]) {
      const tab = await hub.call("tabs.get", id);
      if (tab.status === "complete" && tab.url !== "about:blank") pending.delete(id);
    }
    if (pending.size) await sleep(200);
  }
  if (pending.size) throw new Error(`tabs not loaded: ${[...pending].join(",")}`);
}

// Order-insensitive description of what the user would expect to get back after a restart.
export async function describeWindows(hub, { origin }) {
  const windows = await hub.call("windows.getAll", { populate: true, windowTypes: ["normal"] });
  const groups = await hub.call("tabGroups.query", {}).catch(() => []);
  const groupTitle = new Map(groups.map((g) => [g.id, g.title]));
  return windows
    .map((w) => ({
      windowId: w.id,
      tabs: w.tabs
        .filter((t) => t.url?.startsWith(origin))
        .map((t) => ({
          tabId: t.id,
          path: t.url.slice(origin.length),
          pinned: t.pinned,
          group: t.groupId != null && t.groupId !== -1 ? (groupTitle.get(t.groupId) ?? "?") : null,
          active: t.active,
        })),
      foreign: w.tabs.filter((t) => !t.url?.startsWith(origin)).map((t) => t.url),
    }))
    .filter((w) => w.tabs.length);
}

export function windowSignature(w) {
  return w.tabs.map((t) => `${t.path}|${t.pinned ? "pinned" : ""}|${t.group ?? ""}`).join(" , ");
}

// Privileged about: pages refuse script.evaluate without MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, so probe
// navigator.webdriver in a fresh web page.
export async function webdriverFlag(bidi, url) {
  const { context } = await bidi.send("browsingContext.create", { type: "tab", background: true });
  await bidi.send("browsingContext.navigate", { context, url, wait: "complete" });
  const r = await bidi.send("script.evaluate", {
    expression: "navigator.webdriver",
    target: { context },
    awaitPromise: false,
  });
  await bidi.send("browsingContext.close", { context });
  return r.result?.value ?? null;
}

export function diffKeys(a, b, ignore = () => false) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out = [];
  for (const k of keys) {
    if (ignore(k)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k]))
      out.push({ name: k, before: a[k], after: b[k] });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

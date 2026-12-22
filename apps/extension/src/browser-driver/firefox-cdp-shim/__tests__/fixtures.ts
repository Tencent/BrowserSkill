import { createServer, type Server } from "node:http";

/** Pages that exercise the observe path: forms, landmarks, frames, overlays, scroll. */
export const PAGES: Record<string, string> = {
  form: `<!doctype html><title>Form</title>
<main>
  <h1>Sign up</h1>
  <form id="f">
    <label for="name">Full name</label><input id="name" placeholder="Jane Doe">
    <label>Email <input type="email" name="email" value="a@b.c"></label>
    <input type="password" aria-label="Password">
    <label><input type="checkbox" checked> Remember me</label>
    <fieldset><legend>Plan</legend>
      <label><input type="radio" name="plan" value="free" checked> Free</label>
      <label><input type="radio" name="plan" value="pro"> Pro</label>
    </fieldset>
    <select aria-label="Country"><option>China</option><option selected>Japan</option></select>
    <textarea aria-label="Bio">hello</textarea>
    <button type="submit">Create account</button>
    <button type="button" disabled>Disabled</button>
  </form>
</main>`,
  nav: `<!doctype html><title>Nav</title>
<header><nav aria-label="Primary"><ul>
  <li><a href="/a">Home</a></li><li><a href="/b">Docs</a></li><li><a href="/c" aria-current="page">Blog</a></li>
</ul></nav></header>
<main><h1>Articles</h1><h2>Latest</h2>
  <article><h3><a href="/p/1">First post</a></h3><p>Some text <strong>bold</strong>.</p></article>
  <article><h3><a href="/p/2">Second post</a></h3><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Cover" width="40" height="30"></article>
  <div role="button" tabindex="0">Fake button</div>
  <span onclick="void 0" style="cursor:pointer">Clickable span</span>
  <details><summary>More</summary><p>Hidden detail</p></details>
  <div aria-hidden="true"><button>Hidden button</button></div>
  <div style="display:none"><button>None button</button></div>
</main>
<footer><a href="/about">About</a></footer>`,
  frame: `<!doctype html><title>Frame</title>
<main><h1>Host</h1><button>Outer</button>
<iframe title="Child" style="width:400px;height:150px;border:0" srcdoc="<button>Inner action</button><a href='#x'>Inner link</a>"></iframe>
</main>`,
  overlay: `<!doctype html><title>Overlay</title>
<style>#m{position:fixed;inset:0;background:#0008;display:flex;align-items:center;justify-content:center}
#d{background:#fff;padding:20px}</style>
<main><button>Behind</button></main>
<div id="m"><div id="d" role="dialog" aria-modal="true" aria-labelledby="t"><h2 id="t">Confirm</h2>
<button>OK</button><button>Cancel</button></div></div>`,
  scroll: `<!doctype html><title>Scroll</title>
<main>${Array.from({ length: 60 }, (_, i) => `<p><a href="/item/${i}">Item ${i}</a></p>`).join("")}</main>
<div style="height:120px;overflow:auto;width:200px" aria-label="Box">${Array.from(
    { length: 20 },
    (_, i) => `<button>Inner ${i}</button>`,
  ).join("")}</div>`,
  widgets: `<!doctype html><title>Widgets</title>
<main>
  <div role="tablist" aria-label="Sections">
    <button role="tab" aria-selected="true" aria-controls="p1" id="t1">Overview</button>
    <button role="tab" aria-selected="false" aria-controls="p2" id="t2" tabindex="-1">Specs</button>
  </div>
  <div role="tabpanel" id="p1" aria-labelledby="t1"><p>Overview text</p></div>
  <button aria-haspopup="menu" aria-expanded="false">Actions</button>
  <button role="switch" aria-checked="true">Dark mode</button>
  <div role="checkbox" aria-checked="mixed" tabindex="0">Select all</div>
  <input role="combobox" aria-expanded="false" aria-autocomplete="list" aria-label="Search city">
  <input type="range" min="0" max="10" value="3" aria-label="Volume">
  <button><svg width="16" height="16" aria-hidden="true"><path d="M0 0h16v16H0z"/></svg><span class="sr">Close</span></button>
  <button aria-label="Settings"><svg width="16" height="16"><path d="M0 0h16v16H0z"/></svg></button>
  <a href="/x" title="Tooltip only"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" width="16" height="16"></a>
  <div contenteditable="true" aria-label="Editor">Editable text</div>
  <p style="visibility:hidden"><button>Invisible</button></p>
  <table><caption>Prices</caption><thead><tr><th>Plan</th><th>Price</th></tr></thead>
    <tbody><tr><td>Free</td><td><a href="/buy/free">$0</a></td></tr><tr><td>Pro</td><td><a href="/buy/pro">$9</a></td></tr></tbody></table>
</main>`,
  shadow: `<!doctype html><title>Shadow</title>
<main><h1>Components</h1>
<x-card id="open"><span slot="title">Slotted title</span></x-card>
<x-closed id="closed"></x-closed>
</main>
<script>
customElements.define("x-card", class extends HTMLElement { constructor() { super();
  this.attachShadow({ mode: "open" }).innerHTML = '<h2><slot name="title"></slot></h2><button>Open shadow action</button><input aria-label="Shadow input">'; } });
customElements.define("x-closed", class extends HTMLElement { constructor() { super();
  this.attachShadow({ mode: "closed" }).innerHTML = '<button>Closed shadow action</button>'; } });
</script>`,
  xorigin: `<!doctype html><title>Cross origin</title>
<main><h1>Embedder</h1><button>Top action</button>
<iframe title="Remote" style="width:500px;height:200px;border:0" src="__XORIGIN__/page/remote"></iframe>
<iframe title="Same" style="width:300px;height:100px;border:0" srcdoc="<label>Inner <input value='x'></label>"></iframe>
</main>`,
  remote: `<!doctype html><title>Remote</title><h2>Remote frame</h2><button>Remote action</button><a href="/r">Remote link</a>
<iframe title="Nested" style="width:200px;height:80px;border:0" srcdoc="<button>Nested action</button>"></iframe>`,
  modal: `<!doctype html><title>Modal</title>
<main><button>Behind modal</button><p>Background text</p></main>
<dialog id="d"><form method="dialog"><h2>Native modal</h2><input aria-label="Code"><button>Close</button></form></dialog>
<script>document.getElementById("d").showModal();</script>`,
  scrolled: `<!doctype html><title>Scrolled</title>
<header style="position:sticky;top:0;background:#fff;z-index:5"><a href="/home">Sticky home</a></header>
<main>${Array.from({ length: 40 }, (_, i) => `<p><button>Row ${i}</button></p>`).join("")}</main>
<div style="position:fixed;right:10px;bottom:10px;z-index:3"><button>Fixed chat</button></div>
<div style="position:absolute;top:900px;left:400px;transform:rotate(10deg)"><button>Rotated</button></div>
<script>addEventListener("load", () => scrollTo(0, 600));</script>`,
  stack: `<!doctype html><title>Stack</title>
<style>.a{position:absolute;top:40px;left:40px;width:200px;height:100px;background:#eee}
.b{position:absolute;top:60px;left:60px;width:200px;height:100px;background:#ccc}</style>
<div class="a" style="z-index:2"><button>Upper card</button></div>
<div class="b" style="z-index:1"><button>Lower card</button></div>
<div style="position:relative;top:200px;opacity:.5"><button>Translucent</button></div>
<div style="margin-top:260px;pointer-events:none"><button>No pointer</button></div>`,
};

type EvalFixture = {
  id: string;
  routes: string[];
  render(input: {
    pathname: string;
    runId: string;
    query: URLSearchParams;
    record: () => void;
  }): string;
};

let evalFixtures: Promise<EvalFixture[]> | undefined;
function loadEvalFixtures(): Promise<EvalFixture[]> {
  evalFixtures ??= (async () => {
    const { readdirSync } = await import("node:fs");
    const dir = new URL("../../../../../../evals/browser/fixtures/pages/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".fixture.mjs"));
    return Promise.all(
      files.map(async (f) => (await import(new URL(f, dir).href)).default as EvalFixture),
    );
  })();
  return evalFixtures;
}

const PUBLIC_SITES: Record<string, string> = {
  "site-example": "https://example.com/",
  "site-wikipedia": "https://en.wikipedia.org/wiki/Firefox",
  "site-hn": "https://news.ycombinator.com/",
  "site-mdn": "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog",
  "site-github": "https://github.com/mozilla-firefox/firefox",
};

/** Local fixtures, the eval suite's pages, and (opt-in) a few public sites. */
export async function observeTargets(origin: string): Promise<{ name: string; url: string }[]> {
  const local = OBSERVED_PAGES.map((name) => ({ name, url: `${origin}/page/${name}` }));
  const evals = (await loadEvalFixtures()).map((f) => ({
    name: `eval-${f.id}`,
    url: `${origin}/eval${f.routes[0]}`,
  }));
  const sites = process.env.BSK_V13_PUBLIC
    ? Object.entries(PUBLIC_SITES).map(([name, url]) => ({ name, url }))
    : [];
  return [...local, ...evals, ...sites];
}

export async function startFixtureServer(): Promise<{ origin: string; server: Server }> {
  const fixtures = await loadEvalFixtures();
  const serve = (xorigin: () => string) =>
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const route = path.startsWith("/eval/") ? path.slice("/eval".length) : path;
      const fixture = fixtures.find((f) => f.routes.includes(route));
      // Form actions and links in the eval pages are root-relative (`/result`), so both
      // `/eval/form` and `/result` resolve to the fixture.
      if (fixture && !path.startsWith("/page/")) {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        try {
          response.end(
            fixture.render({
              pathname: route,
              runId: "v13",
              query: url.searchParams,
              record: () => {},
            }),
          );
        } catch (error) {
          response.end(`render failed: ${String(error)}`);
        }
        return;
      }
      const name = path.replace(/^\/page\//, "");
      const body = (PAGES[name] ?? `<!doctype html><title>${name}</title><p>${name}</p>`).replace(
        "__XORIGIN__",
        xorigin(),
      );
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(body);
    });
  const listen = async (server: Server, host?: string) => {
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    return (server.address() as { port: number }).port;
  };
  let remoteOrigin = "";
  const remote = serve(() => remoteOrigin);
  // "localhost" vs "127.0.0.1" makes the child cross-site, not just cross-origin.
  remoteOrigin = `http://localhost:${await listen(remote)}`;
  const server = serve(() => remoteOrigin);
  const port = await listen(server, "127.0.0.1");
  server.on("close", () => remote.close());
  return { origin: `http://127.0.0.1:${port}`, server };
}

/** Pages that are frames of other fixtures, not observed on their own. */
export const OBSERVED_PAGES = Object.keys(PAGES).filter((name) => name !== "remote");

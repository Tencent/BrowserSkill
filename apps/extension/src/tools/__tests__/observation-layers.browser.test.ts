// @vitest-environment node
// Reuses the CI browser opt-in; every run owns its Chrome profile.
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import {
  type FrameDocumentGraph,
  type FrameDocumentInfo,
  toFrameDocumentHandle,
} from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { handleClick } from "../interaction";
import { handleObserve, handleSnapshot } from "../observation";
import { type CdpRunner, createStubCdpRunner } from "../shared";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;
type FrameTree = { frame: { id: string; loaderId?: string }; childFrames?: FrameTree[] };

type Case = {
  name: string;
  width: number;
  role?: string;
  native?: string;
  modal?: boolean;
  small?: boolean;
  ariaModal?: boolean;
  ignored?: boolean;
  backdrop?: boolean;
  transparent?: boolean;
  frame?: boolean;
  transparentBackdrop?: boolean;
  hiddenCoverWithToggle?: boolean;
  clippedDrawerBackdrop?: boolean;
  transformedClippedFixedDrawer?: boolean;
  zeroHeightBodyModal?: boolean;
  portalNegZBackdrop?: boolean;
  fixedAppShell?: boolean;
  nonMainAppShellAndSliverAccordion?: boolean;
  customModalOverDivSoup?: boolean;
  /** Markup placed before and after the page content. */
  before?: string;
  after?: string;
  /** The drawer covers the page only when opened on a narrow screen. */
  responsive?: boolean;
};

const BACKGROUND = '<div id="background"></div>';
const DRAWER_LINK = '<a href="#home">Home</a>';

const cases: Case[] = [
  { name: "sidebar 64%", width: 64 },
  { name: "sidebar 95%", width: 95 },
  { name: "nonmodal dialog role", width: 64, role: "dialog" },
  { name: "nonmodal alertdialog role", width: 64, role: "alertdialog" },
  { name: "native show", width: 64, native: "show" },
  { name: "native showModal", width: 64, native: "showModal", modal: true },
  { name: "ARIA modal", width: 64, role: "dialog", modal: true },
  { name: "small native modal", width: 20, native: "showModal", small: true, modal: true },
  { name: "small ARIA modal", width: 20, role: "dialog", small: true, modal: true },
  { name: "ignored ARIA modal", width: 64, role: "dialog", ariaModal: true, ignored: true },
  { name: "ARIA modal on a non-dialog", width: 64, ariaModal: true },
  { name: "CSS backdrop", width: 64, backdrop: true },
  { name: "transparent click-away backdrop", width: 64, backdrop: true, transparentBackdrop: true },
  { name: "pointer-transparent sidebar", width: 95, transparent: true },
  { name: "iframe beside sidebar", width: 64, frame: true },
  // Positioned boxes that span the viewport without covering the page. Layout
  // rectangles and layer paint order alone cannot tell them from a backdrop.
  { name: "negative z-index background", width: 64, before: BACKGROUND },
  {
    name: "clip-path drawer",
    width: 64,
    after: `<nav id="drawer" style="clip-path:inset(0 100% 0 0)">${DRAWER_LINK}</nav>`,
  },
  {
    name: "overflow-clipped drawer",
    width: 64,
    after: `<div id="clip"><nav id="clipped">${DRAWER_LINK}</nav></div>`,
  },
  {
    name: "visible toggle in a hidden drawer",
    width: 64,
    after: `<nav id="drawer" style="visibility:hidden">${DRAWER_LINK}<button id="toggle" style="visibility:visible">Menu</button></nav>`,
  },
  {
    name: "responsive navigation",
    width: 64,
    before: BACKGROUND,
    after: `<button id="toggle">Menu</button><nav id="drawer" class="responsive">${DRAWER_LINK}</nav>`,
    responsive: true,
  },
  { name: "hidden narrow-nav cover with visible toggle", width: 100, hiddenCoverWithToggle: true },
  { name: "zero-width overflow-clipped drawer backdrop", width: 100, clippedDrawerBackdrop: true },
  {
    name: "transformed zero-width overflow-clipped fixed drawer backdrop",
    width: 100,
    transformedClippedFixedDrawer: true,
  },
  {
    name: "zero-height overflow-hidden body with visible absolute ARIA modal",
    width: 64,
    zeroHeightBodyModal: true,
    modal: true,
  },
  {
    name: "negative-z backdrop inside positive-z modal portal wrapper",
    width: 64,
    portalNegZBackdrop: true,
    modal: true,
  },
  { name: "fixed app shell wrapping main and iframe", width: 64, fixedAppShell: true, frame: true },
  {
    name: "non-main fixed SPA workspace shell with elevated header and 1px collapsed accordion",
    width: 64,
    nonMainAppShellAndSliverAccordion: true,
  },
  {
    name: "custom non-ARIA modal with header and h1 over div-soup page",
    width: 64,
    customModalOverDivSoup: true,
    modal: true,
  },
];

function fixture(c: Case): string {
  if (c.hiddenCoverWithToggle) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { margin:0; }
      main { margin-left:200px; padding:8px; }
      button { display:block; width:160px; height:32px; margin:0 0 8px; padding:0; }
      #sidebar { position:fixed; left:0; top:0; width:180px; height:100vh; z-index:11; background:#fff; padding:8px; }
      #narrow-nav-mask { position:fixed; inset:0; z-index:9; background:#0008; visibility:hidden; opacity:0; }
      #narrow-nav { position:fixed; inset:0; z-index:10; visibility:hidden; }
      #nav-toggle { position:absolute; right:8px; top:8px; visibility:visible; width:48px; height:32px; }
      #offscreen { position:absolute; top:150vh; left:220px; width:120px; }
    </style>
    <div style="position:fixed;inset:0;z-index:-1;background:#fafafa"></div>
    <aside id="sidebar"><button id="publish-nav">发表</button></aside>
    <main>
      <button id="main">Main action</button>
      <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    </main>
    <button id="offscreen">Offscreen action</button>
    <div id="narrow-nav-mask"></div>
    <nav id="narrow-nav" aria-label="窄屏导航">
      <button id="nav-toggle">窄屏开关</button>
    </nav>`;
  }
  if (c.clippedDrawerBackdrop || c.transformedClippedFixedDrawer) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { margin:0; }
      main { padding:8px; }
      button { display:block; width:160px; height:32px; margin:0 0 8px; padding:0; }
      #drawer-host { position:fixed; left:0; top:0; width:0; height:100vh; overflow:hidden; z-index:10; ${c.transformedClippedFixedDrawer ? "transform:translateX(0);" : ""} }
      #drawer-backdrop { position:${c.transformedClippedFixedDrawer ? "fixed" : "absolute"}; left:0; top:0; width:100vw; height:100vh; background:#0008; }
    </style><main>
      <button id="main">Main action</button>
      <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    </main>
    <div id="drawer-host"><div id="drawer-backdrop"></div></div>`;
  }
  if (c.zeroHeightBodyModal) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html { margin:0; }
      body { margin:0; height:0; overflow:hidden; }
      main { position:absolute; left:0; top:0; width:100vw; padding:8px; }
      button { display:block; width:160px; height:32px; margin:0 0 8px; padding:0; }
      #panel { position:absolute; left:20vw; top:20vh; width:60vw; height:200px; background:#fff; z-index:20; padding:8px; }
      #offscreen { position:absolute; top:150vh; left:8px; width:120px; }
    </style><main>
      <button id="main">Main action</button>
      <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    </main>
    <button id="offscreen">Offscreen action</button>
    <div id="panel" role="dialog" aria-modal="true"><button id="inside">Panel action</button></div>`;
  }
  if (c.portalNegZBackdrop) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { margin:0; }
      main { padding:8px; }
      button { display:block; width:160px; height:32px; margin:0 0 8px; padding:0; }
      #portal { position:fixed; inset:0; z-index:1000; pointer-events:none; }
      #portal-backdrop { position:fixed; inset:0; z-index:-1; pointer-events:auto; background:#0008; }
      #panel { position:relative; margin:80px auto; width:360px; height:160px; background:#fff; padding:8px; pointer-events:auto; }
      #offscreen { position:absolute; top:150vh; left:8px; width:120px; }
    </style><main>
      <button id="main">Main action</button>
      <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    </main>
    <button id="offscreen">Offscreen action</button>
    <div id="portal">
      <div id="portal-backdrop"></div>
      <div id="panel" role="dialog"><button id="inside">Panel action</button></div>
    </div>`;
  }
  if (c.fixedAppShell) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { position:fixed; inset:0; margin:0; }
      #app { position:fixed; inset:0; display:flex; }
      aside { width:180px; height:100%; padding:8px; background:#fff; }
      main { flex:1; padding:8px; }
      button { display:block; width:140px; height:32px; margin:0 0 8px; padding:0; }
      iframe { width:100%; height:120px; border:0; }
    </style><div id="app">
      <aside><button id="inside">Panel action</button></aside>
      <main>
        <button id="main">Main action</button>
        <canvas aria-label="Main canvas" width="40" height="30"></canvas>
        <iframe srcdoc="<button id='child' onclick='parent.frameClicks++'>Frame action</button>"></iframe>
      </main>
    </div>`;
  }
  if (c.nonMainAppShellAndSliverAccordion) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { margin:0; }
      #top-header { position:fixed; top:0; left:0; right:0; height:48px; z-index:10; background:#fff; padding:8px; }
      #workspace { position:fixed; inset:0; padding-top:56px; z-index:2; background:#f8fafc; display:flex; }
      aside { width:180px; height:100%; padding:8px; background:#fff; }
      .pane { flex:1; padding:8px; }
      #sliver-accordion { width:320px; height:1px; overflow:hidden; }
      #sliver-drawer { position:fixed; left:0; top:0; width:1px; height:100vh; padding:0; overflow:hidden; z-index:20; }
      button { display:block; width:140px; height:32px; margin:0 0 8px; padding:0; }
    </style>
    <header id="top-header"><button id="inside">Panel action</button></header>
    <div id="workspace">
      <aside><button id="sidebar-btn">Sidebar nav</button></aside>
      <div class="pane">
        <h1>Workspace Studio</h1>
        <button id="main">Main action</button>
        <canvas aria-label="Main canvas" width="40" height="30"></canvas>
        <div id="sliver-accordion"><button id="hidden-acc-btn">Collapsed accordion action</button></div>
      </div>
    </div>
    <aside id="sliver-drawer"><button id="hidden-drawer-btn">Collapsed drawer action</button></aside>`;
  }
  if (c.customModalOverDivSoup) {
    return `<!doctype html><style>
      * { box-sizing: border-box; } html,body { margin:0; }
      .soup { padding:8px; }
      #custom-modal { position:fixed; inset:0; z-index:10; background:#0008; padding:40px; }
      #custom-card { width:360px; background:#fff; padding:12px; }
      button { display:block; width:140px; height:32px; margin:0 0 8px; padding:0; }
    </style>
    <div class="soup">
      <button id="main">Main action</button>
      <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    </div>
    <button id="offscreen" style="position:absolute;top:150vh;left:8px;width:120px">Offscreen action</button>
    <div id="custom-modal">
      <div id="custom-card">
        <header>Confirm Action</header>
        <h1>Delete Item?</h1>
        <button id="inside">Panel action</button>
      </div>
    </div>`;
  }
  const tag = c.native ? "dialog" : "aside";
  return `<!doctype html><style>
    * { box-sizing: border-box; } html,body { margin:0; }
    main { width:${100 - c.width}vw; padding:8px; }
    button { display:block; width:100%; height:32px; margin:0 0 8px; padding:0; }
    #panel { position:fixed; right:0; top:0; left:auto; bottom:auto; margin:0;
      width:${c.width}vw; height:${c.small ? "120px" : "100vh"}; max-width:none; max-height:none;
      background:white; border:0; padding:8px; z-index:10; ${c.transparent ? "pointer-events:none;" : ""} }
    #covered { position:absolute; top:200px; left:60vw; width:80px; }
    #offscreen { position:absolute; top:150vh; left:8px; width:120px; }
    #backdrop { position:fixed; inset:0; z-index:9; background:${c.transparentBackdrop ? "transparent" : "#0008"}; }
    iframe { width:100%; height:120px; border:0; }
    #background { position:fixed; inset:0; z-index:-1; background:linear-gradient(#eef,#fee); }
    #drawer { position:fixed; inset:0; z-index:20; background:white; }
    #drawer.responsive { clip-path:inset(0 100% 0 0); }
    @media (max-width:600px) { #drawer.responsive.open { clip-path:none; } }
    #clip { position:fixed; left:0; top:0; width:0; height:100vh; overflow:hidden; z-index:20; }
    #clipped { position:absolute; left:0; top:0; width:100vw; height:100vh; background:white; }
    #toggle { position:fixed; left:8px; bottom:8px; width:60px; z-index:30; }
  </style>${c.before ?? ""}<main>
    <button id="main">Main action</button>
    <canvas aria-label="Main canvas" width="40" height="30"></canvas>
    ${c.frame ? `<iframe srcdoc="<button id='child' onclick='parent.frameClicks++'>Frame action</button>"></iframe>` : ""}
  </main><button id="covered">Covered action</button>
  <button id="offscreen">Offscreen action</button>${c.after ?? ""}
  ${c.backdrop ? '<div id="backdrop"></div>' : ""}
  <${tag} id="panel" ${c.role ? `role="${c.role}"` : ""} ${c.ariaModal || (c.modal && !c.native) ? 'aria-modal="true"' : c.role ? 'aria-modal="false"' : ""} ${c.ignored ? 'aria-hidden="true"' : ""}>
    <button id="inside">Panel action</button>
  </${tag}>`;
}

function partialOverlapFixture(): string {
  return `<!doctype html><style>
    * { box-sizing: border-box; } html,body { margin:0; min-height:2000px; }
    #sticky-bar { position:sticky; top:0; height:48px; width:100%; background:#fff; z-index:10; }
    #card-wrap { position:absolute; left:24px; top:180px; width:240px; height:180px; }
    #product-card { display:block; width:240px; height:180px; padding:12px; background:#f5f5f5; }
    #card-badge { position:absolute; top:4px; right:4px; width:48px; height:24px; background:#f50; color:#fff; }
    #sticky-grazed { position:absolute; left:300px; top:138px; width:160px; height:44px; }
    #fab-card { position:fixed; right:16px; bottom:16px; width:240px; height:120px; display:block; padding:12px; background:#f0f8ff; z-index:1; }
    #fab-ball { position:fixed; right:16px; bottom:16px; width:56px; height:56px; z-index:10; }
    #covered-container { position:absolute; left:40px; top:400px; width:160px; height:80px; background:#eee; }
    #escaped-child { position:absolute; left:190px; top:20px; width:130px; height:36px; }
    #partial-panel { position:fixed; left:30px; top:290px; width:180px; height:160px; z-index:10; background:#fff; padding:8px; }
    #truly-covered { position:absolute; left:50px; top:490px; width:120px; height:32px; }
    #neg-z-card { position:absolute; left:520px; top:220px; width:220px; height:100px; z-index:0; padding:16px; }
    #neg-z-bg { position:absolute; inset:0; z-index:-1; background:#eef; }
    #neg-z-bg-img { position:absolute; inset:0; width:100%; height:100%; }
    #neg-z-btn { width:150px; height:36px; }
  </style>
  <header id="sticky-bar"><span>Top Nav</span></header>
  <main>
    <div id="card-wrap">
      <a id="product-card" href="#product">Product Card</a>
      <span id="card-badge">促销</span>
    </div>
    <button id="sticky-grazed">Sticky Grazed</button>
    <a id="fab-card" href="#support-card">Corner Card</a>
    <div id="covered-container" role="button" tabindex="0">
      <span>Covered Container</span>
      <button id="escaped-child">Escaped Child</button>
    </div>
    <button id="truly-covered">Truly Covered</button>
    <div id="neg-z-card">
      <div id="neg-z-bg"><img id="neg-z-bg-img" alt="Decor" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" /></div>
      <button id="neg-z-btn">Over Negative Z</button>
    </div>
  </main>
  <aside id="partial-panel"><button id="panel-btn">Panel Button</button></aside>
  <button id="fab-ball">客服</button>`;
}

describe.skipIf(!process.env.BSK_TEST_CHROME)("real browser observation layers", () => {
  it.each([
    { deviceScale: 1, zoom: 1 },
    { deviceScale: 1.25, zoom: 1 },
    { deviceScale: 1.5, zoom: 1 },
    { deviceScale: 1, zoom: 1.1 },
  ])("preserves sidebar, modal and backdrop behavior at DPR $deviceScale / zoom $zoom", async ({
    deviceScale,
    zoom,
  }) => {
    const { withChrome } = await import(
      new URL(
        "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href
    );
    // A normal origin is needed for Chrome's saved page zoom to apply.
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>Observation layers</title>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      await withChrome(
        { executable: process.env.BSK_TEST_CHROME, deviceScale, zoom, startupTimeout: 30_000 },
        async (send: Send) => {
          const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
            url: "about:blank",
          });
          const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          const local: Send = (method, params) => send(method, params, sessionId);
          const evaluate = async <T>(expression: string) => {
            const reply = await local<{ result: { value: T }; exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              { expression, returnByValue: true, awaitPromise: true },
            );
            expect(reply.exceptionDetails).toBeUndefined();
            return reply.result.value;
          };
          await local("Page.enable");
          await local("Page.bringToFront");
          await local("Page.navigate", { url });
          await expect.poll(() => evaluate("document.title")).toBe("Observation layers");
          const metrics = await local<{ cssVisualViewport: { zoom: number } }>(
            "Page.getLayoutMetrics",
          );
          expect(metrics.cssVisualViewport.zoom).toBeCloseTo(zoom, 4);
          expect(await evaluate<number>("devicePixelRatio")).toBeCloseTo(deviceScale * zoom, 4);
          const graph = async (): Promise<FrameDocumentGraph> => {
            const { frameTree } = await local<{ frameTree: FrameTree }>("Page.getFrameTree");
            const frames: FrameDocumentInfo[] = [];
            const visit = async (tree: FrameTree, parentFrameId?: string) => {
              const owner = parentFrameId
                ? await local<{ backendNodeId: number }>("DOM.getFrameOwner", {
                    frameId: tree.frame.id,
                  })
                : undefined;
              const loaderId = tree.frame.loaderId ?? "";
              frames.push({
                handle: toFrameDocumentHandle(4, { frameId: tree.frame.id, loaderId }),
                frameId: tree.frame.id,
                loaderId,
                parentFrameId,
                ownerBackendNodeId: owner?.backendNodeId,
                processKey: "root",
                isOutOfProcess: false,
              });
              for (const child of tree.childFrames ?? []) await visit(child, tree.frame.id);
            };
            await visit(frameTree);
            return { rootFrameId: frameTree.frame.id, frames };
          };
          const cdp: CdpRunner = createStubCdpRunner({
            send: (_tabId, method, params) => local(method, params),
            sendToFrame: (_handle, method, params) => local(method, params),
            getAttachmentId: () => sessionId,
            getFrameDocuments: graph,
          });
          const manager = new SessionManager({
            agentWindow: {
              create: async () => ({ windowId: 100, initialTabIds: [] }),
              remove: async () => {},
              ensureActiveTab: async () => 4,
            },
          });
          const ctx = await manager.start("layers");
          const tab = { id: 4, windowId: 100, active: true, url } as chrome.tabs.Tab;
          const tabsApi = { get: async () => tab, query: async () => [tab] };
          for (const c of cases) {
            await evaluate(`document.open(); document.write(${JSON.stringify(fixture(c))}); document.close();
          window.mainClicks=[]; window.frameClicks=0;
          document.querySelector('#main').onclick=e=>mainClicks.push(e.isTrusted);
          document.querySelector('canvas').getContext('2d').fillRect(0,0,40,30);
          scrollTo(0,0);
          ${c.native ? `document.querySelector('#panel').${c.native}();` : ""}`);
            if (c.frame)
              await expect
                .poll(() =>
                  evaluate(
                    "!!document.querySelector('iframe').contentDocument?.querySelector('#child')",
                  ),
                )
                .toBe(true);
            const observe = async () => {
              const result = await handleObserve(
                manager,
                { session_id: ctx.sessionId },
                { cdp, tabsApi, conditionalSurfaceProbe: false },
              );
              expect(result, c.name + ": " + JSON.stringify(result)).not.toHaveProperty("code");
              if (!("text" in result)) throw new Error("Observation failed");
              return result;
            };
            const result = await observe();
            const blocked = c.modal || c.backdrop || false;
            const mainRef = result.text.match(/(@e\d+) button "Main action"/)?.[1];
            expect(!!mainRef, c.name + "\n" + result.text).toBe(!blocked);
            expect(result.text.includes("@layers 2"), c.name + "\n" + result.text).toBe(blocked);
            if (blocked) expect(result.text, c.name).not.toContain('button "Offscreen action"');
            if (c.backdrop) expect(result.text, c.name).toContain("L1 mask cover=100%");
            expect(result.text.includes("[visual:screenshot]"), c.name + "\n" + result.text).toBe(
              !blocked,
            );
            if (!blocked) {
              const hit = await evaluate<boolean>(
                `(() => { const b=document.querySelector('#main'),r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b; })()`,
              );
              expect(hit, c.name).toBe(true);
              const clicked = await handleClick(
                manager,
                { session_id: ctx.sessionId, ref: mainRef },
                { cdp, tabsApi },
              );
              expect(clicked, c.name + ": " + JSON.stringify(clicked)).not.toHaveProperty("code");
              expect(await evaluate("mainClicks"), c.name).toEqual([true]);
            }
            if (c.hiddenCoverWithToggle) {
              expect(result.text, c.name).toContain('button "窄屏开关"');
              expect(result.text, c.name).toContain('button "发表"');
              expect(result.text, c.name).toContain('button "Offscreen action"');
            }
            if (!c.transparent && !c.small && !c.ignored && !blocked)
              expect(result.text, c.name).not.toContain('button "Covered action"');
            if (c.after?.includes('id="toggle"'))
              expect(result.text, c.name).toMatch(/@e\d+ button "Menu"/);
            if (c.responsive) {
              // Opened on a narrow screen the same drawer is a real cover.
              await local("Emulation.setDeviceMetricsOverride", {
                width: 390,
                height: 844,
                deviceScaleFactor: 0,
                mobile: false,
              });
              await expect.poll(() => evaluate("innerWidth")).toBeLessThanOrEqual(600);
              await evaluate("document.querySelector('#drawer').classList.add('open')");
              const narrow = await observe();
              expect(narrow.text, c.name + "\n" + narrow.text).toContain("@layers 2");
              expect(narrow.text, c.name).not.toContain('button "Main action"');
              await local("Emulation.clearDeviceMetricsOverride");
              await expect.poll(() => evaluate("innerWidth")).toBeGreaterThan(600);
              const wide = await observe();
              expect(wide.text, c.name + "\n" + wide.text).toContain("@layers 1");
              expect(wide.text, c.name).toMatch(/@e\d+ button "Main action"/);
            }
            if (c.frame) {
              const frameRef = result.text.match(/(@e\d+) button "Frame action"/)?.[1];
              expect(frameRef, result.text).toBeDefined();
              const clicked = await handleClick(
                manager,
                { session_id: ctx.sessionId, ref: frameRef },
                { cdp, tabsApi },
              );
              expect(clicked).not.toHaveProperty("code");
              expect(await evaluate("frameClicks")).toBe(1);
            }
            if (c.nonMainAppShellAndSliverAccordion) {
              expect(result.text, c.name).toContain('button "Panel action"');
              expect(result.text, c.name).toContain('button "Sidebar nav"');
              expect(result.text, c.name).not.toContain("Collapsed accordion action");
              expect(result.text, c.name).not.toContain("Collapsed drawer action");
            }
            if (
              c.hiddenCoverWithToggle ||
              c.clippedDrawerBackdrop ||
              c.transformedClippedFixedDrawer ||
              c.fixedAppShell ||
              c.nonMainAppShellAndSliverAccordion ||
              c.customModalOverDivSoup ||
              c.zeroHeightBodyModal ||
              c.portalNegZBackdrop
            ) {
              const snap = await handleSnapshot(
                manager,
                { session_id: ctx.sessionId },
                { cdp, tabsApi },
              );
              expect(snap, c.name).not.toHaveProperty("code");
              if ("text" in snap) {
                if (blocked) {
                  expect(snap.text, c.name).toContain("@layers 2 focus=L1");
                  expect(snap.text, c.name).toContain('button "Panel action"');
                  expect(snap.text, c.name).not.toContain('button "Main action"');
                } else {
                  expect(snap.text, c.name).toContain("@layers 1 focus=L1");
                  expect(snap.text, c.name).toContain("L1 page");
                  expect(snap.text, c.name).toMatch(/(@e\d+) button "Main action"/);
                  if (c.nonMainAppShellAndSliverAccordion) {
                    expect(snap.text, c.name).not.toContain("Collapsed accordion action");
                    expect(snap.text, c.name).not.toContain("Collapsed drawer action");
                  }
                }
              }
            }
          }

          // Real-DOM partial-overlap, sticky graze, floating widget graze, covered-container
          // child rescue, and negative z-index background regression check.
          await evaluate(`document.open(); document.write(${JSON.stringify(partialOverlapFixture())}); document.close();
          window.clicks = {};
          for (const id of ['product-card', 'sticky-grazed', 'fab-card', 'escaped-child', 'neg-z-btn']) {
            const el = document.getElementById(id);
            el.onclick = (e) => { e.preventDefault(); window.clicks[id] = [...(window.clicks[id] || []), e.isTrusted]; };
          }
          scrollTo(0, 100);`);
          await expect.poll(() => evaluate<number>("Math.round(scrollY)")).toBe(100);

          const partialObs = await handleObserve(
            manager,
            { session_id: ctx.sessionId },
            { cdp, tabsApi, conditionalSurfaceProbe: false },
          );
          expect(partialObs, JSON.stringify(partialObs)).not.toHaveProperty("code");
          if (!("text" in partialObs)) throw new Error("Partial-overlap observation failed");
          expect(partialObs.text).toContain("@layers 1 focus=L1");
          expect(partialObs.text).toContain("L1 page");
          expect(partialObs.text).not.toContain('button "Covered Container"');
          expect(partialObs.text).not.toContain('button "Truly Covered"');
          expect(partialObs.text).toContain('button "Panel Button"');
          expect(partialObs.text).toContain('button "客服"');

          const expectedTargets = [
            { id: "sticky-grazed", pattern: /(@e\d+) button "Sticky Grazed"/ },
            { id: "product-card", pattern: /(@e\d+) link "Product Card"/ },
            { id: "fab-card", pattern: /(@e\d+) link "Corner Card"/ },
            { id: "escaped-child", pattern: /(@e\d+) button "Escaped Child"/ },
            { id: "neg-z-btn", pattern: /(@e\d+) button "Over Negative Z"/ },
          ];
          for (const item of expectedTargets) {
            const ref = partialObs.text.match(item.pattern)?.[1];
            expect(ref, `${item.id}\n${partialObs.text}`).toBeDefined();
            const hit = await evaluate<boolean>(
              `(() => { const el=document.getElementById(${JSON.stringify(item.id)}), r=el.getBoundingClientRect(); const hit=document.elementFromPoint(r.x+r.width/2, r.y+r.height/2); return hit === el || el.contains(hit); })()`,
            );
            expect(hit, `elementFromPoint(${item.id})`).toBe(true);
            const clicked = await handleClick(
              manager,
              { session_id: ctx.sessionId, ref },
              { cdp, tabsApi },
            );
            expect(clicked, `${item.id}: ${JSON.stringify(clicked)}`).not.toHaveProperty("code");
            expect(await evaluate(`window.clicks[${JSON.stringify(item.id)}]`), item.id).toEqual([
              true,
            ]);
          }

          const partialSnap = await handleSnapshot(
            manager,
            { session_id: ctx.sessionId },
            { cdp, tabsApi },
          );
          expect(partialSnap, JSON.stringify(partialSnap)).not.toHaveProperty("code");
          if (!("text" in partialSnap)) throw new Error("Partial-overlap snapshot failed");
          for (const item of expectedTargets) {
            expect(partialSnap.text, item.id).toMatch(item.pattern);
          }
          expect(partialSnap.text).not.toContain('button "Truly Covered"');
        },
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 90_000);
});

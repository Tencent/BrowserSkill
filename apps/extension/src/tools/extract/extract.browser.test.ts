// @vitest-environment node
// Opt in with BSK_TEST_CHROME. Owns its browser, profile and local fixture server.
// Runs the collector exactly as handleExtract sends it: its source text, in an
// isolated world, followed by the same normalizer and byte budget.
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toFrameDocumentHandle } from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { handleExtract } from "../extract";
import { collectExtractDom } from "./collector";
import { fitExtractBudget, normalizeExtract } from "./normalize";
import type { ExtractParams, ExtractResult, RawCapture } from "./types";
import { ExtractionFailure, validateExtract } from "./validation";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;
type Outcome = { result?: ExtractResult; error?: string };
type Anchor = { host: string; selector: string };

const range = (count: number) => Array.from({ length: count }, (_, index) => index);
const plainTable = (rows: number, columns: number) =>
  `<div><div><table id="t"><thead><tr>${range(columns)
    .map((column) => `<th>H${column}</th>`)
    .join("")}</tr></thead><tbody>${range(rows)
    .map(
      (row) =>
        `<tr>${range(columns)
          .map((column) => `<td>${row}.${column}</td>`)
          .join("")}</tr>`,
    )
    .join("")}</tbody></table></div></div>`;
// Pinned columns rendered container-major: every left fragment, then every
// centre fragment for the same aria-rowindex.
const pinnedGrid = (rows: number, left: (row: number) => string, centre: (row: number) => string) =>
  `<div id="g" role="grid" aria-rowcount="${rows + 1}">
    <div role="rowgroup"><div role="row" aria-rowindex="1"><span role="columnheader" aria-colindex="1">Symbol</span></div></div>
    <div role="rowgroup"><div role="row" aria-rowindex="1"><span role="columnheader" aria-colindex="2">Price</span><span role="columnheader" aria-colindex="3">Change</span></div></div>
    <div role="rowgroup">${range(rows)
      .map(
        (row) =>
          `<div role="row" aria-rowindex="${row + 2}"><span role="gridcell" aria-colindex="1">${left(row)}</span></div>`,
      )
      .join("")}</div>
    <div role="rowgroup">${range(rows)
      .map(
        (row) =>
          `<div role="row" aria-rowindex="${row + 2}"><span role="gridcell" aria-colindex="2">${centre(row)}</span><span role="gridcell" aria-colindex="3">+${row}%</span></div>`,
      )
      .join("")}</div>
  </div>`;
const cells = (body: string) =>
  `<table id="t"><thead><tr>${"<th>H</th>".repeat(8)}</tr></thead><tbody><tr>${body}</tr></tbody></table>`;
// Table components that render the header and the body as two native tables.
const bodyRows = (rows: string[][], cell: (value: string) => string) =>
  rows.map((row) => `<tr>${row.map(cell).join("")}</tr>`).join("");
const elementPlusRows = [
  ["2016-05-03", "Tom", "No. 189, Grove St"],
  ["2016-05-02", "Jerry", "No. 190, Grove St"],
];
// Element Plus el-table markup, without colgroups and scoped-style attributes.
const elementPlusTable = (rows: string[][]) => `<div class="el-table">
  <div class="el-table__inner-wrapper">
    <div class="hidden-columns" style="visibility: hidden; position: absolute"><div></div><div></div><div></div></div>
    <div class="el-table__header-wrapper"><table class="el-table__header" border="0" cellpadding="0" cellspacing="0"><thead><tr>${[
      "Date",
      "Name",
      "Address",
    ]
      .map(
        (name) =>
          `<th class="el-table__cell is-leaf" colspan="1" rowspan="1"><div class="cell">${name}</div></th>`,
      )
      .join("")}</tr></thead></table></div>
    <div class="el-table__body-wrapper"><div class="el-scrollbar"><div class="el-scrollbar__wrap"><div class="el-scrollbar__view" style="display: inline-block"><table class="el-table__body" border="0" cellpadding="0" cellspacing="0" style="table-layout: fixed"><tbody tabindex="-1">${bodyRows(
      rows,
      (value) =>
        `<td class="el-table__cell" rowspan="1" colspan="1"><div class="cell">${value}</div></td>`,
    )}</tbody></table></div></div><div class="el-scrollbar__bar is-horizontal" style="display: none"><div class="el-scrollbar__thumb"></div></div><div class="el-scrollbar__bar is-vertical" style="display: none"><div class="el-scrollbar__thumb"></div></div></div></div>
    <div class="el-table__border-left-patch"></div>
  </div>
  <div class="el-table__column-resize-proxy" style="display: none"></div>
</div>`;
const groupedRows = [
  ["John Brown", "Lake Park", "New York"],
  ["Jim Green", "Hyde Park", "London"],
];
// antd with scroll.y: the header reserves a rowspanning empty cell for the
// body's scrollbar.
const antdTable = `<div class="ant-table-wrapper"><div class="ant-spin-nested-loading"><div class="ant-spin-container"><div class="ant-table ant-table-fixed-header"><div class="ant-table-container">
  <div class="ant-table-header ant-table-hide-scrollbar" style="overflow: hidden"><table style="table-layout: fixed"><thead class="ant-table-thead">
    <tr><th class="ant-table-cell" scope="col" rowspan="2">Name</th><th class="ant-table-cell" scope="colgroup" colspan="2">Address</th><th class="ant-table-cell ant-table-cell-scrollbar" rowspan="2"></th></tr>
    <tr><th class="ant-table-cell" scope="col">Street</th><th class="ant-table-cell" scope="col">City</th></tr>
  </thead></table></div>
  <div class="ant-table-body" style="overflow-y: scroll; max-height: 240px"><table style="table-layout: fixed"><tbody class="ant-table-tbody">${bodyRows(
    groupedRows,
    (value) => `<td class="ant-table-cell">${value}</td>`,
  )}</tbody></table></div>
</div></div></div></div></div>`;
// Element UI 2.x: every header row ends with an empty scrollbar gutter cell.
const elementUiTable = `<div class="el-table el-table--group">
  <div class="hidden-columns"><div></div><div></div><div></div></div>
  <div class="el-table__header-wrapper"><table cellspacing="0" cellpadding="0" border="0" class="el-table__header"><thead class="is-group has-gutter">
    <tr><th colspan="1" rowspan="2" class="is-leaf"><div class="cell">Name</div></th><th colspan="2" rowspan="1"><div class="cell">Address</div></th><th class="el-table__cell gutter"></th></tr>
    <tr><th colspan="1" rowspan="1" class="is-leaf"><div class="cell">Street</div></th><th colspan="1" rowspan="1" class="is-leaf"><div class="cell">City</div></th><th class="el-table__cell gutter"></th></tr>
  </thead></table></div>
  <div class="el-table__body-wrapper is-scrolling-none" style="height: 200px; overflow-y: auto"><table cellspacing="0" cellpadding="0" border="0" class="el-table__body"><tbody>${bodyRows(
    groupedRows,
    (value) => `<td rowspan="1" colspan="1"><div class="cell">${value}</div></td>`,
  )}</tbody></table></div>
  <div class="el-table__column-resize-proxy" style="display: none"></div>
</div>`;
const values = (outcome: Outcome) =>
  outcome.result!.rows.map((row) => outcome.result!.columns.map((column) => row[column.key]));

const slottedLanguageTable = (lightLanguage: string, shadowLanguage: string) =>
  `<table id="t" lang="${lightLanguage}"><tr>
    <td><x-case>iı</x-case></td>
    <td><x-case><span>iı</span></x-case></td>
    <td><x-case><span lang="${lightLanguage}">iı</span></x-case></td>
  </tr></table><script>
    customElements.define("x-case", class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML =
          '<span lang="${shadowLanguage}" style="text-transform:uppercase"><slot></slot></span>';
      }
    });
  </script>`;

const fixtures: Record<string, string> = {
  slottedEnglish: slottedLanguageTable("tr", "en"),
  slottedTurkish: slottedLanguageTable("en", "tr"),
  textTransform: `<style>
      #t { text-transform: uppercase; }
      #t .lower { text-transform: lowercase; }
      #t .literal { text-transform: none; }
    </style><table id="t"><caption>orders</caption>
      <thead><tr><th>status</th><th>lower</th><th>mixed</th><th>lines</th><th>literal</th></tr></thead>
      <tbody><tr><td>paid</td><td class="lower">PAID</td>
        <td>pa<span>id</span><span class="literal">MiXeD</span><span class="lower">DONE</span></td>
        <td>first<br>second</td><td class="literal">PaId</td></tr></tbody></table>
      <ul id="l" style="text-transform:lowercase"><li><a href="/Paid" data-status="PAID">PAID</a></li></ul>`,
  caseLanguages: `<table id="t" lang="tr"><tr>
      <td style="text-transform:uppercase">iı</td><td style="text-transform:lowercase">Iİ</td>
      <td lang="de" style="text-transform:uppercase">straße</td>
      <td lang="invalid_tag" style="text-transform:uppercase">paid</td></tr></table>`,
  transformedSlot: `<table id="t"><tr><td><x-case>paid</x-case></td></tr></table>
    <script>customElements.define("x-case", class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<span style="text-transform:uppercase"><slot></slot></span>'; }
    });</script>`,
  transformedControls: `<style>
      #t { text-transform: uppercase; }
      #t input.upper { text-transform: uppercase; }
      #t input.literal { text-transform: none; }
      #t textarea.lower { text-transform: lowercase; }
    </style><table id="t" lang="tr"><tbody><tr>
      <td><input value="iı"></td>
      <td><input class="upper" value="iı"></td>
      <td><input class="upper literal" value="PaId"></td>
      <td><input class="upper" lang="de" value="straße"></td>
      <td lang="en"><div id="slot-host"><input class="upper" value="iı"></div></td>
      <td><textarea class="lower">Iİ\nSECOND</textarea></td>
    </tr></tbody></table>
    <ul id="l"><li><input style="text-transform:uppercase" value="abc-12"></li></ul>
    <script>
      document.getElementById("slot-host").attachShadow({ mode: "open" }).innerHTML =
        '<span lang="tr"><slot></slot></span>';
    </script>`,
  contentVisibility: `<table id="t"><tr><td>Visible<div style="content-visibility: hidden"><span style="content-visibility: visible; visibility: visible">Hidden text</span></div></td><td><div style="content-visibility: auto; position: absolute; top: 100000px">Offscreen text</div></td></tr></table>
    <div style="content-visibility: hidden"><table id="hiddenTable"><tr><td>Hidden table</td></tr></table><ul id="hiddenList"><li>Hidden item</li></ul></div>
    <ul id="l"><li>Visible item<div style="content-visibility: hidden"><a href="/hidden">Hidden link</a></div></li></ul>`,
  ignoredContentVisibility: `<table id="t" style="content-visibility: hidden"><caption style="content-visibility: hidden">Caption</caption><tbody style="content-visibility: hidden"><tr style="content-visibility: hidden"><td><span style="content-visibility: hidden">Inline text</span><div style="display: contents; content-visibility: hidden">Contents text</div></td><td><span style="display: inline list-item; content-visibility: hidden">Inline item</span></td><td style="content-visibility: hidden">Hidden cell</td></tr></tbody></table>`,
  rows1000: plainTable(1000, 3),
  wide: plainTable(600, 100),
  template: cells(`<td>
        John
        Smith
    </td><td>
        <span class="badge">
          Shipped
        </span>
        on
        <time>2026-10-01</time>
    </td>`),
  blocks: cells(
    "<td><div><h4>Wireless Mouse</h4><small>SKU-1</small></div></td><td><dl><dt>Status</dt><dd>Paid</dd></dl></td>",
  ),
  slot: `${cells("<td><x-cell>Alice</x-cell></td>")}<script>
    customElements.define("x-cell", class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<span><slot></slot></span>'; }
    });</script>`,
  unrendered: cells(
    '<td><svg width="10" height="10"><title>Verified</title><desc>check icon</desc><circle r="4" cx="5" cy="5"/><text x="0" y="9">✓</text></svg>Alice</td><td><details><summary>More</summary>Secret body</details></td>',
  ),
  controls: `${cells(
    '<td><select><option>Pending</option><option selected>Shipped</option></select></td><td><input value="42"></td><td><textarea>old</textarea></td><td><input type="password" value="hunter2">x</td>',
  )}<script>document.querySelector("textarea").value = "edited";</script>`,
  indented: `<table id="t"><tr>${"<th>H</th>".repeat(5)}</tr>${range(500)
    .map(
      (row) =>
        `<tr id="r${row}">${range(5)
          .map(() => `<td>\n${" ".repeat(200)}v${row}\n${" ".repeat(200)}</td>`)
          .join("")}</tr>`,
    )
    .join("")}</table>`,
  theadCells:
    '<table id="t"><thead><tr><td>Order</td><td>Amount</td></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
  lenientSpans:
    '<table id="t"><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="">1</td><td colspan="2 ">2</td></tr><tr><td colspan="0">x</td><td rowspan="2px">y</td><td>z</td></tr></table>',
  ariaOrder:
    '<div id="g" role="treegrid"><div role="row" aria-rowindex="1"><span role="columnheader" aria-colindex="1">A</span></div><div role="row" aria-rowindex="3"><span role="gridcell" aria-colindex="1">r3</span></div><div role="row" aria-rowindex="2"><span role="gridcell" aria-colindex="1">r2</span></div></div>',
  nativeRecycled:
    '<table id="t" aria-rowcount="3"><thead><tr aria-rowindex="1"><th>A</th></tr></thead><tbody><tr aria-rowindex="3"><td>k</td></tr><tr aria-rowindex="2"><td>j</td></tr></tbody></table>',
  listRecycled:
    '<ul id="l"><li aria-posinset="2" aria-setsize="2">second</li><li aria-posinset="1" aria-setsize="2">first</li></ul>',
  plainList: '<ul id="l"><li>Alpha</li><li>Beta</li></ul>',
  slottedList: `<div id="host"><li>Alpha</li><li>Beta</li></div><script>
    document.querySelector('#host').attachShadow({mode: 'open'}).innerHTML = '<ul id="l"><slot></slot></ul>';
  </script>`,
  orderedSlots: `<div id="host"><li slot="second">Second</li><li slot="first">First</li><li slot="unused">Unassigned</li></div><script>
    document.querySelector('#host').attachShadow({mode: 'open'}).innerHTML = '<ul id="l"><slot name="first"></slot><slot name="second"></slot><slot name="fallback"><li>Fallback</li></slot></ul>';
  </script>`,
  nestedSlottedList: `<div id="host"><li><a href="/outer">Outer</a><ul id="inner"><li><a href="/inner">Inner</a></li></ul></li><a slot="second" href="/slotted">Second</a></div><script>
    document.querySelector('#host').attachShadow({mode: 'open'}).innerHTML = '<ul id="l"><slot></slot><li><slot name="second"></slot></li></ul>';
  </script>`,
  hiddenSlottedItem: `<div id="host"><li style="display:none">Hidden</li><li>Visible</li></div><script>
    document.querySelector('#host').attachShadow({mode: 'open'}).innerHTML = '<ul id="l"><slot></slot></ul>';
  </script>`,
  closedDetailsAria:
    '<div id="l" role="list"><details><summary>More</summary><div role="listitem" aria-posinset="1" aria-setsize="2">Hidden</div></details><div role="listitem" aria-posinset="2" aria-setsize="2">Visible</div></div>',
  closedDetailsDomOrder:
    '<div id="l" role="list"><details><summary>More</summary><div role="listitem">Hidden</div></details><div role="listitem">Visible</div></div>',
  invalidAria:
    '<div id="g" role="grid"><div role="row" aria-rowindex=""><span role="columnheader" aria-colindex="first">A</span></div><div role="row" aria-rowindex="2"><span role="gridcell">1</span></div></div><ul id="l"><li aria-setsize="unknown" aria-posinset="x">a</li></ul>',
  pinned: pinnedGrid(
    20,
    (row) => `SYM${row}`,
    (row) => `${100 + row}.00`,
  ),
  pinnedBudget: pinnedGrid(
    300,
    (row) => `S${row}`,
    (row) => `price-${String(row).padStart(5, "0")}`,
  ),
  hiddenRow:
    '<table id="t"><tr><th>A</th></tr><tr><td>1</td></tr><tr style="display:none"><td>detail</td></tr><tr><td>2</td></tr></table>',
  hiddenTarget: '<table id="t" hidden><tr><td>Secret</td></tr></table>',
  hiddenInlineOverride:
    '<table id="t" hidden style="display:table"><tr><td>Visible</td></tr></table>',
  hiddenSheetOverride:
    '<style>#t { display: table; }</style><table id="t" hidden><tr><td>Visible</td></tr></table>',
  hiddenAncestorOverride:
    '<style>#host { display: block; }</style><div id="host" hidden><table id="t"><tr><td>Visible</td></tr></table></div>',
  discovery: `${range(40)
    .map((index) => `<ul><li><a href="/n${index}">nav ${index}</a></li></ul>`)
    .join(
      "",
    )}<table aria-label="Scores"><thead><tr><th>Team</th><th>Pts</th></tr></thead><tbody><tr><th scope="row">Lions</th><td>3</td></tr><tr><th>Tigers</th><td>1</td></tr></tbody></table>`,
  layout:
    '<table role="presentation"><tr><td>layout</td></tr></table><table><tr><th>A</th></tr><tr><td>1</td></tr></table>',
  elementPlusSplit: elementPlusTable(elementPlusRows),
  elementPlusEmpty: elementPlusTable([]),
  antdSplit: antdTable,
  elementUiSplit: elementUiTable,
  // Separate tables that a split pair must not absorb: rendered text between
  // them, a header wider than the body, and a header table that has rows.
  unrelatedTables: `<h3>Pending</h3><table id="pending"><thead><tr><th>Order</th><th>Amount</th></tr></thead></table>
    <h3>Shipped</h3><table id="shipped"><tbody><tr><td>A-1</td><td>9.00</td></tr></tbody></table>
    <div><table id="archive"><thead><tr><th>Order</th><th>Amount</th><th>Note</th></tr></thead></table></div>
    <div><table id="archived"><tbody><tr><td>A-0</td><td>1.00</td></tr></tbody></table></div>
    <table id="orders"><thead><tr><th>Order</th><th>Amount</th></tr></thead><tbody><tr><td>B-1</td><td>2.00</td></tr></tbody></table><table id="totals"><tbody><tr><td>Total</td><td>2.00</td></tr></tbody></table>`,
};

describe.skipIf(!process.env.BSK_TEST_CHROME)("real browser structured extraction", () => {
  let extract: (
    fixture: string,
    params: Omit<ExtractParams, "session_id">,
    anchor?: Anchor,
  ) => Promise<Outcome>;
  let extractByTargetId: (
    fixture: string,
    targetName: string,
    params: Omit<ExtractParams, "session_id" | "target_id">,
  ) => Promise<ExtractResult>;
  let renderedText: (selector: string) => Promise<string>;
  let finish: () => Promise<void>;

  beforeAll(async () => {
    const { withChrome } = await import(
      new URL(
        "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href
    );
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      const name = new URL(request.url ?? "/", "http://fixture").pathname.slice(1);
      response.end(`<!doctype html><title>${name}</title><body>${fixtures[name] ?? ""}</body>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let release!: () => void;
    const closed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const browser = withChrome(
      { executable: process.env.BSK_TEST_CHROME, deviceScale: 1, zoom: 1, startupTimeout: 30_000 },
      async (send: Send) => {
        const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        });
        const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
          targetId,
          flatten: true,
        });
        const local: Send = (method, params) => send(method, params, sessionId);
        await local("Page.enable");
        const manager = new SessionManager({
          agentWindow: {
            create: async () => ({ windowId: 1, initialTabIds: [1] }),
            remove: async () => {},
            ensureActiveTab: async () => 1,
          },
        });
        await manager.start("s");
        const navigate = async (fixture: string) => {
          await local("Page.navigate", { url: `${origin}/${fixture}` });
          await expect
            .poll(async () => {
              const reply = await local<{ result: { value: string } }>("Runtime.evaluate", {
                expression: "document.readyState === 'complete' && document.title",
                returnByValue: true,
              });
              return reply.result.value;
            })
            .toBe(fixture);
          return local<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
        };
        extractByTargetId = async (fixture, targetName, params) => {
          const { frameTree } = await navigate(fixture);
          const tab = {
            id: 1,
            windowId: 1,
            active: true,
            url: `${origin}/${fixture}`,
          } as chrome.tabs.Tab;
          const cdp: CdpRunner = createStubCdpRunner({
            send: (_tab, method, args) => local(method, args),
            getAttachmentId: () => "a1",
            ensureAttachedToUrl: async () => {},
            getFrameDocuments: async () => ({
              rootFrameId: frameTree.frame.id,
              frames: [
                {
                  handle: toFrameDocumentHandle(1, { frameId: frameTree.frame.id, loaderId: "" }),
                  frameId: frameTree.frame.id,
                  loaderId: "",
                  url: tab.url,
                  processKey: "root",
                  isOutOfProcess: false,
                },
              ],
            }),
          });
          const tabsApi = { get: async () => tab, query: async () => [tab] };
          const discovered = await handleExtract(
            manager,
            { session_id: "s", action: "discover" },
            { cdp, tabsApi },
          );
          if ("code" in discovered) throw new Error(JSON.stringify(discovered));
          const targetId = discovered.targets!.find(
            (target) => target.name === targetName,
          )!.target_id;
          const result = await handleExtract(
            manager,
            { session_id: "s", ...params, target_id: targetId },
            { cdp, tabsApi },
          );
          if ("code" in result) throw new Error(JSON.stringify(result));
          return result;
        };
        renderedText = async (selector) => {
          const reply = await local<{ result: { value: string } }>("Runtime.evaluate", {
            expression: `document.querySelector(${JSON.stringify(selector)}).innerText`,
            returnByValue: true,
          });
          return reply.result.value;
        };
        extract = async (fixture, params, anchor) => {
          const { frameTree } = await navigate(fixture);
          const world = await local<{ executionContextId: number }>("Page.createIsolatedWorld", {
            frameId: frameTree.frame.id,
            worldName: "bsk-extract",
          });
          const options = validateExtract({ session_id: "s", ...params });
          const target = anchor
            ? await local<{ result: { objectId: string } }>("Runtime.evaluate", {
                contextId: world.executionContextId,
                expression: `document.querySelector(${JSON.stringify(anchor.host)}).shadowRoot.querySelector(${JSON.stringify(anchor.selector)})`,
              })
            : undefined;
          if (target) expect(target.result.objectId).toBeTruthy();
          const reply = await local<{
            result: { value: RawCapture };
            exceptionDetails?: unknown;
          }>("Runtime.callFunctionOn", {
            ...(target
              ? { objectId: target.result.objectId }
              : { executionContextId: world.executionContextId }),
            functionDeclaration: collectExtractDom.toString(),
            arguments: [{ value: options }],
            returnByValue: true,
          });
          expect(reply.exceptionDetails).toBeUndefined();
          const raw = reply.result.value;
          if (raw.error) return { error: `${raw.error.reason}: ${raw.error.message}` };
          const source = {
            page_url: origin,
            frame_url: raw.frame_url,
            frame_id: frameTree.frame.id,
            title: raw.title,
            captured_at: raw.captured_at,
          };
          try {
            const result = fitExtractBudget(
              normalizeExtract(raw, options, 1, source),
              options.max_bytes,
            );
            if (options.action === "discover")
              result.targets = raw.targets.map((target) => ({
                target_id: "",
                kind: target.kind,
                name: target.name,
                columns: target.columns,
                frame_id: "",
                frame_url: "",
              }));
            return { result };
          } catch (error) {
            if (error instanceof ExtractionFailure)
              return { error: `${error.reason}: ${error.message}` };
            throw error;
          }
        };
        ready();
        await closed;
      },
    );
    finish = async () => {
      release();
      await browser;
      await new Promise((resolve) => server.close(resolve));
    };
    await Promise.race([started, browser]);
  }, 60_000);

  afterAll(async () => {
    await finish?.();
  });

  it.each(["plainList", "slottedList"])("extracts semantic list items from %s", async (fixture) => {
    const shadow = fixture === "slottedList";
    const { result } = await extract(
      fixture,
      { action: "list", ...(shadow ? { ref: "list" } : { selector: "#l" }) },
      shadow ? { host: "#host", selector: "#l" } : undefined,
    );
    expect(result!.rows).toEqual([
      { text: "Alpha", url: null },
      { text: "Beta", url: null },
    ]);
    expect(result!.warnings).toEqual([]);
  });

  it("follows slot order and fallback content without including unassigned items", async () => {
    const result = await extractByTargetId("orderedSlots", "l", { action: "list" });
    expect(result.rows.map((row) => row.text)).toEqual(["First", "Second", "Fallback"]);
    expect(result.row_sources.map((source) => source.source_row)).toEqual([1, 2, 3]);
  });

  it("keeps nested list items out of the slotted outer list", async () => {
    const outer = await extract(
      "nestedSlottedList",
      { action: "list", ref: "list" },
      { host: "#host", selector: "#l" },
    );
    expect(outer.result!.rows).toHaveLength(2);
    expect(outer.result!.rows[0].text).toContain("Outer");
    expect(outer.result!.rows[0].url).toMatch(/\/outer$/);
    expect(outer.result!.rows[1].text).toBe("Second");
    expect(outer.result!.rows[1].url).toMatch(/\/slotted$/);
    expect(outer.result!.warnings).toEqual([]);
    expect(outer.result!.row_sources.map((source) => source.source_row)).toEqual([1, 2]);
    const inner = await extract("nestedSlottedList", { action: "list", selector: "#inner" });
    expect(inner.result!.rows).toEqual([{ text: "Inner", url: expect.stringMatching(/\/inner$/) }]);
  });

  it("omits hidden slotted items while preserving their source positions", async () => {
    const { result } = await extract(
      "hiddenSlottedItem",
      { action: "list", ref: "list" },
      { host: "#host", selector: "#l" },
    );
    expect(result!.rows).toEqual([{ text: "Visible", url: null }]);
    expect(result!.row_sources[0].source_row).toBe(2);
    expect(result!.warnings).toContain("hidden_rows_omitted");
  });

  it("reports truncation when slotted list items exceed the row cap", async () => {
    const { result } = await extract(
      "orderedSlots",
      { action: "list", ref: "list", max_rows: 1 },
      { host: "#host", selector: "#l" },
    );
    expect(result!.rows).toEqual([{ text: "First", url: null }]);
    expect(result!.coverage).toMatchObject({ truncated: true, stop_reason: "row_limit" });
  });

  it.each([
    "closedDetailsAria",
    "closedDetailsDomOrder",
  ])("preserves hidden list positions inside closed details (%s)", async (fixture) => {
    const { result } = await extract(fixture, { action: "list", selector: "#l" });
    expect(result!.rows).toEqual([{ text: "Visible", url: null }]);
    expect(result!.row_sources[0].source_row).toBe(2);
    expect(result!.warnings).toEqual(["hidden_rows_omitted"]);
    expect(result!.coverage).toMatchObject({
      truncated: false,
      dataset_complete: "unknown",
    });
  });

  it("reaches the row cap for long and wide tables without row ids", async () => {
    for (const [fixture, columns] of [
      ["rows1000", 3],
      ["wide", 100],
    ] as const) {
      const { result } = await extract(fixture, { action: "table", selector: "#t" });
      expect(result!.rows).toHaveLength(500);
      expect(result!.columns).toHaveLength(columns);
      expect(result!.coverage.stop_reason).toBe("row_limit");
    }
  });

  it("returns rendered cell text", async () => {
    expect(values(await extract("template", { action: "table", selector: "#t" }))[0]).toEqual([
      "John Smith",
      "Shipped on 2026-10-01",
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(
      values(await extract("blocks", { action: "table", selector: "#t" }))[0].slice(0, 2),
    ).toEqual(["Wireless Mouse\nSKU-1", "Status\nPaid"]);
    expect(values(await extract("slot", { action: "table", selector: "#t" }))[0][0]).toBe("Alice");
    // SVG text still renders (as a block, matching innerText); title/desc and
    // closed details content do not.
    expect(
      values(await extract("unrendered", { action: "table", selector: "#t" }))[0].slice(0, 2),
    ).toEqual(["✓\nAlice", "More"]);
    expect(
      values(await extract("controls", { action: "table", selector: "#t" }))[0].slice(0, 4),
    ).toEqual(["Shipped", "42", "edited", "x"]);
  });

  it("applies CSS case transforms to rendered cell text and discovery previews", async () => {
    const table = await extract("textTransform", { action: "table", selector: "#t" });
    expect(table.result!.columns.map((column) => column.name)).toEqual([
      "STATUS",
      "LOWER",
      "MIXED",
      "LINES",
      "LITERAL",
    ]);
    expect(values(table)).toEqual([["PAID", "paid", "PAIDMiXeDdone", "FIRST\nSECOND", "PaId"]]);
    const discovery = await extract("textTransform", { action: "discover" });
    expect(discovery.result!.targets![0]).toMatchObject({
      name: "ORDERS",
      columns: ["STATUS", "LOWER", "MIXED", "LINES", "LITERAL"],
    });
  });

  it("applies CSS case transforms to list text while retaining URLs and attributes", async () => {
    const list = await extract("textTransform", { action: "list", selector: "#l" });
    expect(list.result!.rows[0].text).toBe("paid");
    expect(list.result!.rows[0].url).toMatch(/\/Paid$/);
    const fields = await extract("textTransform", {
      action: "list",
      selector: "#l",
      fields: [
        { key: "text", selector: "a", read: "text" },
        { key: "raw", selector: "a", read: "attribute", attribute: "data-status" },
      ],
    });
    expect(fields.result!.rows).toEqual([{ text: "paid", raw: "PAID" }]);
  });

  it("applies CSS case transforms with inherited and overridden languages", async () => {
    expect(values(await extract("caseLanguages", { action: "table", selector: "#t" }))).toEqual([
      ["İI", "ıi", "STRASSE", "PAID"],
    ]);
  });

  it("applies CSS case transforms to slotted text in open shadow roots", async () => {
    expect(values(await extract("transformedSlot", { action: "table", selector: "#t" }))).toEqual([
      ["PAID"],
    ]);
  });

  it("applies explicit CSS case transforms to input and textarea values while keeping UA none defaults", async () => {
    expect(
      values(await extract("transformedControls", { action: "table", selector: "#t" })),
    ).toEqual([["iı", "İI", "PaId", "STRASSE", "İI", "ıi\nsecond"]]);
    const list = await extract("transformedControls", { action: "list", selector: "#l" });
    expect(list.result!.rows[0].text).toBe("ABC-12");
  });

  it.each([
    { fixture: "slottedEnglish", expected: ["II", "II", "İI"] },
    { fixture: "slottedTurkish", expected: ["İI", "İI", "II"] },
  ])("uses the rendered slot language for $fixture", async ({ fixture, expected }) => {
    const table = await extract(fixture, { action: "table", selector: "#t" });
    const rendered = (await renderedText("#t")).split("\t");
    expect(rendered).toEqual(expected);
    expect(values(table)).toEqual([rendered]);
  });

  it("omits content-visibility hidden text without dropping auto offscreen content", async () => {
    expect(values(await extract("contentVisibility", { action: "table", selector: "#t" }))).toEqual(
      [["Visible", "Offscreen text"]],
    );
    const list = await extract("contentVisibility", { action: "list", selector: "#l" });
    expect(list.result!.rows).toEqual([{ text: "Visible item", url: null }]);
  });

  it("does not discover or extract containers inside content-visibility hidden subtrees", async () => {
    const discovery = await extract("contentVisibility", { action: "discover" });
    expect(discovery.result!.targets!.map((target) => target.name)).toEqual(["t", "l"]);
    for (const [action, selector] of [
      ["table", "#hiddenTable"],
      ["list", "#hiddenList"],
    ] as const) {
      expect((await extract("contentVisibility", { action, selector })).error).toMatch(
        /^extract_target_hidden:/,
      );
    }
  });

  it("treats computed rendering as authoritative for the hidden attribute", async () => {
    expect((await extract("hiddenTarget", { action: "table", selector: "#t" })).error).toMatch(
      /^extract_target_hidden:/,
    );
    expect(
      values(await extract("hiddenInlineOverride", { action: "table", selector: "#t" })),
    ).toEqual([["Visible"]]);
    expect(
      values(await extract("hiddenSheetOverride", { action: "table", selector: "#t" })),
    ).toEqual([["Visible"]]);
  });

  it("extracts a target under a hidden ancestor that author CSS restored", async () => {
    expect(
      values(await extract("hiddenAncestorOverride", { action: "table", selector: "#t" })),
    ).toEqual([["Visible"]]);
  });

  it("keeps text where content-visibility does not apply to the display type", async () => {
    expect(
      values(await extract("ignoredContentVisibility", { action: "table", selector: "#t" })),
    ).toEqual([["Inline textContents text", "Inline item", null]]);
    const discovery = await extract("ignoredContentVisibility", { action: "discover" });
    expect(discovery.result!.targets!.map((target) => target.name)).toEqual(["Caption"]);
  });

  it("charges the byte budget for emitted text, not template indentation", async () => {
    const { result } = await extract("indented", {
      action: "table",
      selector: "#t",
      max_bytes: 102_400,
    });
    expect(result!.rows).toHaveLength(500);
    expect(result!.coverage.truncated).toBe(false);
  });

  it("names columns from td headers and parses spans like the browser", async () => {
    const thead = await extract("theadCells", { action: "table", selector: "#t" });
    expect(thead.result!.columns.map((column) => column.name)).toEqual(["Order", "Amount"]);
    expect(values(await extract("lenientSpans", { action: "table", selector: "#t" }))).toEqual([
      ["1", "2", null],
      ["x", "y", "z"],
    ]);
  });

  it("sorts recycled rows and tolerates invalid ARIA positions", async () => {
    const grid = await extract("ariaOrder", { action: "table", selector: "#g" });
    expect(values(grid)).toEqual([["r2"], ["r3"]]);
    expect(grid.result!.warnings).toContain("aria_rows_reordered");
    expect(values(await extract("nativeRecycled", { action: "table", selector: "#t" }))).toEqual([
      ["j"],
      ["k"],
    ]);
    const list = await extract("listRecycled", { action: "list", selector: "#l" });
    expect(list.result!.rows.map((row) => row.text)).toEqual(["first", "second"]);
    expect(list.result!.row_sources.map((source) => source.source_row)).toEqual([1, 2]);
    const invalidGrid = await extract("invalidAria", { action: "table", selector: "#g" });
    expect(values(invalidGrid)).toEqual([["1"]]);
    expect(invalidGrid.result!.warnings).toEqual(
      expect.arrayContaining(["invalid_aria-rowindex", "invalid_aria-colindex"]),
    );
    const invalidList = await extract("invalidAria", { action: "list", selector: "#l" });
    expect(invalidList.result!.rows.map((row) => row.text)).toEqual(["a"]);
    expect(invalidList.result!.warnings).toEqual(
      expect.arrayContaining(["invalid_aria-setsize", "invalid_aria-posinset"]),
    );
  });

  it("keeps pinned-column rows whole under row and byte limits", async () => {
    const capped = await extract("pinned", { action: "table", selector: "#g", max_rows: 5 });
    expect(values(capped)).toEqual(
      range(5).map((row) => [`SYM${row}`, `${100 + row}.00`, `+${row}%`]),
    );
    expect(capped.result!.coverage.stop_reason).toBe("row_limit");
    const budget = await extract("pinnedBudget", {
      action: "table",
      selector: "#g",
      max_bytes: 4096,
    });
    expect(budget.result!.rows.length).toBeGreaterThan(0);
    expect(values(budget).flat()).not.toContain(null);
    expect(budget.result!.warnings).toContain("split_aria_rows_incomplete");
  });

  it("separates hidden rows from missing virtual rows", async () => {
    const { result } = await extract("hiddenRow", { action: "table", selector: "#t" });
    expect(values({ result })).toEqual([["1"], ["2"]]);
    expect(result!.warnings).toEqual(["hidden_rows_omitted"]);
    expect(result!.coverage.dataset_complete).toBe("unknown");
  });

  it("ranks tables first, previews column headers and skips layout tables", async () => {
    const { result } = await extract("discovery", { action: "discover" });
    expect(result!.targets![0]).toMatchObject({
      kind: "table",
      name: "Scores",
      columns: ["Team", "Pts"],
    });
    expect(result!.coverage.stop_reason).toBe("target_limit");
    expect(values(await extract("layout", { action: "table" }))).toEqual([["1"]]);
  });

  it("reads an Element Plus table whose header and body are separate tables", async () => {
    const discovery = await extract("elementPlusSplit", { action: "discover" });
    expect(
      discovery.result!.targets!.map(({ kind, name, columns }) => [kind, name, columns]),
    ).toEqual([["table", "table", ["Date", "Name", "Address"]]]);
    const outcomes: Outcome[] = [
      { result: await extractByTargetId("elementPlusSplit", "table", { action: "table" }) },
    ];
    for (const selector of [undefined, ".el-table", ".el-table__body"])
      outcomes.push(
        await extract("elementPlusSplit", { action: "table", ...(selector ? { selector } : {}) }),
      );
    for (const outcome of outcomes) {
      expect(outcome.error).toBeUndefined();
      expect(outcome.result!.columns.map((column) => column.name)).toEqual([
        "Date",
        "Name",
        "Address",
      ]);
      expect(values(outcome)).toEqual(elementPlusRows);
      expect(outcome.result!.row_sources.map((source) => source.source_row)).toEqual([2, 3]);
      expect(outcome.result!.warnings).toEqual([]);
    }
    expect(
      (
        await extract("elementPlusSplit", {
          action: "table",
          selector: ".el-table__border-left-patch",
        })
      ).error,
    ).toMatch(/^extract_structure_invalid:/);
  });

  it.each([
    { fixture: "antdSplit", container: ".ant-table" },
    { fixture: "elementUiSplit", container: ".el-table" },
  ])("reads a split table with grouped headers and a scrollbar gutter ($fixture)", async ({
    fixture,
    container,
  }) => {
    const discovery = await extract(fixture, { action: "discover" });
    expect(discovery.result!.targets!.map(({ kind, columns }) => [kind, columns])).toEqual([
      ["table", ["Name", "Address", "Street", "City"]],
    ]);
    for (const selector of [undefined, container]) {
      const outcome = await extract(fixture, {
        action: "table",
        ...(selector ? { selector } : {}),
      });
      expect(outcome.error).toBeUndefined();
      expect(outcome.result!.columns.map((column) => column.name)).toEqual([
        "Name",
        "Address / Street",
        "Address / City",
      ]);
      expect(values(outcome)).toEqual(groupedRows);
      expect(outcome.result!.warnings).toEqual([]);
    }
  });

  it("keeps unrelated tables apart and a lone header table a valid empty table", async () => {
    const discovery = await extract("unrelatedTables", { action: "discover" });
    expect(discovery.result!.targets!.map(({ name, columns }) => [name, columns])).toEqual([
      ["pending", ["Order", "Amount"]],
      ["shipped", []],
      ["archive", ["Order", "Amount", "Note"]],
      ["archived", []],
      ["orders", ["Order", "Amount"]],
      ["totals", []],
    ]);
    for (const selector of [undefined, "body"])
      expect(
        (await extract("unrelatedTables", { action: "table", ...(selector ? { selector } : {}) }))
          .error,
      ).toMatch(/^extract_target_ambiguous:/);
    for (const { fixture, selector, names } of [
      { fixture: "unrelatedTables", selector: "#pending", names: ["Order", "Amount"] },
      {
        fixture: "elementPlusEmpty",
        selector: ".el-table__header",
        names: ["Date", "Name", "Address"],
      },
    ]) {
      const empty = await extract(fixture, { action: "table", selector });
      expect(empty.error).toBeUndefined();
      expect(empty.result!.columns.map((column) => column.name)).toEqual(names);
      expect(empty.result!.rows).toEqual([]);
    }
    for (const [selector, row] of [
      ["#shipped", ["A-1", "9.00"]],
      ["#archived", ["A-0", "1.00"]],
      ["#totals", ["Total", "2.00"]],
    ] as const) {
      const outcome = await extract("unrelatedTables", { action: "table", selector });
      expect(values(outcome)).toEqual([row]);
      expect(outcome.result!.warnings).toContain("generated_column_names");
    }
  });
});

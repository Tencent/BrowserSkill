import { describe, expect, it } from "vitest";
import { applyVomInteractionRecovery, prepareObservationRender, renderVom } from "../render";
import type { VomNode, VomScene } from "../types";

function node(p: Partial<VomNode> & { id: number }): VomNode {
  const { id, parentId, tag, rect, paintOrder, position, pointerEvents, ...rest } = p;

  return {
    id,
    parentId: parentId ?? null,
    tag: tag ?? "div",
    rect: rect ?? null,
    paintOrder: paintOrder ?? 0,
    position: position ?? "static",
    pointerEvents: pointerEvents ?? "auto",
    ...rest,
  };
}

function scene(nodes: VomNode[]): VomScene {
  return {
    viewport: { width: 1280, height: 720 },
    nodes,
  };
}

function coreRefs(refs: ReturnType<typeof renderVom>["refs"]) {
  return refs.map(({ ref, backendNodeId }) => ({ ref, backendNodeId }));
}

it("allocates displayed references before rendering without rewriting literal page text", () => {
  const input = scene([
    node({
      id: 1,
      backendNodeId: 19,
      tag: "button",
      role: "button",
      name: "Keep @e1 in this label",
    }),
    node({ id: 2, backendNodeId: 20, tag: "button", role: "button", name: "Save" }),
  ]);
  const options = { allocateRef: (n: VomNode) => `e${100 + n.backendNodeId!}` };
  const full = renderVom(input, options);
  expect(full.text).toContain('@e119 button "Keep @e1 in this label"');
  expect(full.refs.map((ref) => ref.ref)).toEqual(["e119", "e120"]);
  const prepared = prepareObservationRender(input, options);
  const rows = Array.from({ [Symbol.iterator]: () => prepared.rows });
  expect(rows.filter((row) => row.ref).map((row) => row.ref!.ref)).toEqual(["e119", "e120"]);
  expect(rows.map((row) => row.text).join("\n")).toContain('"Keep @e1 in this label"');
});

it("measures allocated reference names within the token budget", () => {
  const input = scene(
    Array.from({ length: 12 }, (_, i) =>
      node({ id: i + 1, tag: "button", role: "button", name: `Save ${i}` }),
    ),
  );
  const full = renderVom(input, { allocateRef: (n) => `e${100000000 + n.id}` });
  const bounded = renderVom(input, {
    allocateRef: (n) => `e${100000000 + n.id}`,
    maxTokens: 65,
  });
  expect(bounded.truncated).toBe(true);
  expect(bounded.refs.length).toBeGreaterThan(0);
  expect(bounded.refs.length).toBeLessThan(full.refs.length);
  expect(full.text.startsWith(bounded.text)).toBe(true);
});

describe("renderVom single-layer page", () => {
  it.each([
    ["date", "Date"],
    ["DATE", "Date"],
    ["time", "InputTime"],
    ["datetime-local", "DateTime"],
    ["month", "DateTime"],
    ["week", "DateTime"],
  ] as const)("exposes an unnamed %s input as a reference", (type, role) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 42,
          tag: "input",
          role,
          attrs: { type },
          rect: { x: 0, y: 0, w: 200, h: 40 },
        }),
      ]),
    );
    expect(out.text).toContain(`@e1 ${role}`);
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 42 }]);
  });

  it("does not promote passive or unaddressable date-like nodes to references", () => {
    const out = renderVom(
      scene([
        node({ id: 1, tag: "div", role: "Date", name: "Today", attrs: { type: "date" } }),
        node({ id: 2, tag: "input", role: "presentation", attrs: { type: "date" } }),
        node({ id: 3, tag: "input", role: "Date", attrs: { type: "date" }, referenceable: false }),
      ]),
    );
    expect(out.refs).toEqual([]);
  });

  it.each([
    "",
    "true",
    "plaintext-only",
  ])("exposes a contenteditable=%s root as a textbox ref", (contenteditable) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 42,
          tag: "div",
          name: "Message editor",
          attrs: { contenteditable },
          rect: { x: 0, y: 0, w: 200, h: 80 },
        }),
      ]),
    );
    expect(out.text).toContain('@e1 textbox "Message editor"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 42 }]);
  });

  it("keeps a rich-text editor as one textbox when its paragraphs hold formatted words", () => {
    // Blink reports every node inside an editing host as clickable.
    const editor = [
      node({
        id: 1,
        backendNodeId: 40,
        name: "Comment",
        attrs: { contenteditable: "true" },
        rect: { x: 0, y: 0, w: 400, h: 120 },
      }),
      node({
        id: 2,
        parentId: 1,
        backendNodeId: 41,
        tag: "p",
        text: "Thanks for the review.",
        clickable: true,
        rect: { x: 0, y: 0, w: 400, h: 20 },
      }),
      node({
        id: 3,
        parentId: 1,
        backendNodeId: 42,
        tag: "p",
        text: "I'll ",
        clickable: true,
        rect: { x: 0, y: 24, w: 400, h: 20 },
      }),
      node({
        id: 5,
        parentId: 3,
        backendNodeId: 43,
        tag: "strong",
        text: "update",
        clickable: true,
        rect: { x: 30, y: 24, w: 50, h: 20 },
      }),
      node({
        id: 6,
        parentId: 1,
        backendNodeId: 44,
        tag: "span",
        name: "Remove attachment",
        attrs: { contenteditable: "false" },
        clickable: true,
        rect: { x: 0, y: 60, w: 120, h: 20 },
      }),
    ];
    // Recovery runs once while the graph is built and again at render time.
    const out = renderVom(scene(applyVomInteractionRecovery(editor)));
    expect(out.text).toContain('@e1 textbox "Comment"');
    expect(out.text).not.toContain('button "Thanks for the review."');
    expect(out.text).not.toContain('button "update"');
    expect(out.text).toContain('button "Remove attachment"');
    expect(coreRefs(out.refs)).toEqual([
      { ref: "e1", backendNodeId: 40 },
      { ref: "e2", backendNodeId: 44 },
    ]);
  });
  it.each([
    { checked: true, marker: " [checked]" },
    { checked: false, marker: " [unchecked]" },
    { checked: "mixed" as const, marker: " [mixed]" },
    { checked: undefined, marker: "" },
  ])("renders checkbox state separately from explicit values: %j", ({ checked, marker }) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          tag: "input",
          role: "checkbox",
          name: "Subscribe",
          checked,
          value: "weekly",
          attrs: { value: "weekly" },
          rect: { x: 0, y: 0, w: 20, h: 20 },
        }),
      ]),
    );
    expect(out.text).toContain('@e1 checkbox "Subscribe"' + marker + ' ="weekly"');
    expect(out.refs).toHaveLength(1);
  });

  it("omits synthetic default ='on' on checkboxes without an explicit value attribute (including when redacted)", () => {
    const unchecked = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          tag: "input",
          role: "checkbox",
          name: "Accept terms",
          checked: false,
          value: "on",
          inputState: "empty",
          rect: { x: 0, y: 0, w: 20, h: 20 },
        }),
      ]),
    );
    expect(unchecked.text).toContain('@e1 checkbox "Accept terms" [unchecked]');
    expect(unchecked.text).not.toContain('="on"');

    const redacted = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          tag: "input",
          role: "checkbox",
          name: "Accept terms",
          checked: true,
          value: "on",
          inputState: "filled",
          rect: { x: 0, y: 0, w: 20, h: 20 },
        }),
      ]),
      { redactValues: true },
    );
    expect(redacted.text).toContain('@e1 checkbox "Accept terms" [checked]');
    expect(redacted.text).not.toContain('="•••"');
  });
  it.each([100, 600, 2000])("bounds sibling-context reads for %i repeated actions", (count) => {
    let nameReads = 0;
    const nodes = [node({ id: 1, role: "RootWebArea" })];
    for (let i = 0; i < count; i++) {
      const label = node({ id: 2 + i * 2, parentId: 1, role: "StaticText" });
      Object.defineProperty(label, "name", {
        enumerable: true,
        get() {
          nameReads++;
          return `Record ${i}`;
        },
      });
      nodes.push(
        label,
        node({ id: 3 + i * 2, parentId: 1, tag: "button", role: "button", name: "Open" }),
      );
    }
    const out = renderVom(scene(nodes));
    expect(out.refs).toHaveLength(count);
    expect(out.refs.map((ref) => ref.ctx)).toEqual(
      Array.from({ length: count }, (_, index) => `Record ${Math.max(0, index - 2)}`),
    );
    // Count semantic reads rather than asserting a machine-dependent duration.
    expect(nameReads).toBeLessThan(count * 10);
  });

  it("does not derive handle context across frame scopes", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          role: "RootWebArea",
          frameId: "main",
          contextScopeId: "main",
        }),
        node({
          id: 2,
          parentId: 1,
          role: "StaticText",
          name: "创建于",
          frameId: "main",
          contextScopeId: "main",
        }),
        node({
          id: 3,
          parentId: 1,
          role: "Iframe",
          frameId: "main",
          contextScopeId: "main",
        }),
        node({
          id: 4,
          parentId: 3,
          role: "button",
          name: "表格视图",
          frameId: "child",
          contextScopeId: "child",
        }),
        node({
          id: 5,
          parentId: 1,
          role: "button",
          name: "表格视图",
          frameId: "main",
          contextScopeId: "main",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "表格视图"');
    expect(out.text).not.toContain('@e1 button "表格视图" [ctx: 创建于]');
  });

  it("preserves handle context within a frame scope", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", contextScopeId: "main" }),
        node({ id: 2, parentId: 1, role: "Iframe", contextScopeId: "main" }),
        node({
          id: 3,
          parentId: 2,
          role: "StaticText",
          name: "工具栏",
          contextScopeId: "child",
        }),
        node({
          id: 4,
          parentId: 2,
          role: "button",
          name: "更多",
          contextScopeId: "child",
        }),
        node({
          id: 5,
          parentId: 1,
          role: "button",
          name: "更多",
          contextScopeId: "main",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "更多" [ctx: 工具栏]');
  });

  it("always emits a complete @vom single-layer document when there is no blocker", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Shop" }),
        node({ id: 2, parentId: 1, role: "navigation", name: "主菜单" }),
        node({ id: 3, parentId: 2, role: "link", name: "首页", tag: "a" }),
        node({ id: 4, parentId: 1, role: "main" }),
        node({ id: 5, parentId: 4, role: "heading", name: "今日推荐" }),
        node({ id: 6, parentId: 4, role: "button", name: "加入购物车", tag: "button" }),
      ]),
    );

    expect(out.text).toBe(
      [
        "@vom 1",
        "@view 1280x720",
        "@layers 1 focus=L1",
        "L1 page",
        '  RootWebArea "Shop"',
        '    navigation "主菜单"',
        '      @e1 link "首页"',
        "    main",
        '      heading "今日推荐"',
        '      @e2 button "加入购物车"',
      ].join("\n"),
    );
    expect(coreRefs(out.refs)).toEqual([
      { ref: "e1", backendNodeId: 3 },
      { ref: "e2", backendNodeId: 6 },
    ]);
    expect(out.truncated).toBe(false);
  });

  it("does not assign refs to structural or display-only nodes", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "heading", name: "Title" }),
        node({ id: 3, parentId: 1, role: "img", name: "Logo" }),
        node({ id: 4, parentId: 1, role: "button", name: "Continue", tag: "button" }),
      ]),
    );

    expect(out.text).toContain('  RootWebArea "Doc"');
    expect(out.text).toContain('    heading "Title"');
    expect(out.text).toContain('    img "Logo"');
    expect(out.text).toContain('    @e1 button "Continue"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 4 }]);
  });

  it("assigns refs to listbox controls", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "listbox", name: "Choices" }),
      ]),
    );

    expect(out.text).toContain('    @e1 listbox "Choices"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("annotates external links regardless of role casing", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "Link",
          name: "Docs",
          href: "docs.example.org",
          tag: "a",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 Link "Docs" [→ docs.example.org]');
  });

  it("renders additional structural roles without assigning refs", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "WebArea" }),
        node({ id: 2, parentId: 1, role: "Iframe" }),
        node({ id: 3, parentId: 1, role: "alertdialog" }),
        node({ id: 4, parentId: 3, role: "section" }),
        node({ id: 5, parentId: 4, role: "button", name: "Close", tag: "button" }),
      ]),
    );

    expect(out.text).toContain("  WebArea");
    expect(out.text).toContain("    Iframe");
    expect(out.text).toContain("    alertdialog");
    expect(out.text).toContain("      section");
    expect(out.text).toContain('        @e1 button "Close"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 5 }]);
  });

  it("skips generic nodes without adding an extra indentation level", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "generic" }),
        node({ id: 3, parentId: 2, role: "button", name: "OK", tag: "button" }),
      ]),
    );

    expect(out.text).not.toContain("generic");
    expect(out.text).toContain('    @e1 button "OK"');
  });

  it("masks sensitive values and never emits the clear text value", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Login" }),
        node({
          id: 2,
          parentId: 1,
          role: "textbox",
          name: "密码",
          value: "hunter2",
          tag: "input",
          sensitive: true,
        }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox "密码" [filled] ="•••"');
    expect(out.text).not.toContain("hunter2");
  });

  it("renders a sensitive filled state without retaining its clear text value", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Login" }),
        node({
          id: 2,
          parentId: 1,
          role: "textbox",
          name: "密码",
          tag: "input",
          sensitive: true,
          inputState: "filled",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox "密码" [filled] ="•••"');
  });

  it("does not imply an empty sensitive textbox has a value", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Login" }),
        node({
          id: 2,
          parentId: 1,
          role: "textbox",
          name: "密码",
          tag: "input",
          sensitive: true,
          inputState: "empty",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox "密码" [empty]');
    expect(out.text).not.toContain('="•••"');
  });

  it("continues rendering later siblings after a branch exceeds maxDepth", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "section" }),
        node({ id: 3, parentId: 2, role: "heading", name: "Too deep" }),
        node({ id: 4, parentId: 1, role: "button", name: "Later", tag: "button" }),
      ]),
      { maxDepth: 2 },
    );

    expect(out.truncated).toBe(true);
    expect(out.text).toContain('  RootWebArea "Doc"');
    expect(out.text).toContain("    section");
    expect(out.text).not.toContain("Too deep");
    expect(out.text).toContain('    @e1 button "Later"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 4 }]);
  });

  it("renders through deeply nested transparent wrappers without exhausting the call stack", () => {
    const wrapperCount = 10_000;
    const nodes = [node({ id: 1, role: "RootWebArea", name: "Doc" })];
    for (let index = 0; index < wrapperCount; index += 1) {
      nodes.push(
        node({
          id: index + 2,
          parentId: index + 1,
          role: "generic",
        }),
      );
    }
    nodes.push(
      node({
        id: wrapperCount + 2,
        parentId: wrapperCount + 1,
        role: "button",
        name: "Deep action",
        tag: "button",
      }),
    );

    const out = renderVom(scene(nodes));

    expect(out.text).toContain('@e1 button "Deep action"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: wrapperCount + 2 }]);
  });

  it("truncates when maxTokens is exceeded while keeping refs in sync with rendered text", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "button", name: "First", tag: "button" }),
        node({ id: 3, parentId: 1, role: "button", name: "Second", tag: "button" }),
      ]),
      { maxTokens: 22 },
    );

    expect(out.truncated).toBe(true);
    const renderedRefs = new Set(Array.from(out.text.matchAll(/@(e\d+)/g), (m) => m[1]));
    expect(out.refs.every((r) => renderedRefs.has(r.ref))).toBe(true);
  });

  it("recovers custom clickable controls from DOM-only signals", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          text: "Open settings",
          cursor: "pointer",
          attrs: { onclick: "handleOpen()" },
          rect: { x: 20, y: 20, w: 160, h: 40 },
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "Open settings"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it.each([
    { tag: "div", role: "generic" },
    { tag: "span", role: "generic" },
    { tag: "li", role: "listitem" },
  ])("recovers browser-reported clickable $tag nodes without HTML handlers", ({ tag, role }) => {
    const out = renderVom(
      scene([node({ id: 1, tag, role, text: "Open settings", clickable: true })]),
    );
    expect(out.text).toContain('@e1 button "Open settings"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 1 }]);
  });

  it.each<Partial<VomNode>>([
    { disabled: true },
    { inert: true },
    { pointerEvents: "none" },
    { insideNative: true },
    { hasNativeDescendant: true },
    { rect: { x: 0, y: 0, w: 1000, h: 800 } },
    { tag: "svg" },
    { text: undefined },
  ])("keeps recovery guards for browser-reported clickability: %j", (guard) => {
    const out = renderVom(
      scene([node({ id: 1, role: "generic", text: "Open settings", clickable: true, ...guard })]),
    );
    expect(out.refs).toEqual([]);
  });

  it("does not infer clickable list items from a pointer cursor alone", () => {
    const out = renderVom(
      scene([
        node({ id: 1, tag: "li", role: "listitem", text: "Section label", cursor: "pointer" }),
      ]),
    );
    expect(out.refs).toEqual([]);
  });

  it("does not treat implementation CSS classes as control names", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          cursor: "pointer",
          attrs: { onclick: "handleClick()" },
          rect: { x: 20, y: 20, w: 40, h: 40 },
        }),
        node({
          id: 3,
          parentId: 2,
          role: "img",
          tag: "svg",
          attrs: { class: "kocomz" },
        }),
      ]),
    );

    expect(out.text).not.toContain("kocomz");
    expect(out.refs).toEqual([]);
  });

  it("recovers icon controls only from explicit semantic icon evidence", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          cursor: "pointer",
          attrs: { onclick: "handleFilter()" },
          rect: { x: 20, y: 20, w: 40, h: 40 },
        }),
        node({
          id: 3,
          parentId: 2,
          role: "img",
          tag: "svg",
          attrs: { "aria-label": "Filter rows", class: "kocomz" },
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "Filter rows"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("keeps a semantic image as evidence for its clickable wrapper", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          cursor: "pointer",
          rect: { x: 20, y: 20, w: 40, h: 40 },
        }),
        node({
          id: 3,
          parentId: 2,
          role: "img",
          name: "Account",
          cursor: "pointer",
          tag: "div",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "Account"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("keeps the deepest custom control when wrapper and child both look clickable", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          text: "Card",
          cursor: "pointer",
          attrs: { onclick: "handleCard()" },
          rect: { x: 20, y: 20, w: 280, h: 120 },
        }),
        node({
          id: 3,
          parentId: 2,
          role: "generic",
          text: "Details",
          cursor: "pointer",
          attrs: { onclick: "handleDetails()" },
          rect: { x: 40, y: 70, w: 90, h: 32 },
        }),
      ]),
    );

    expect(out.text).not.toContain('@e1 button "Card"');
    expect(out.text).toContain('@e1 button "Details"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 3 }]);
  });

  it("does not recover clickable wrappers around native controls", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          text: "Checkout",
          cursor: "pointer",
          attrs: { onclick: "handleCheckout()" },
          hasNativeDescendant: true,
          rect: { x: 20, y: 20, w: 280, h: 120 },
        }),
        node({ id: 3, parentId: 2, role: "button", name: "Pay", tag: "button" }),
      ]),
    );

    expect(out.text).not.toContain('@e1 button "Checkout"');
    expect(out.text).toContain('@e1 button "Pay"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 3 }]);
  });

  it("adds context to duplicate weak action labels", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Admin" }),
        node({ id: 2, parentId: 1, role: "section", name: "Project Alpha" }),
        node({ id: 3, parentId: 2, role: "button", name: "View", tag: "button" }),
        node({ id: 4, parentId: 1, role: "section", name: "Project Beta" }),
        node({ id: 5, parentId: 4, role: "button", name: "View", tag: "button" }),
      ]),
    );

    expect(out.text).toContain('@e1 button "View" [ctx: Project Alpha]');
    expect(out.text).toContain('@e2 button "View" [ctx: Project Beta]');
  });

  it("filters noisy template/layout text from weak label context", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "section",
          name: "top 开始 top 结束 bigpic、登录 开始 <![endif]",
        }),
        node({ id: 3, parentId: 2, role: "button", name: "更多", tag: "button" }),
      ]),
    );

    expect(out.text).toContain('@e1 button "更多"');
    expect(out.text).not.toContain("[ctx:");
  });

  it("preserves ordinary Chinese/English form labels and URL contexts", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Filter" }),
        node({ id: 2, parentId: 1, role: "group", tag: "div" }),
        node({ id: 3, parentId: 2, role: "StaticText", tag: "span", name: "开始" }),
        node({ id: 4, parentId: 2, role: "textbox", tag: "input", inputState: "empty" }),
        node({ id: 5, parentId: 1, role: "group", tag: "div" }),
        node({ id: 6, parentId: 5, role: "StaticText", tag: "span", name: "结束" }),
        node({ id: 7, parentId: 5, role: "textbox", tag: "input", inputState: "empty" }),
        node({ id: 8, parentId: 1, role: "group", tag: "div" }),
        node({ id: 9, parentId: 8, role: "StaticText", tag: "span", name: "登录" }),
        node({ id: 10, parentId: 8, role: "textbox", tag: "input", inputState: "empty" }),
        node({ id: 11, parentId: 1, role: "row", tag: "tr", name: "https://hooks.example.com/a" }),
        node({ id: 12, parentId: 11, role: "button", tag: "button", name: "Delete" }),
        node({ id: 13, parentId: 1, role: "row", tag: "tr", name: "https://hooks.example.com/b" }),
        node({ id: 14, parentId: 13, role: "button", tag: "button", name: "Delete" }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox [field: "开始"] [empty]');
    expect(out.text).toContain('@e2 textbox [field: "结束"] [empty]');
    expect(out.text).toContain('@e3 textbox [field: "登录"] [empty]');
    expect(out.text).toContain('button "Delete" [ctx: https://hooks.example.com/a]');
    expect(out.text).toContain('button "Delete" [ctx: https://hooks.example.com/b]');
  });

  const rowsWithEditButtons = (first: string) =>
    renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Files" }),
        node({ id: 2, parentId: 1, role: "row", tag: "tr", name: first }),
        node({ id: 3, parentId: 2, role: "button", tag: "button", name: "Edit" }),
        node({ id: 4, parentId: 1, role: "row", tag: "tr", name: "Billing address" }),
        node({ id: 5, parentId: 4, role: "button", tag: "button", name: "Edit" }),
      ]),
    ).text;

  it.each([
    "scan-document.pdf",
    "scan-document.pdf(2MB)",
    "Final document.docx (2 MB)",
    "Upload your document.",
    "Delivery window. Mon–Fri",
    "Business function (e.g. Sales)",
  ])("keeps the ordinary row context %s", (label) => {
    expect(rowsWithEditButtons(label)).toContain(`@e1 button "Edit" [ctx: ${label}]`);
  });

  it.each([
    "document.write('x')",
    "window.location.href = '/'",
    "document.title += ' - 首页'",
    "window['dataLayer'] = []",
    "if (window.top != window.self) top.location = self.location",
    "function (e) { return e }",
    "function setTab(n) { show(n) }",
  ])("still drops leaked script %s from row context", (script) => {
    const text = rowsWithEditButtons(script);
    expect(text).toContain('@e1 button "Edit"\n');
    expect(text).toContain('@e2 button "Edit" [ctx: Billing address]');
  });

  it("keeps a caption that mentions function as the field label", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Apply" }),
        node({ id: 2, parentId: 1, role: "group", tag: "div" }),
        node({
          id: 3,
          parentId: 2,
          role: "StaticText",
          tag: "span",
          name: "Job function (optional)",
        }),
        node({ id: 4, parentId: 2, role: "textbox", tag: "input", inputState: "empty" }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox [field: "Job function (optional)"] [empty]');
  });

  it("keeps active-region filtering disabled by default", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "button",
          name: "Background",
          tag: "button",
          rect: { x: 120, y: 120, w: 120, h: 40 },
          paintOrder: 1,
        }),
        node({
          id: 3,
          parentId: 1,
          role: "generic",
          tag: "div",
          rect: { x: 100, y: 100, w: 180, h: 120 },
          paintOrder: 10,
          position: "fixed",
        }),
      ]),
    );

    expect(out.text).toContain("@layers 1 focus=L1");
    expect(out.text).toContain('@e1 button "Background"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("can filter refs blocked by active positioned regions without changing layer output", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "button",
          name: "Background",
          tag: "button",
          rect: { x: 120, y: 120, w: 120, h: 40 },
          paintOrder: 1,
        }),
        node({
          id: 3,
          parentId: 1,
          role: "generic",
          tag: "div",
          rect: { x: 100, y: 100, w: 180, h: 120 },
          paintOrder: 10,
          position: "fixed",
        }),
        node({
          id: 4,
          parentId: 1,
          role: "button",
          name: "Foreground",
          tag: "button",
          rect: { x: 320, y: 120, w: 120, h: 40 },
          paintOrder: 11,
        }),
      ]),
      { activeRegionPolicy: true },
    );

    expect(out.text).toContain("@layers 1 focus=L1");
    expect(out.text).toContain("L1 page");
    expect(out.text).not.toContain("active-region");
    expect(out.text).not.toContain("Background");
    expect(out.text).toContain('@e1 button "Foreground"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 4 }]);
  });

  it("keeps paint-order comparisons inside their frame document", () => {
    const out = renderVom(
      {
        ...scene([
          node({ id: 1, role: "RootWebArea", frameId: "main" }),
          node({
            id: 2,
            parentId: 1,
            role: "button",
            name: "Top-level action",
            tag: "button",
            rect: { x: 120, y: 120, w: 120, h: 40 },
            paintOrder: 2,
            frameId: "main",
          }),
          node({
            id: 3,
            parentId: 1,
            role: "Iframe",
            tag: "iframe",
            rect: { x: 0, y: 0, w: 1000, h: 700 },
            paintOrder: 1,
            frameId: "main",
          }),
          node({
            id: 4,
            parentId: 3,
            role: "generic",
            rect: { x: 0, y: 0, w: 1000, h: 700 },
            paintOrder: 100,
            position: "fixed",
            frameId: "child",
          }),
          node({
            id: 5,
            parentId: 4,
            role: "button",
            name: "Child action",
            tag: "button",
            rect: { x: 120, y: 120, w: 120, h: 40 },
            paintOrder: 101,
            frameId: "child",
          }),
        ]),
        rootFrameId: "main",
      },
      { activeRegionPolicy: true },
    );

    expect(out.text).toContain("@layers 1 focus=L1");
    expect(out.text).toContain('button "Top-level action"');
    expect(out.text).toContain('button "Child action"');
  });

  it("uses the iframe owner when a parent-frame region covers child content", () => {
    const out = renderVom(
      {
        ...scene([
          node({ id: 1, role: "RootWebArea", frameId: "main" }),
          node({
            id: 2,
            parentId: 1,
            role: "Iframe",
            tag: "iframe",
            rect: { x: 100, y: 100, w: 400, h: 300 },
            paintOrder: 1,
            frameId: "main",
          }),
          node({
            id: 3,
            parentId: 2,
            role: "button",
            name: "Covered child action",
            tag: "button",
            rect: { x: 150, y: 150, w: 120, h: 40 },
            paintOrder: 100,
            frameId: "child",
          }),
          node({
            id: 4,
            parentId: 1,
            role: "generic",
            rect: { x: 120, y: 120, w: 200, h: 120 },
            paintOrder: 2,
            position: "fixed",
            frameId: "main",
          }),
        ]),
        rootFrameId: "main",
      },
      { activeRegionPolicy: true },
    );

    expect(out.text).not.toContain("Covered child action");
  });

  it("renders conditional surface items inline on the trigger", () => {
    const out = renderVom({
      ...scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "button", name: "Products", tag: "button" }),
      ]),
      surfaces: [
        {
          triggerId: 2,
          triggerAction: "hover",
          subItems: ["Shoes", "Bags", "Accessories"],
        },
      ],
    });

    expect(out.text).toContain('@e1 button "Products" [hover first: Shoes | Bags | Accessories]');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("injects active scope blocks immediately after their trigger without refs", () => {
    const out = renderVom({
      ...scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "tab", name: "Reviews (12)", tag: "button" }),
      ]),
      activeScopeBlocks: [
        {
          triggerId: 2,
          label: "Reviews (12)",
          lines: ["Jane - ear cups are small", "Bob - great sound"],
        },
      ],
    });

    expect(out.text).toContain(
      [
        '    @e1 tab "Reviews (12)"',
        "      [§ active: Reviews (12)]",
        "        Jane - ear cups are small",
        "        Bob - great sound",
      ].join("\n"),
    );
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("propagates trigger frameId onto active scope header and body rows in prepareObservationRender", () => {
    const prepared = prepareObservationRender({
      ...scene([
        node({ id: 1, role: "RootWebArea", name: "Host", frameId: "main" }),
        node({
          id: 2,
          parentId: 1,
          role: "tab",
          name: "Child Tab",
          tag: "button",
          frameId: "oopif-1",
        }),
      ]),
      activeScopeBlocks: [
        {
          triggerId: 2,
          label: "Child Tab",
          lines: ["OOPIF panel line 1", "OOPIF panel line 2"],
        },
      ],
    });
    const rows = Array.from({ [Symbol.iterator]: () => prepared.rows });
    const scopeHeader = rows.find((row) => row.text.includes("[§ active: Child Tab]"));
    const scopeLine1 = rows.find((row) => row.text.includes("OOPIF panel line 1"));
    const scopeLine2 = rows.find((row) => row.text.includes("OOPIF panel line 2"));
    expect(scopeHeader?.frameId).toBe("oopif-1");
    expect(scopeLine1?.frameId).toBe("oopif-1");
    expect(scopeLine2?.frameId).toBe("oopif-1");
  });

  it("does not render redundant children inside named ref controls", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "button", name: "Save", tag: "button" }),
        node({ id: 3, parentId: 2, role: "img", name: "disk icon", tag: "svg" }),
      ]),
    );

    expect(out.text).toContain('@e1 button "Save"');
    expect(out.text).not.toContain("disk icon");
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 2 }]);
  });

  it("does not render redundant children inside native text inputs", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "textbox",
          name: "手机号",
          value: "13311030827",
          tag: "input",
        }),
        node({ id: 3, parentId: 2, role: "StaticText", name: "13311030827" }),
      ]),
    );

    expect(out.text).toContain('@e1 textbox "手机号" [filled] ="13311030827"');
    expect(out.text).not.toContain('StaticText "13311030827"');
  });

  it("renders placeholder separately from input value and state", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 2,
          parentId: 1,
          role: "textbox",
          name: "手机号",
          value: "没有手机号的用编码代替",
          placeholder: "手机号",
          inputState: "default",
          tag: "input",
        }),
      ]),
    );

    expect(out.text).toContain(
      '@e1 textbox "手机号" [default] placeholder="手机号" ="没有手机号的用编码代替"',
    );
  });

  it("keeps only local context for duplicate labels", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "北京市小客车指标调控管理信息系统" }),
        node({ id: 2, parentId: 1, role: "section" }),
        node({ id: 3, parentId: 2, role: "StaticText", name: "账号" }),
        node({ id: 4, parentId: 2, role: "link", name: "操作说明", tag: "a" }),
        node({ id: 5, parentId: 1, role: "section" }),
        node({ id: 6, parentId: 5, role: "StaticText", name: "配置指标" }),
        node({ id: 7, parentId: 5, role: "link", name: "操作说明", tag: "a" }),
      ]),
    );

    expect(out.text).toContain('@e1 link "操作说明" [ctx: 账号]');
    expect(out.text).toContain('@e2 link "操作说明" [ctx: 配置指标]');
    expect(out.text).not.toContain("北京市小客车指标调控管理信息系统]");
  });

  it("derives duplicate-label context from indexed DOM ancestry without semantic proximity", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc", contextScopeId: "root" }),
        node({
          id: 3,
          parentId: 1,
          role: "button",
          name: "View",
          tag: "button",
          domParentId: 2,
          domAncestorIds: [2, 1],
          contextScopeId: "root",
        }),
        node({
          id: 5,
          parentId: 1,
          role: "button",
          name: "View",
          tag: "button",
          domParentId: 4,
          domAncestorIds: [4, 1],
          contextScopeId: "root",
        }),
        node({
          id: 2,
          parentId: 1,
          role: "group",
          name: "Project Alpha",
          domParentId: 1,
          domAncestorIds: [1],
          contextScopeId: "root",
        }),
        node({
          id: 4,
          parentId: 1,
          role: "group",
          name: "Project Beta",
          domParentId: 1,
          domAncestorIds: [1],
          contextScopeId: "root",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "View" [ctx: Project Alpha]');
    expect(out.text).toContain('@e2 button "View" [ctx: Project Beta]');
  });

  it.each([
    false,
    true,
  ])("uses DOM card text even after both CTAs in AX order (reversed=%s)", (reversed) => {
    const cards = [
      node({
        id: 2,
        parentId: 1,
        tag: "button",
        role: "button",
        name: "Continue",
        contextScopeId: "root",
        domParentId: 100,
        domAncestorIds: [100, 1],
      }),
      node({
        id: 3,
        parentId: 1,
        tag: "button",
        role: "button",
        name: "Continue",
        contextScopeId: "root",
        domParentId: 101,
        domAncestorIds: [101, 1],
      }),
      node({
        id: 4,
        parentId: 1,
        role: "StaticText",
        name: "Candidate A",
        contextScopeId: "root",
        domParentId: 100,
        domAncestorIds: [100, 1],
      }),
      node({
        id: 5,
        parentId: 1,
        role: "StaticText",
        name: "Candidate B",
        contextScopeId: "root",
        domParentId: 101,
        domAncestorIds: [101, 1],
      }),
    ];
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", contextScopeId: "root" }),
        node({
          id: 6,
          parentId: 1,
          role: "StaticText",
          name: "Record 99",
          contextScopeId: "root",
          domParentId: 1,
          domAncestorIds: [1],
        }),
        ...(reversed ? cards.reverse() : cards),
      ]),
    );
    // References remain attached to the concrete card, independent of output order.
    expect(out.text).not.toContain("[ctx: Record 99]");
    expect(out.refs.map((ref) => ref.ctx).sort()).toEqual(["Candidate A", "Candidate B"]);
  });

  it("does not infer duplicate-action context from other cards or frame scopes", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", contextScopeId: "root" }),
        node({
          id: 2,
          parentId: 1,
          role: "StaticText",
          name: "Other record",
          contextScopeId: "root",
          domParentId: 100,
          domAncestorIds: [100, 1],
        }),
        node({
          id: 3,
          parentId: 1,
          tag: "button",
          role: "button",
          name: "Continue",
          contextScopeId: "root",
          domParentId: 101,
          domAncestorIds: [101, 1],
        }),
        node({
          id: 4,
          parentId: 1,
          tag: "button",
          role: "button",
          name: "Continue",
          contextScopeId: "root",
          domParentId: 102,
          domAncestorIds: [102, 1],
        }),
        node({
          id: 5,
          parentId: 1,
          role: "StaticText",
          name: "Other frame",
          contextScopeId: "child",
          domParentId: 101,
          domAncestorIds: [101, 1],
        }),
      ]),
    );
    expect(out.refs.map((ref) => ref.ctx)).toEqual([undefined, undefined]);
  });

  it("does not add low-value root context to duplicated brand links", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "北京市小客车指标调控管理信息系统" }),
        node({ id: 2, parentId: 1, role: "link", name: "北京市交通委员会", tag: "a" }),
        node({ id: 3, parentId: 1, role: "link", name: "北京市交通委员会", tag: "a" }),
      ]),
    );

    expect(out.text).toContain('@e1 link "北京市交通委员会"');
    expect(out.text).toContain('@e2 link "北京市交通委员会"');
    expect(out.text).not.toContain("[ctx:");
  });

  it("does not render redundant table cell descendants when the cell name covers them", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "table" }),
        node({ id: 3, parentId: 2, role: "row" }),
        node({ id: 4, parentId: 3, role: "cell", name: "申请人姓名：刘珺瑶" }),
        node({ id: 5, parentId: 4, role: "StaticText", name: "申请人姓名：" }),
        node({ id: 6, parentId: 4, role: "StaticText", name: "刘珺瑶" }),
      ]),
    );

    expect(out.text).toContain('cell "申请人姓名：刘珺瑶"');
    expect(out.text).not.toContain('StaticText "申请人姓名："');
    expect(out.text).not.toContain('StaticText "刘珺瑶"');
  });

  it("keeps interactive descendants inside table cells", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({ id: 2, parentId: 1, role: "table" }),
        node({ id: 3, parentId: 2, role: "row" }),
        node({ id: 4, parentId: 3, role: "cell", name: "操作：下载" }),
        node({ id: 5, parentId: 4, role: "link", name: "下载", tag: "a" }),
      ]),
    );

    expect(out.text).toContain('cell "操作：下载"');
    expect(out.text).toContain('@e1 link "下载"');
  });
});

describe("renderVom double-layer page", () => {
  it("collects blocking-layer descendants even when children precede parents in source order", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Doc" }),
        node({
          id: 3,
          parentId: 2,
          role: "button",
          name: "Close",
          tag: "button",
          paintOrder: 0,
        }),
        node({
          id: 2,
          parentId: 1,
          role: "dialog",
          name: "Modal",
          rect: { x: 0, y: 0, w: 1280, h: 720 },
          paintOrder: 10,
          position: "fixed",
        }),
      ]),
    );

    expect(out.text).toContain('@e1 button "Close"');
    expect(coreRefs(out.refs)).toEqual([{ ref: "e1", backendNodeId: 3 }]);
  });

  it("renders a blocking modal first and folds the base page into an occluded summary", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          role: "RootWebArea",
          name: "Shop",
          tag: "body",
          rect: { x: 0, y: 0, w: 1000, h: 3000 },
        }),
        node({ id: 10, parentId: 1, role: "button", name: "底层按钮", tag: "button" }),
        node({
          id: 2,
          parentId: 1,
          tag: "div",
          rect: { x: 0, y: 0, w: 1280, h: 720 },
          paintOrder: 50,
          position: "fixed",
          pointerEvents: "auto",
        }),
        node({
          id: 3,
          parentId: 1,
          role: "dialog",
          name: "提示",
          modal: true,
          rect: { x: 400, y: 200, w: 480, h: 320 },
          paintOrder: 60,
          position: "fixed",
        }),
        node({
          id: 4,
          parentId: 3,
          role: "textbox",
          name: "密码",
          value: "secret",
          tag: "input",
          sensitive: true,
        }),
        node({ id: 5, parentId: 3, role: "button", name: "确认", tag: "button" }),
      ]),
    );

    expect(out.text).toBe(
      [
        "@vom 1",
        "@view 1280x720",
        "@layers 2 focus=L1",
        "L1 modal cover=100%",
        '  dialog "提示"',
        '    @e1 textbox "密码" [filled] ="•••"',
        '    @e2 button "确认"',
        "L2 page … occluded by L1 (~2 nodes, not actionable)",
      ].join("\n"),
    );
    expect(out.text).not.toContain("底层按钮");
    expect(coreRefs(out.refs)).toEqual([
      { ref: "e1", backendNodeId: 4 },
      { ref: "e2", backendNodeId: 5 },
    ]);
  });

  it("renders iframe descendants inside the top layer through parentId without iframe-specific renderer code", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          role: "RootWebArea",
          name: "JD",
          tag: "body",
          rect: { x: 0, y: 0, w: 1000, h: 3000 },
        }),
        node({
          id: 2,
          parentId: 1,
          tag: "div",
          rect: { x: 0, y: 0, w: 1280, h: 720 },
          paintOrder: 50,
          position: "fixed",
        }),
        node({
          id: 3,
          parentId: 2,
          role: "Iframe",
          name: "登录框",
          tag: "iframe",
          rect: { x: 100, y: 240, w: 800, h: 400 },
          paintOrder: 51,
        }),
        node({ id: 101, parentId: 3, role: "textbox", name: "请输入手机号", tag: "input" }),
        node({
          id: 102,
          parentId: 3,
          role: "textbox",
          name: "密码",
          value: "secret",
          tag: "input",
          sensitive: true,
        }),
      ]),
    );

    expect(out.text).toContain("L1 modal cover=100%");
    expect(out.text).toContain('  Iframe "登录框"');
    expect(out.text).toContain('    @e1 textbox "请输入手机号" [empty]');
    expect(out.text).toContain('    @e2 textbox "密码" [filled] ="•••"');
    expect(out.refs.map((r) => r.backendNodeId)).toEqual([101, 102]);
  });

  it("redacts form values and returns semantic metadata for rendered refs", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Form" }),
        node({
          id: 2,
          backendNodeId: 42,
          frameId: "child-frame",
          parentId: 1,
          role: "textbox",
          name: "Email",
          value: "user@example.com",
          inputState: "filled",
          tag: "input",
        }),
      ]),
      { redactValues: true },
    );

    expect(out.text).toContain('[filled] ="•••"');
    expect(out.text).not.toContain("user@example.com");
    expect(out.refs[0]).toMatchObject({
      ref: "e1",
      backendNodeId: 42,
      frameId: "child-frame",
      role: "textbox",
      name: "Email",
      line: expect.any(Number),
    });
    expect(out.text.split("\n")[out.refs[0]?.line ?? -1]).toContain('@e1 textbox "Email"');
  });
});

describe("disabled form state", () => {
  it("exposes disabled state independently of checkbox state and submitted value", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "RootWebArea", name: "Form" }),
        node({ id: 2, parentId: 1, role: "button", name: "Save", disabled: true }),
        node({
          id: 3,
          parentId: 1,
          role: "checkbox",
          name: "Terms",
          disabled: true,
          checked: false,
          value: "payload",
        }),
        node({ id: 4, parentId: 1, role: "button", name: "Cancel" }),
      ]),
    );
    expect(out.text).toContain('button "Save" [disabled]');
    expect(out.text).toContain('checkbox "Terms" [disabled] [unchecked] ="payload"');
    expect(out.text).not.toContain('button "Cancel" [disabled]');
  });

  it("renders [readonly] on readonly textboxes without polluting custom combobox triggers", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "form", rect: { x: 0, y: 0, w: 400, h: 120 } }),
        node({
          id: 2,
          parentId: 1,
          backendNodeId: 201,
          tag: "input",
          role: "textbox",
          name: "Code",
          value: "LOCKED-01",
          readonly: true,
          rect: { x: 10, y: 10, w: 180, h: 28 },
        }),
        node({
          id: 3,
          parentId: 1,
          backendNodeId: 202,
          tag: "input",
          role: "combobox",
          name: "Currency",
          readonly: true,
          attrs: { type: "text", readonly: "" },
          rect: { x: 10, y: 50, w: 180, h: 28 },
        }),
      ]),
    );
    expect(out.text).toContain('textbox "Code" [readonly] [filled] ="LOCKED-01"');
    expect(out.text).toContain('combobox "Currency" [custom-dropdown: click to open]');
    expect(out.text).not.toContain('combobox "Currency" [readonly]');
  });
});

describe("drag affordances", () => {
  it.each([
    "",
    "true",
    "plaintext-only",
  ])("preserves contenteditable=%s semantics on draggable cards", (contenteditable) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 42,
          role: "group",
          attrs: { contenteditable, draggable: "true", "aria-label": "Message editor" },
          value: "Draft message",
          rect: { x: 0, y: 0, w: 200, h: 80 },
        }),
      ]),
    );
    expect(out.text).toContain(
      '@e1 textbox [draggable] "Message editor" [filled] ="Draft message"',
    );
    expect(out.refs).toEqual([
      expect.objectContaining({ backendNodeId: 42, role: "textbox", name: "Message editor" }),
    ]);
  });
  it.each<Partial<VomNode> & { hint: string }>([
    { attrs: { draggable: "true" }, hint: "draggable" },
    { attrs: { ondrop: "accept(event)" }, hint: "drop-target" },
    { cursor: "grab", hint: "drag-handle" },
  ])("recovers clickable semantics alongside $hint", ({ hint, attrs, ...props }) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          role: "group",
          text: "Open settings",
          attrs: { onclick: "handleOpen()", ...attrs },
          ...props,
        }),
      ]),
    );
    expect(out.text).toContain(`@e1 button [${hint}] "Open settings"`);
    expect(out.refs).toEqual([
      expect.objectContaining({ backendNodeId: 1, role: "button", name: "Open settings" }),
    ]);
  });
  it("preserves native roles and state when adding a drag hint", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          tag: "input",
          role: "checkbox",
          name: "Select card",
          checked: true,
          value: "card-1",
          attrs: { draggable: "true", onclick: "selectCard()" },
        }),
      ]),
    );
    expect(out.text).toContain('@e1 checkbox [draggable] "Select card" [checked] ="card-1"');
    expect(out.refs[0].role).toBe("checkbox");
  });
  it.each(["combobox", "switch"])("recovers an explicit %s role on a draggable card", (role) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          role: "group",
          attrs: { draggable: "true", role, tabindex: "0", "aria-label": "Card setting" },
        }),
      ]),
    );
    expect(out.text).toContain(`@e1 ${role} [draggable] "Card setting"`);
    expect(out.refs[0].role).toBe(role);
  });
  it("keeps clickable children when their inherited drag hint is suppressed", () => {
    const out = renderVom(
      scene([
        node({ id: 1, role: "generic", name: "Card", cursor: "grab" }),
        node({
          id: 2,
          parentId: 1,
          role: "generic",
          text: "Edit card",
          clickable: true,
          cursor: "grab",
        }),
      ]),
    );
    expect(out.text).toContain('@e1 generic [drag-handle] "Card"');
    expect(out.text).toContain('@e2 button "Edit card"');
    expect(coreRefs(out.refs)).toEqual([
      { ref: "e1", backendNodeId: 1 },
      { ref: "e2", backendNodeId: 2 },
    ]);
  });
  it.each<Partial<VomNode> & { hint: string }>([
    { attrs: { draggable: "true" }, hint: "draggable" },
    { cursor: "grab", hint: "drag-handle" },
    { cursor: "col-resize", hint: "drag-handle" },
    { attrs: { ondrop: "accept(event)" }, hint: "drop-target" },
  ])("keeps an addressable drag candidate without inventing a button: %j", ({ hint, ...props }) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 42,
          role: "generic",
          name: "Item",
          rect: { x: 0, y: 0, w: 100, h: 50 },
          ...props,
        }),
      ]),
    );
    expect(out.refs).toHaveLength(1);
    expect(out.text).toContain(`[${hint}]`);
    expect(out.text).not.toContain("button");
  });
  it.each([
    { attrs: { draggable: "false" } },
    { cursor: "default" },
    { cursor: "grab", inert: true },
    { cursor: "grab", pointerEvents: "none" },
  ])("does not manufacture drag refs from %j", (props) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 42,
          role: "generic",
          rect: { x: 0, y: 0, w: 100, h: 50 },
          ...props,
        }),
      ]),
    );
    expect(out.refs).toHaveLength(0);
  });
});

it("does not turn inherited drag cursors into duplicate handles", () => {
  const out = renderVom(
    scene([
      node({
        id: 1,
        backendNodeId: 10,
        role: "generic",
        name: "Card",
        cursor: "grab",
        rect: { x: 0, y: 0, w: 100, h: 80 },
      }),
      node({
        id: 2,
        parentId: 1,
        backendNodeId: 20,
        role: "generic",
        name: "Title",
        cursor: "grab",
        rect: { x: 0, y: 0, w: 100, h: 20 },
      }),
      node({
        id: 3,
        parentId: 1,
        backendNodeId: 30,
        role: "generic",
        name: "Resize",
        cursor: "ew-resize",
        rect: { x: 90, y: 20, w: 10, h: 60 },
      }),
    ]),
  );
  expect(out.refs.map((ref) => ref.backendNodeId)).toEqual([10, 30]);
  expect(out.text).not.toContain('[drag-handle] "Title"');
});

describe("selection evidence", () => {
  it.each([
    [{ "aria-selected": "true" }, "selected"],
    [{ "aria-selected": "false", class: "selected" }, "unselected"],
    [{ "data-selected": "true" }, "selected:data"],
    [{ "data-state": "selected" }, "selected:data"],
    [{ "data-selected": "false", class: "selected" }, "unselected:data"],
    [{ class: "grid-item selected" }, "selected:class"],
    [{ class: "is-selected" }, "selected:class"],
  ])("exposes %j without conflating styling and semantic state", (attrs, marker) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          role: "button",
          name: "16:00",
          attrs: attrs as Record<string, string>,
          rect: { x: 10, y: 10, w: 50, h: 30 },
        }),
      ]),
    );
    expect(out.text).toContain(`[${marker}]`);
  });
  it.each([
    "active",
    "unselected",
    "selected-item",
    "not-selected",
  ])("does not guess selection from %s", (value) => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          role: "button",
          name: "Cell",
          attrs: { class: value },
          rect: { x: 10, y: 10, w: 50, h: 30 },
        }),
      ]),
    );
    expect(out.text).not.toContain("[selected");
  });
  it("recovers unnamed indexed clickable cells and preserves their selected styling", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          clickable: true,
          attrs: { "data-index": "14", class: "grid-item selected" },
          rect: { x: 10, y: 10, w: 23, h: 30 },
        }),
      ]),
    );
    expect(out.text).toContain('@e1 button "item 14" [selected:class]');
  });
  it("does not create actions or selection hints for decorative indexed wrappers", () => {
    const out = renderVom(
      scene([
        node({
          id: 1,
          backendNodeId: 1,
          role: "group",
          name: "Decoration",
          attrs: { "data-index": "14", class: "selected" },
          rect: { x: 10, y: 10, w: 23, h: 30 },
        }),
      ]),
    );
    expect(out.refs).toHaveLength(0);
    expect(out.text).not.toContain("[selected");
  });

  describe("Wave 1 Affordance-Typed VOM v2 & CJK-safe compaction", () => {
    it("binds preceding static sibling captions to bare inputs as [field: ...] without duplicating consumed captions", () => {
      const out = renderVom(
        scene([
          node({
            id: 1,
            role: "form",
            name: "准入表单",
            rect: { x: 0, y: 0, w: 600, h: 300 },
          }),
          node({
            id: 2,
            parentId: 1,
            role: "statictext",
            name: "企业全称",
            rect: { x: 10, y: 10, w: 120, h: 24 },
          }),
          node({
            id: 3,
            parentId: 1,
            backendNodeId: 103,
            tag: "input",
            role: "textbox",
            inputState: "empty",
            rect: { x: 140, y: 10, w: 240, h: 24 },
          }),
          node({
            id: 4,
            parentId: 1,
            role: "statictext",
            name: "未关联的独立说明文字必须保留",
            rect: { x: 10, y: 50, w: 280, h: 24 },
          }),
          node({
            id: 5,
            parentId: 1,
            backendNodeId: 105,
            tag: "input",
            role: "searchbox",
            nearbyText: "邻近回退标签",
            inputState: "empty",
            rect: { x: 10, y: 90, w: 240, h: 24 },
          }),
        ]),
      );
      expect(out.text).toContain('@e1 textbox [field: "企业全称"] [empty]');
      expect(out.text.match(/企业全称/g)).toHaveLength(1);
      expect(out.text).toContain("未关联的独立说明文字必须保留");
      // Preceding unclaimed sibling id=4 is bound to id=5; test nearbyText fallback on an isolated input too:
      const isolated = renderVom(
        scene([
          node({
            id: 10,
            backendNodeId: 110,
            tag: "input",
            role: "spinbutton",
            nearbyText: "重试次数上限",
            inputState: "empty",
            rect: { x: 10, y: 10, w: 120, h: 24 },
          }),
        ]),
      );
      expect(isolated.text).toContain('@e1 spinbutton [field: "重试次数上限"]');
    });

    it("folds exact parent-child statictext echoes while preserving CJK prefix/substring child text", () => {
      const out = renderVom(
        scene([
          node({
            id: 1,
            role: "region",
            name: "星云数据看板",
            rect: { x: 0, y: 0, w: 600, h: 200 },
          }),
          node({
            id: 2,
            parentId: 1,
            role: "statictext",
            name: "星云数据看板",
            rect: { x: 10, y: 10, w: 200, h: 24 },
          }),
          node({
            id: 3,
            parentId: 1,
            role: "statictext",
            name: "星云数据看板筛选器",
            rect: { x: 10, y: 40, w: 260, h: 24 },
          }),
        ]),
      );
      expect(out.text).toContain('region "星云数据看板"');
      expect(out.text).toContain("星云数据看板筛选器");
      const lines = out.text.split("\n");
      expect(lines.filter((line) => line.trim() === 'text "星云数据看板"')).toHaveLength(0);
    });

    it("inlines up to 10 native <select> options with selected marker and suppresses them when sensitive or redacted", () => {
      const options = Array.from({ length: 10 }, (_, idx) => ({
        value: idx === 1 ? "华南大区" : `r_${idx + 1}`,
        label: idx === 1 ? "华南大区" : `大区${idx + 1}`,
        ...(idx === 0 ? { selected: true } : {}),
      }));
      const normal = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 201,
            tag: "select",
            role: "combobox",
            name: "经营大区",
            value: "r_1",
            selectOptions: options,
            selectOptionsTruncated: true,
            rect: { x: 10, y: 10, w: 180, h: 28 },
          }),
        ]),
      );
      expect(normal.text).toContain(
        '[options: r_1="大区1"* | "华南大区" | r_3="大区3" | r_4="大区4" | r_5="大区5" | r_6="大区6" | r_7="大区7" | r_8="大区8" | r_9="大区9" | r_10="大区10" | …]',
      );
      expect(normal.text).not.toContain("[custom-dropdown:");

      const redacted = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 201,
            tag: "select",
            role: "combobox",
            name: "经营大区",
            value: "r_1",
            selectOptions: options,
            rect: { x: 10, y: 10, w: 180, h: 28 },
          }),
        ]),
        { redactValues: true },
      );
      expect(redacted.text).not.toContain("[options:");

      const sensitiveSelect = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 202,
            tag: "select",
            role: "combobox",
            name: "安全密保问题",
            sensitive: true,
            selectOptions: options,
            rect: { x: 10, y: 10, w: 180, h: 28 },
          }),
        ]),
      );
      expect(sensitiveSelect.text).not.toContain("[options:");
    });

    it("annotates non-editable non-<select> ARIA comboboxes with [custom-dropdown: ...] while skipping editable search/autocomplete inputs", () => {
      const out = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 301,
            tag: "div",
            role: "combobox",
            name: "结算账期方案",
            attrs: { "aria-expanded": "false" },
            rect: { x: 10, y: 10, w: 180, h: 28 },
          }),
          node({
            id: 2,
            backendNodeId: 302,
            tag: "div",
            role: "combobox",
            name: "开票类型",
            attrs: { "aria-expanded": "true" },
            rect: { x: 10, y: 50, w: 180, h: 28 },
          }),
          // YouTube-style editable search input with role="combobox"
          node({
            id: 3,
            backendNodeId: 303,
            tag: "input",
            role: "combobox",
            name: "Search",
            attrs: { type: "text", name: "search_query" },
            rect: { x: 10, y: 90, w: 240, h: 28 },
          }),
          // Non-input combobox with aria-autocomplete="list"
          node({
            id: 4,
            backendNodeId: 304,
            tag: "div",
            role: "combobox",
            name: "命令面板",
            attrs: { "aria-autocomplete": "list" },
            rect: { x: 10, y: 130, w: 240, h: 28 },
          }),
          // Element Plus readonly <input role="combobox"> select trigger
          node({
            id: 5,
            backendNodeId: 305,
            tag: "input",
            role: "combobox",
            name: "币种",
            attrs: { type: "text", readonly: "" },
            rect: { x: 10, y: 170, w: 160, h: 28 },
          }),
        ]),
      );
      expect(out.text).toContain('@e1 combobox "结算账期方案" [custom-dropdown: click to open]');
      expect(out.text).toContain('@e2 combobox "开票类型" [custom-dropdown: expanded]');
      expect(out.text).toContain('@e3 combobox "Search"');
      expect(out.text).not.toContain('@e3 combobox "Search" [custom-dropdown:');
      expect(out.text).not.toContain('@e4 combobox "命令面板" [custom-dropdown:');
      expect(out.text).toContain('@e5 combobox "币种" [custom-dropdown: click to open]');
    });

    it("does not misbind inline units ([input] 'kg' [input2]) or validation errors ([input] '邮箱格式不正确' [input2]) as [field: ...], and caps overlong option labels", () => {
      const unitAndErrorForm = renderVom(
        scene([
          node({ id: 1, role: "form", rect: { x: 0, y: 0, w: 600, h: 200 } }),
          node({
            id: 2,
            parentId: 1,
            backendNodeId: 502,
            tag: "input",
            role: "textbox",
            inputState: "empty",
            rect: { x: 10, y: 10, w: 80, h: 28 },
          }),
          node({
            id: 3,
            parentId: 1,
            role: "statictext",
            name: "kg",
            rect: { x: 96, y: 14, w: 24, h: 20 },
          }),
          node({
            id: 4,
            parentId: 1,
            backendNodeId: 504,
            tag: "input",
            role: "textbox",
            inputState: "empty",
            rect: { x: 130, y: 10, w: 80, h: 28 },
          }),
          node({
            id: 5,
            parentId: 1,
            backendNodeId: 505,
            tag: "input",
            role: "textbox",
            name: "联系邮箱",
            inputState: "filled",
            value: "bad@",
            rect: { x: 10, y: 50, w: 200, h: 28 },
          }),
          node({
            id: 6,
            parentId: 1,
            role: "statictext",
            name: "邮箱格式不正确",
            rect: { x: 220, y: 54, w: 120, h: 20 },
          }),
          node({
            id: 7,
            parentId: 1,
            backendNodeId: 507,
            tag: "input",
            role: "textbox",
            inputState: "empty",
            rect: { x: 10, y: 95, w: 200, h: 28 },
          }),
          node({
            id: 8,
            parentId: 1,
            backendNodeId: 508,
            tag: "select",
            role: "combobox",
            name: "条款",
            selectOptions: [{ value: "clause_1", label: "甲".repeat(70), selected: true }],
            rect: { x: 10, y: 140, w: 260, h: 28 },
          }),
        ]),
      );
      expect(unitAndErrorForm.text).not.toContain('[field: "kg"]');
      expect(unitAndErrorForm.text).toContain("kg");
      expect(unitAndErrorForm.text).not.toContain('[field: "邮箱格式不正确"]');
      expect(unitAndErrorForm.text).toContain("邮箱格式不正确");
      expect(unitAndErrorForm.text).toContain(`[options: clause_1="${"甲".repeat(48)}…"*]`);
    });

    it("folds only exact cell echoes and keeps the real action, row anchor and continuation context", () => {
      const input = scene([
        node({ id: 1, role: "table" }),
        node({ id: 2, parentId: 1, tag: "tr", role: "row", name: "ORD-1 处理中" }),
        node({ id: 3, parentId: 2, tag: "td", role: "cell", name: "ORD-1" }),
        node({ id: 4, parentId: 3, role: "StaticText", name: "ORD-1" }),
        node({ id: 8, parentId: 4, role: "InlineTextBox", name: "ORD-1" }),
        node({ id: 5, parentId: 2, tag: "td", role: "cell", name: "处理中" }),
        node({ id: 6, parentId: 2, tag: "td", role: "cell", name: "查看" }),
        node({
          id: 7,
          parentId: 6,
          tag: "button",
          role: "button",
          name: "查看",
          backendNodeId: 37,
          rowAnchor: "ORD-1",
          disabled: true,
        }),
      ]);
      const full = renderVom(input);
      expect(full.text).toContain('row "ORD-1 | 处理中"\n      @e1 button "查看" [disabled]');
      expect(full.text).not.toContain('cell "');
      const implicit = structuredClone(input);
      Object.assign(implicit.nodes[0], { tag: "tbody", role: "none" });
      expect(renderVom(implicit).text).toContain('row "ORD-1 | 处理中"');
      expect(full.refs).toMatchObject([{ backendNodeId: 37, rowAnchor: "ORD-1" }]);
      const prepared = prepareObservationRender(input);
      const rows = Array.from({ [Symbol.iterator]: () => prepared.rows });
      expect(rows.at(-1)).toMatchObject({
        context: '@context row "ORD-1 处理中"',
        ref: { backendNodeId: 37 },
      });
      expect(renderVom(input, { maxDepth: 3 }).text).toContain('cell "ORD-1"');
      for (const [index, patch] of [
        [1, { attrs: { "aria-label": "ORD-1 处理中" } }],
        [2, { attrs: { colspan: "2" } }],
        [3, { name: "extra detail" }],
        [5, { readonly: true }],
        [6, { name: "Actions" }],
      ] as const) {
        const custom = structuredClone(input);
        Object.assign(custom.nodes[index], patch);
        expect(renderVom(custom).text).toContain('cell "ORD-1"');
      }
    });

    it("keeps 1-2 row tables and interactive rows expanded, and folds >= 3 consecutive pure read-only rows", () => {
      const shortTable = renderVom(
        scene([
          node({ id: 1, role: "table", rect: { x: 0, y: 0, w: 400, h: 100 } }),
          node({ id: 2, parentId: 1, role: "row", rect: { x: 0, y: 0, w: 400, h: 30 } }),
          node({
            id: 3,
            parentId: 2,
            role: "columnheader",
            name: "键",
            rect: { x: 0, y: 0, w: 200, h: 30 },
          }),
          node({
            id: 4,
            parentId: 2,
            role: "columnheader",
            name: "值",
            rect: { x: 200, y: 0, w: 200, h: 30 },
          }),
          node({ id: 5, parentId: 1, role: "row", rect: { x: 0, y: 30, w: 400, h: 30 } }),
          node({
            id: 6,
            parentId: 5,
            role: "cell",
            name: "状态",
            rect: { x: 0, y: 30, w: 200, h: 30 },
          }),
          node({
            id: 7,
            parentId: 5,
            role: "cell",
            name: "正常",
            rect: { x: 200, y: 30, w: 200, h: 30 },
          }),
        ]),
      );
      expect(shortTable.text).toContain('columnheader "键"');
      expect(shortTable.text).not.toContain('row "键 | 值"');

      const longMixedTable = renderVom(
        scene([
          node({ id: 1, role: "table", rect: { x: 0, y: 0, w: 500, h: 200 } }),
          node({ id: 2, parentId: 1, role: "rowgroup", rect: { x: 0, y: 0, w: 500, h: 40 } }),
          node({ id: 3, parentId: 2, role: "row", rect: { x: 0, y: 0, w: 500, h: 40 } }),
          node({
            id: 4,
            parentId: 3,
            role: "columnheader",
            name: "编号",
            rect: { x: 0, y: 0, w: 200, h: 40 },
          }),
          node({
            id: 5,
            parentId: 3,
            role: "columnheader",
            name: "等级",
            rect: { x: 200, y: 0, w: 300, h: 40 },
          }),
          node({ id: 6, parentId: 1, role: "rowgroup", rect: { x: 0, y: 40, w: 500, h: 160 } }),
          node({ id: 7, parentId: 6, role: "row", rect: { x: 0, y: 40, w: 500, h: 40 } }),
          node({
            id: 8,
            parentId: 7,
            role: "cell",
            name: "CHK-01",
            rect: { x: 0, y: 40, w: 200, h: 40 },
          }),
          node({
            id: 9,
            parentId: 7,
            role: "cell",
            name: "常规",
            rect: { x: 200, y: 40, w: 300, h: 40 },
          }),
          node({ id: 10, parentId: 6, role: "row", rect: { x: 0, y: 80, w: 500, h: 40 } }),
          node({
            id: 11,
            parentId: 10,
            role: "cell",
            name: "CHK-02",
            rect: { x: 0, y: 80, w: 200, h: 40 },
          }),
          node({
            id: 12,
            parentId: 10,
            role: "cell",
            name: "提示",
            rect: { x: 200, y: 80, w: 300, h: 40 },
          }),
          node({ id: 13, parentId: 6, role: "row", rect: { x: 0, y: 120, w: 500, h: 40 } }),
          node({
            id: 14,
            parentId: 13,
            role: "cell",
            name: "CHK-03",
            rect: { x: 0, y: 120, w: 200, h: 40 },
          }),
          node({ id: 15, parentId: 13, role: "cell", rect: { x: 200, y: 120, w: 300, h: 40 } }),
          node({
            id: 16,
            parentId: 15,
            backendNodeId: 416,
            tag: "button",
            role: "button",
            name: "复核",
            rowAnchor: "CHK-03",
            rect: { x: 210, y: 125, w: 80, h: 28 },
          }),
        ]),
      );
      expect(longMixedTable.text).toContain('row "编号 | 等级"');
      expect(longMixedTable.text).toContain('row "CHK-01 | 常规"');
      expect(longMixedTable.text).toContain('row "CHK-02 | 提示"');
      expect(longMixedTable.text).toContain('@e1 button "复核"');
      expect(longMixedTable.refs[0]).toMatchObject({
        ref: "e1",
        backendNodeId: 416,
        rowAnchor: "CHK-03",
      });
    });

    it("folds >= 3 pure read-only rows when rowgroups carry descendant-derived names while preserving explicit aria-labels", () => {
      const chromeAxTable = renderVom(
        scene([
          node({ id: 1, parentId: null, role: "RootWebArea", name: "Page" }),
          node({
            id: 2,
            parentId: 1,
            tag: "table",
            role: "table",
            name: "检查项编号 审计等级 CHK-101 常规 CHK-102 提示",
            rect: { x: 0, y: 0, w: 500, h: 120 },
          }),
          node({
            id: 3,
            parentId: 2,
            tag: "thead",
            role: "rowgroup",
            name: "检查项编号 审计等级",
            rect: { x: 0, y: 0, w: 500, h: 40 },
          }),
          node({ id: 4, parentId: 3, role: "row", rect: { x: 0, y: 0, w: 500, h: 40 } }),
          node({
            id: 5,
            parentId: 4,
            role: "columnheader",
            name: "检查项编号",
            rect: { x: 0, y: 0, w: 200, h: 40 },
          }),
          node({
            id: 6,
            parentId: 4,
            role: "columnheader",
            name: "审计等级",
            rect: { x: 200, y: 0, w: 300, h: 40 },
          }),
          node({
            id: 7,
            parentId: 2,
            tag: "tbody",
            role: "rowgroup",
            name: "CHK-101 常规 CHK-102 提示",
            rect: { x: 0, y: 40, w: 500, h: 80 },
          }),
          node({ id: 8, parentId: 7, role: "row", rect: { x: 0, y: 40, w: 500, h: 40 } }),
          node({
            id: 9,
            parentId: 8,
            role: "cell",
            name: "CHK-101",
            rect: { x: 0, y: 40, w: 200, h: 40 },
          }),
          node({
            id: 10,
            parentId: 8,
            role: "cell",
            name: "常规",
            rect: { x: 200, y: 40, w: 300, h: 40 },
          }),
          node({ id: 11, parentId: 7, role: "row", rect: { x: 0, y: 80, w: 500, h: 40 } }),
          node({
            id: 12,
            parentId: 11,
            role: "cell",
            name: "CHK-102",
            rect: { x: 0, y: 80, w: 200, h: 40 },
          }),
          node({
            id: 13,
            parentId: 11,
            role: "cell",
            name: "提示",
            rect: { x: 200, y: 80, w: 300, h: 40 },
          }),
        ]),
      );
      expect(chromeAxTable.text).toContain("    table\n");
      expect(chromeAxTable.text).not.toContain("rowgroup");
      expect(chromeAxTable.text).toContain('      row "检查项编号 | 审计等级"');
      expect(chromeAxTable.text).toContain('      row "CHK-101 | 常规"');
      expect(chromeAxTable.text).toContain('      row "CHK-102 | 提示"');
    });

    it("emits independent @eN rows for expanded nested menuitem descendants while keeping collapsed menus and native <select> folded", () => {
      const collapsedNodes = [
        node({ id: 1, parentId: null, tag: "ul", role: "menubar" }),
        node({
          id: 2,
          parentId: 1,
          backendNodeId: 102,
          tag: "li",
          role: "menuitem",
          name: "Overview",
        }),
        node({
          id: 3,
          parentId: 1,
          backendNodeId: 103,
          tag: "li",
          role: "menuitem",
          name: "Workspace",
        }),
        node({ id: 4, parentId: null, tag: "ul", role: "menu" }),
        node({
          id: 5,
          parentId: 4,
          backendNodeId: 105,
          tag: "li",
          role: "menuitem",
          name: "Members",
          cursor: "pointer",
        }),
        node({
          id: 6,
          parentId: 4,
          backendNodeId: 106,
          tag: "li",
          role: "menuitem",
          name: "Advanced",
          cursor: "pointer",
        }),
        node({
          id: 60,
          parentId: 6,
          tag: "div",
          role: "generic",
          text: "Advanced ▸",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 7,
          parentId: 60,
          tag: "span",
          role: "generic",
          text: "Advanced",
          cursor: "pointer",
        }),
        node({
          id: 8,
          parentId: 60,
          tag: "i",
          role: "img",
          name: "chevron-right",
          cursor: "pointer",
        }),
      ];
      const collapsed = renderVom(scene(collapsedNodes));
      expect(collapsed.refs.map((r) => [r.ref, r.name])).toEqual([
        ["e1", "Overview"],
        ["e2", "Workspace"],
        ["e3", "Members"],
        ["e4", "Advanced"],
      ]);
      expect(collapsed.text).not.toContain("Audit export");
      expect(collapsed.text).not.toContain("Report history");
      expect(collapsed.text).not.toContain("chevron-right");

      const expandedScene = scene([
        ...collapsedNodes.slice(0, 5),
        node({
          id: 6,
          parentId: 4,
          backendNodeId: 106,
          tag: "li",
          role: "menuitem",
          name: "Advanced Audit export Report history",
          cursor: "pointer",
        }),
        node({
          id: 60,
          parentId: 6,
          tag: "div",
          role: "generic",
          text: "Advanced ▸",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 7,
          parentId: 60,
          tag: "span",
          role: "generic",
          text: "Advanced",
          cursor: "pointer",
        }),
        node({
          id: 8,
          parentId: 60,
          tag: "i",
          role: "img",
          name: "chevron-right",
          cursor: "pointer",
        }),
        node({
          id: 9,
          parentId: 6,
          tag: "div",
          role: "generic",
          position: "absolute",
          cursor: "pointer",
        }),
        node({ id: 10, parentId: 9, tag: "ul", role: "none", cursor: "pointer" }),
        node({
          id: 11,
          parentId: 10,
          backendNodeId: 111,
          tag: "li",
          role: "menuitem",
          name: "Audit export",
          cursor: "pointer",
        }),
        node({
          id: 12,
          parentId: 11,
          tag: "span",
          role: "generic",
          text: "Audit export",
          cursor: "pointer",
        }),
        node({
          id: 13,
          parentId: 10,
          backendNodeId: 113,
          tag: "li",
          role: "menuitem",
          name: "Report history CSV archive",
          cursor: "pointer",
        }),
        node({
          id: 14,
          parentId: 13,
          tag: "span",
          role: "generic",
          text: "Report history",
          cursor: "pointer",
        }),
        node({
          id: 15,
          parentId: 13,
          backendNodeId: 115,
          tag: "li",
          role: "menuitem",
          name: "CSV archive",
          cursor: "pointer",
        }),
      ]);

      const full = renderVom(expandedScene);
      expect(full.text.split("\n")).toEqual([
        "@vom 1",
        "@view 1280x720",
        "@layers 1 focus=L1",
        "L1 page",
        '  @e1 menuitem "Overview"',
        '  @e2 menuitem "Workspace"',
        '  @e3 menuitem "Members"',
        '  @e4 menuitem "Advanced Audit export Report history"',
        '    @e5 menuitem "Audit export"',
        '    @e6 menuitem "Report history CSV archive"',
        '      @e7 menuitem "CSV archive"',
      ]);
      expect(coreRefs(full.refs)).toEqual([
        { ref: "e1", backendNodeId: 102 },
        { ref: "e2", backendNodeId: 103 },
        { ref: "e3", backendNodeId: 105 },
        { ref: "e4", backendNodeId: 106 },
        { ref: "e5", backendNodeId: 111 },
        { ref: "e6", backendNodeId: 113 },
        { ref: "e7", backendNodeId: 115 },
      ]);

      const prepared = prepareObservationRender(expandedScene);
      const obsRows = Array.from({ [Symbol.iterator]: () => prepared.rows });
      expect([...prepared.headers, ...obsRows.map((row) => row.text)].join("\n")).toBe(full.text);
      expect(obsRows.filter((row) => row.ref).map((row) => [row.ref!.ref, row.ref!.name])).toEqual([
        ["e1", "Overview"],
        ["e2", "Workspace"],
        ["e3", "Members"],
        ["e4", "Advanced Audit export Report history"],
        ["e5", "Audit export"],
        ["e6", "Report history CSV archive"],
        ["e7", "CSV archive"],
      ]);

      // Isomorphic siblings: custom ARIA combobox / named button keep nested interactive refs,
      // whereas native single-select <select> keeps options folded inline without child @eN rows.
      const siblings = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 201,
            tag: "div",
            role: "combobox",
            name: "Filter status",
            attrs: { "aria-expanded": "true" },
          }),
          node({ id: 2, parentId: 1, tag: "span", role: "StaticText", name: "Filter status" }),
          node({ id: 3, parentId: 1, tag: "div", role: "listbox", referenceable: false }),
          node({
            id: 4,
            parentId: 3,
            backendNodeId: 204,
            tag: "div",
            role: "option",
            name: "Active",
          }),
          node({
            id: 40,
            parentId: 4,
            tag: "i",
            role: "img",
            name: "check-badge",
          }),
          node({
            id: 41,
            parentId: 4,
            tag: "span",
            role: "StaticText",
            name: "Default filter",
          }),
          node({
            id: 5,
            parentId: 3,
            backendNodeId: 205,
            tag: "div",
            role: "option",
            name: "Archived",
          }),
          node({
            id: 6,
            backendNodeId: 206,
            tag: "select",
            role: "combobox",
            name: "Region",
            value: "cn",
          }),
          node({
            id: 7,
            parentId: 6,
            backendNodeId: 207,
            tag: "option",
            role: "option",
            name: "China",
            attrs: { value: "cn", selected: "" },
          }),
          node({
            id: 8,
            parentId: 6,
            backendNodeId: 208,
            tag: "option",
            role: "option",
            name: "US",
            attrs: { value: "us" },
          }),
          node({ id: 9, backendNodeId: 209, tag: "div", role: "button", name: "Order #88 Remove" }),
          node({ id: 10, parentId: 9, tag: "span", role: "StaticText", name: "Order #88" }),
          node({
            id: 11,
            parentId: 9,
            backendNodeId: 211,
            tag: "button",
            role: "button",
            name: "Remove",
          }),
          // React 18 root event-delegated custom dropdown: clickable is false on items,
          // trigger has cursor: pointer + inline skin, popup crosses position: absolute.
          node({
            id: 12,
            backendNodeId: 212,
            tag: "div",
            role: "combobox",
            name: "报表类型",
            cursor: "pointer",
            attrs: { "aria-expanded": "true" },
          }),
          node({
            id: 13,
            parentId: 12,
            tag: "span",
            role: "generic",
            text: "全部报表",
            cursor: "pointer",
          }),
          node({
            id: 14,
            parentId: 12,
            tag: "div",
            role: "generic",
            position: "absolute",
            cursor: "default",
          }),
          node({
            id: 15,
            parentId: 14,
            backendNodeId: 215,
            tag: "div",
            role: "generic",
            text: "导出报表",
            cursor: "pointer",
          }),
          node({
            id: 16,
            parentId: 14,
            backendNodeId: 216,
            tag: "div",
            role: "generic",
            text: "历史记录",
            cursor: "pointer",
          }),
        ]),
      );
      expect(siblings.text.split("\n")).toEqual([
        "@vom 1",
        "@view 1280x720",
        "@layers 1 focus=L1",
        "L1 page",
        '  @e1 combobox "Filter status" [custom-dropdown: expanded]',
        '    @e2 option "Active"',
        '    @e3 option "Archived"',
        '  @e4 combobox "Region" ="cn" [options: cn="China"* | us="US"]',
        '  @e5 button "Order #88 Remove"',
        '    @e6 button "Remove"',
        '  @e7 combobox "报表类型" [custom-dropdown: expanded]',
        '    @e8 button "导出报表"',
        '    @e9 button "历史记录"',
      ]);

      // Deeply nested cursor: pointer wrappers under a semantic control stay O(N).
      const deepCount = 10_000;
      const deepNodes = [
        node({
          id: 1,
          backendNodeId: 301,
          tag: "div",
          role: "combobox",
          name: "Deep picker",
          cursor: "pointer",
          attrs: { "aria-expanded": "true" },
        }),
      ];
      for (let i = 0; i < deepCount; i += 1) {
        deepNodes.push(
          node({
            id: i + 2,
            parentId: i + 1,
            tag: "div",
            role: "generic",
            cursor: "pointer",
            ...(i === 0 ? { position: "absolute" } : {}),
          }),
        );
      }
      deepNodes.push(
        node({
          id: deepCount + 2,
          parentId: deepCount + 1,
          backendNodeId: 399,
          tag: "div",
          role: "generic",
          text: "Deep delegated option",
          cursor: "pointer",
        }),
      );
      const t0 = performance.now();
      const deepOut = renderVom(scene(deepNodes));
      expect(performance.now() - t0).toBeLessThan(1_000);
      expect(coreRefs(deepOut.refs)).toEqual([
        { ref: "e1", backendNodeId: 301 },
        { ref: "e2", backendNodeId: 399 },
      ]);
    });

    it("budgets the L2 occlusion footer line in renderDoubleLayer, preserves generic Chinese headings, and renders popup tags without duplication", () => {
      // 1. Two-layer modal scene: maxTokens budget includes the `L2 page — occluded by L1` footer.
      const modalNodes: VomNode[] = [
        node({ id: 1, tag: "main", role: "main", rect: { x: 0, y: 0, w: 1280, h: 720 } }),
        ...Array.from({ length: 12 }, (_, idx) =>
          node({
            id: 10 + idx,
            parentId: 1,
            backendNodeId: 100 + idx,
            tag: "button",
            role: "button",
            name: `Background action item ${idx + 1}`,
            rect: { x: 10, y: idx * 40, w: 200, h: 32 },
          }),
        ),
        node({
          id: 50,
          tag: "div",
          role: "dialog",
          name: "Confirm action",
          modal: true,
          position: "fixed",
          paintOrder: 10,
          rect: { x: 200, y: 100, w: 600, h: 400 },
        }),
        ...Array.from({ length: 8 }, (_, idx) =>
          node({
            id: 60 + idx,
            parentId: 50,
            backendNodeId: 200 + idx,
            tag: "button",
            role: "button",
            name: `Modal option button ${idx + 1} with detailed description`,
            paintOrder: 10,
            rect: { x: 220, y: 120 + idx * 36, w: 300, h: 30 },
          }),
        ),
      ];
      for (const budget of [45, 65, 90, 120]) {
        const out = renderVom(scene(modalNodes), { maxTokens: budget });
        // Estimate matches render.ts estimateVomTokens (~chars / 3.5 per line); ensure L2 footer never pushes output unboundedly past budget.
        const bodyLines = out.text.split("\n").filter((line) => !line.startsWith("[truncated:"));
        const approxTokens = bodyLines.reduce(
          (sum, line) => sum + Math.max(1, Math.ceil((line.length + 1) / 3.5)),
          0,
        );
        expect(approxTokens).toBeLessThanOrEqual(budget);
      }

      // 2. Generic Chinese headings ("欢迎", "联系方式") are preserved as section context rather than suppressed by benchmark filters.
      const headingScene = scene([
        node({ id: 1, tag: "section", role: "region" }),
        node({ id: 2, parentId: 1, tag: "h2", role: "heading", name: "欢迎" }),
        node({
          id: 3,
          parentId: 1,
          backendNodeId: 11,
          tag: "button",
          role: "button",
          name: "详情",
        }),
        node({ id: 4, tag: "section", role: "region" }),
        node({ id: 5, parentId: 4, tag: "h2", role: "heading", name: "联系方式" }),
        node({
          id: 6,
          parentId: 4,
          backendNodeId: 12,
          tag: "button",
          role: "button",
          name: "详情",
        }),
      ]);
      const headingOut = renderVom(headingScene);
      expect(headingOut.text).toContain("[ctx: 欢迎]");
      expect(headingOut.text).toContain("[ctx: 联系方式]");

      // 3. Popup state tags: custom combobox gets `[custom-dropdown: expanded]` without `[expanded]` inside quotes;
      //    popup buttons/menuitems emit post-quote `[expanded]` / `[has-submenu]`.
      const popupOut = renderVom(
        scene([
          node({
            id: 1,
            backendNodeId: 21,
            tag: "div",
            role: "combobox",
            name: "Filter",
            expanded: true,
            hasPopup: "listbox",
            attrs: { "aria-expanded": "true", "aria-haspopup": "listbox" },
          }),
          node({
            id: 2,
            backendNodeId: 22,
            tag: "button",
            role: "button",
            name: "Products",
            expanded: true,
            hasPopup: "menu",
          }),
          node({
            id: 3,
            backendNodeId: 23,
            tag: "div",
            role: "menuitem",
            name: "Export",
            expanded: false,
            hasPopup: "menu",
          }),
        ]),
      );
      expect(popupOut.text).toContain('@e1 combobox "Filter" [custom-dropdown: expanded]');
      expect(popupOut.text).not.toContain('"Filter [expanded]"');
      expect(popupOut.text).toContain('@e2 button "Products" [expanded]');
      expect(popupOut.text).toContain('@e3 menuitem "Export" [has-submenu]');
    });

    it("suppresses redundant derived container names, preserves canonical heading/[ctx:], collapses echoing LabelText, and prunes empty passive shells", () => {
      const longTitle =
        "SONGMICS 10-Tier Shoe Rack 40-50 Pairs Metal Storage Organizer Shelf Stand Black";
      const out = renderVom(
        scene([
          node({ id: 1, role: "RootWebArea", name: "Shop" }),
          node({
            id: 2,
            parentId: 1,
            role: "main",
            tag: "main",
            name: `Search Results ${longTitle} $39.99 Email`,
          }),
          node({ id: 3, parentId: 2, role: "heading", tag: "h1", name: "Search Results" }),
          node({
            id: 4,
            parentId: 2,
            role: "list",
            tag: "ul",
            name: `${longTitle} $39.99 Compact Shoe Rack $19.99`,
          }),
          node({
            id: 5,
            parentId: 4,
            role: "listitem",
            tag: "li",
            name: `${longTitle} $39.99`,
          }),
          node({
            id: 50,
            parentId: 5,
            role: "article",
            tag: "article",
            name: `${longTitle} $39.99`,
          }),
          node({ id: 6, parentId: 50, role: "heading", tag: "h3", name: longTitle }),
          node({ id: 60, parentId: 6, role: "link", tag: "a", name: longTitle }),
          node({ id: 7, parentId: 50, role: "StaticText", tag: "#text", name: "$39.99" }),
          node({ id: 8, parentId: 50, role: "button", tag: "button", name: "Add to Cart" }),
          node({
            id: 9,
            parentId: 4,
            role: "listitem",
            tag: "li",
            name: "Compact Shoe Rack $19.99",
          }),
          node({ id: 10, parentId: 9, role: "link", tag: "a", name: "Compact Shoe Rack" }),
          node({ id: 11, parentId: 9, role: "StaticText", tag: "#text", name: "$19.99" }),
          node({ id: 12, parentId: 9, role: "button", tag: "button", name: "Add to Cart" }),
          // Explicit aria-label on a container must still be preserved.
          node({
            id: 13,
            parentId: 2,
            role: "navigation",
            tag: "nav",
            name: "Pagination",
            attrs: { "aria-label": "Pagination" },
          }),
          node({ id: 14, parentId: 13, role: "link", tag: "a", name: "Next" }),
          // Redundant LabelText wrapping an input with identical name collapses.
          node({ id: 15, parentId: 2, role: "form", tag: "form", name: "Email" }),
          node({ id: 16, parentId: 15, role: "LabelText", tag: "label", name: "Email" }),
          node({ id: 17, parentId: 16, role: "textbox", tag: "input", name: "Email" }),
          // Empty passive paragraph is pruned; empty status is preserved.
          node({ id: 18, parentId: 2, role: "paragraph", tag: "p" }),
          node({ id: 19, parentId: 2, role: "status", tag: "div" }),
          // Single-echo listitem keeps 1-line compact form.
          node({ id: 20, parentId: 4, role: "listitem", tag: "li", name: "Free shipping" }),
          node({ id: 21, parentId: 20, role: "StaticText", tag: "#text", name: "Free shipping" }),
        ]),
      );

      expect(out.text).toContain("    main\n");
      expect(out.text).not.toContain(`main "Search Results`);
      expect(out.text).toContain("      list\n");
      expect(out.text).toContain("        listitem\n");
      expect(out.text).toContain('        listitem "Free shipping"\n');
      expect(out.text).toContain('      navigation "Pagination"\n');
      expect(out.text).toContain("      form\n");
      expect(out.text).not.toContain('LabelText "Email"');
      expect(out.text).toContain('        @e6 textbox "Email" [empty]\n');
      expect(out.text).not.toContain("\n      paragraph\n");
      expect(out.text).toContain("\n      status");

      expect(out.text).toContain(`          heading "${longTitle}"\n`);

      const firstAdd = out.text
        .split("\n")
        .find((line) => line.includes('button "Add to Cart"') && line.includes("SONGMICS"));
      expect(firstAdd).toBeDefined();
      const ctxMatch = /\[ctx: ([^\]]+)\]/.exec(firstAdd!);
      expect(ctxMatch).not.toBeNull();
      expect(ctxMatch![1]).toBe("SONGMICS 10-Tier Shoe Rack 40-50 Pairs Metal…");
      expect([...ctxMatch![1]].length).toBeLessThanOrEqual(49);
    });

    it("skips decorative ListMarker, collapses single-ref nav listitems, suppresses out-of-order/truncated derived names, and folds unnamed select options", () => {
      const filler = Array.from({ length: 12 }, (_, i) => `Rating: ${70 + i}% $${19 + i}.99`).join(
        " ",
      );
      const truncatedMainName = `Catalog ${filler}`.slice(0, 240);
      const out = renderVom(
        scene([
          node({ id: 1, role: "RootWebArea", tag: "#document", name: "Catalog" }),
          node({
            id: 2,
            parentId: 1,
            role: "navigation",
            tag: "nav",
            name: "Categories",
            attrs: { "aria-label": "Categories" },
          }),
          node({ id: 3, parentId: 2, role: "list", tag: "ul" }),
          node({ id: 4, parentId: 3, role: "listitem", tag: "li" }),
          node({ id: 5, parentId: 4, role: "ListMarker", tag: "::marker", name: "•" }),
          node({ id: 6, parentId: 4, role: "link", tag: "a", name: "Home & Kitchen" }),
          node({ id: 7, parentId: 1, role: "main", tag: "main", name: truncatedMainName }),
          node({ id: 8, parentId: 7, role: "heading", tag: "h1", name: "Catalog" }),
          node({ id: 9, parentId: 7, role: "list", tag: "ol", name: filler.slice(0, 240) }),
          ...Array.from({ length: 12 }, (_, i) => {
            const base = 100 + i * 10;
            return [
              node({
                id: base,
                parentId: 9,
                role: "listitem",
                tag: "li",
                name: `Rating: ${70 + i}% $${19 + i}.99`,
              }),
              node({
                id: base + 1,
                parentId: base,
                role: "ListMarker",
                tag: "::marker",
                name: `${i + 1}.`,
              }),
              // Emit percentage before "Rating:" to mimic Chrome's reordered children.
              node({
                id: base + 2,
                parentId: base,
                role: "StaticText",
                tag: "#text",
                name: `${70 + i}%`,
              }),
              node({
                id: base + 3,
                parentId: base,
                role: "StaticText",
                tag: "#text",
                name: "Rating:",
              }),
              node({
                id: base + 4,
                parentId: base,
                role: "StaticText",
                tag: "#text",
                name: `$${19 + i}.99`,
              }),
              node({
                id: base + 5,
                parentId: base,
                role: "button",
                tag: "button",
                name: `Buy ${i}`,
              }),
            ];
          }).flat(),
          // Unnamed native <select> combobox folds <option> children into [options: ...],
          // while a native multi-select listbox retains its option children.
          node({ id: 500, parentId: 7, role: "combobox", tag: "select", value: "price" }),
          node({
            id: 501,
            parentId: 500,
            role: "option",
            tag: "option",
            name: "Relevance",
            attrs: { value: "rel" },
          }),
          node({
            id: 502,
            parentId: 500,
            role: "option",
            tag: "option",
            name: "Price",
            attrs: { value: "price", selected: "" },
          }),
          node({ id: 510, parentId: 7, role: "listbox", tag: "select", name: "Tags" }),
          node({
            id: 511,
            parentId: 510,
            role: "option",
            tag: "option",
            name: "Metal",
            attrs: { value: "metal" },
          }),
        ]),
      );

      expect(out.text).not.toContain("ListMarker");
      expect(out.text).toContain('      list\n        @e1 link "Home & Kitchen"\n');
      expect(out.text).toContain("    main\n");
      expect(out.text).not.toContain('main "Catalog');
      expect(out.text).toContain("      list\n        listitem\n");
      expect(out.text).not.toContain('listitem "Rating:');
      expect(out.text).toContain('combobox ="price" [options: rel="Relevance" | price="Price"*]');
      expect(out.text).not.toContain('option "Relevance"');
      expect(out.text).not.toContain('option "Price"');
      expect(out.text).toContain('option "Metal"');
    });

    it("prunes positioned inline control skins, strips PUA icon glyphs without mutating form values, suppresses large landmark derived names, and prunes empty alerts", () => {
      const filler = Array.from({ length: 14 }, (_, i) => `Product ${i + 1} $${20 + i}.99`).join(
        " ",
      );
      const longMainName = `Shoes Sort By ${filler}`.slice(0, 240);
      const out = renderVom(
        scene([
          node({ id: 1, role: "RootWebArea", tag: "#document", name: "Catalog" }),
          // Empty live-region alert placeholder is pruned; non-empty alert is preserved.
          node({ id: 2, parentId: 1, role: "alert", tag: "div" }),
          node({ id: 3, parentId: 1, role: "alert", tag: "div", name: "Checkout notice" }),
          // Large unlabeled <main> with bound field caption and 240-char derived name.
          node({ id: 4, parentId: 1, role: "main", tag: "main", name: longMainName }),
          node({ id: 5, parentId: 4, role: "heading", tag: "h1", name: "Shoes" }),
          node({ id: 6, parentId: 4, role: "StaticText", tag: "#text", name: "Sort By" }),
          node({
            id: 7,
            parentId: 4,
            backendNodeId: 107,
            role: "combobox",
            tag: "select",
            value: "price",
          }),
          // PUA icon-font noise: standalone StaticText dropped, display name stripped,
          // LayoutTable stripped, [ctx:] ignores PUA-only sibling, form value/placeholder intact.
          node({ id: 8, parentId: 4, role: "StaticText", tag: "#text", name: "\uE608" }),
          node({
            id: 9,
            parentId: 4,
            role: "LayoutTable",
            tag: "div",
            name: "\uE605\uE605\uE605 \u{F0001} 20%",
          }),
          node({
            id: 10,
            parentId: 4,
            backendNodeId: 110,
            role: "button",
            tag: "button",
            name: "\uE615 Search",
          }),
          node({
            id: 11,
            parentId: 4,
            backendNodeId: 111,
            role: "textbox",
            tag: "input",
            name: "\uE615 Filter",
            placeholder: "Keep \uE615 placeholder",
            value: "Keep \uE609 value",
          }),
          // Duplicate buttons with a PUA-only sibling before the real label.
          node({ id: 12, parentId: 4, role: "article", tag: "article" }),
          node({ id: 13, parentId: 12, role: "StaticText", tag: "#text", name: "\uE608" }),
          node({ id: 14, parentId: 12, role: "StaticText", tag: "#text", name: "Trail Runner" }),
          node({
            id: 15,
            parentId: 12,
            backendNodeId: 115,
            role: "button",
            tag: "button",
            name: "Compare",
          }),
          node({ id: 16, parentId: 4, role: "article", tag: "article" }),
          node({ id: 17, parentId: 16, role: "StaticText", tag: "#text", name: "Road Runner" }),
          node({
            id: 18,
            parentId: 16,
            backendNodeId: 118,
            role: "button",
            tag: "button",
            name: "Compare",
          }),
          // Link with position:absolute .sr-only span, nested inline spans, and 1x1 hidden div:
          // none of them may leak duplicate @eN button refs inside the link.
          node({
            id: 20,
            parentId: 4,
            backendNodeId: 120,
            role: "link",
            tag: "a",
            name: "Add to Wish List",
            cursor: "pointer",
            clickable: true,
          }),
          node({
            id: 21,
            parentId: 20,
            backendNodeId: 121,
            tag: "span",
            role: "generic",
            text: "Add to Wish List",
            position: "absolute",
            cursor: "pointer",
            clickable: true,
            rect: { x: 0, y: 0, w: 1, h: 1 },
          }),
          node({
            id: 22,
            parentId: 21,
            backendNodeId: 122,
            tag: "span",
            role: "generic",
            text: "item",
            cursor: "pointer",
            clickable: true,
          }),
          node({
            id: 23,
            parentId: 20,
            backendNodeId: 123,
            tag: "div",
            role: "generic",
            text: "SR hidden div",
            position: "absolute",
            cursor: "pointer",
            clickable: true,
            rect: { x: 0, y: 0, w: 1, h: 1 },
          }),
          // Visible positioned <span> with explicit title/handler inside a link stays independent.
          node({
            id: 24,
            parentId: 20,
            backendNodeId: 124,
            tag: "span",
            role: "generic",
            attrs: { title: "Favorite" },
            position: "absolute",
            cursor: "pointer",
            clickable: true,
            rect: { x: 180, y: 8, w: 28, h: 28 },
          }),
          // Standalone icon-only clickable <i> preserves an unnamed button ref without PUA noise;
          // an icon-only <i> inside a named clickable wrapper does not clobber its parent.
          node({
            id: 25,
            parentId: 4,
            backendNodeId: 125,
            tag: "i",
            role: "generic",
            text: "\uE615",
            clickable: true,
            cursor: "pointer",
            rect: { x: 220, y: 8, w: 24, h: 24 },
          }),
          node({
            id: 26,
            parentId: 4,
            backendNodeId: 126,
            tag: "div",
            role: "generic",
            name: "Quick Search",
            clickable: true,
            cursor: "pointer",
            rect: { x: 250, y: 8, w: 100, h: 28 },
          }),
          node({
            id: 27,
            parentId: 26,
            backendNodeId: 127,
            tag: "i",
            role: "generic",
            text: "\uE615",
            clickable: true,
            cursor: "pointer",
            rect: { x: 254, y: 12, w: 16, h: 16 },
          }),
          // Real positioned popup inside a button/combobox (non-skin div or explicit role menu) stays intact.
          node({
            id: 30,
            parentId: 4,
            backendNodeId: 130,
            role: "button",
            tag: "div",
            name: "Actions",
            cursor: "pointer",
          }),
          node({
            id: 31,
            parentId: 30,
            tag: "span",
            role: "menu",
            attrs: { role: "menu" },
            position: "absolute",
            rect: { x: 10, y: 40, w: 160, h: 80 },
          }),
          node({
            id: 32,
            parentId: 31,
            backendNodeId: 132,
            tag: "div",
            role: "generic",
            text: "Export CSV",
            cursor: "pointer",
            rect: { x: 12, y: 44, w: 150, h: 28 },
          }),
        ]),
      );

      expect(out.text).toContain("    main\n");
      expect(out.text).not.toContain('main "Shoes');
      expect(out.text).not.toContain("\n    alert\n");
      expect(out.text).toContain('    alert "Checkout notice"\n');
      expect(out.text).not.toContain('StaticText "\\u');
      expect(out.text).not.toContain("\uE608");
      expect(out.text).not.toContain("\uE605");
      expect(out.text).not.toContain("\u{F0001}");
      expect(out.text).toContain('LayoutTable "20%"');
      expect(out.text).toContain('button "Search"');
      expect(out.text).toContain(
        'textbox "Filter" [filled] placeholder="Keep \uE615 placeholder" ="Keep \uE609 value"',
      );
      expect(out.text).toContain('button "Compare" [ctx: Trail Runner]');
      expect(out.text).toContain('button "Compare" [ctx: Road Runner]');
      expect(out.text).toContain('link "Add to Wish List"');
      expect(out.refs.map((r) => r.backendNodeId)).not.toContain(121);
      expect(out.refs.map((r) => r.backendNodeId)).not.toContain(122);
      expect(out.refs.map((r) => r.backendNodeId)).not.toContain(123);
      expect(out.text).toContain('button "Favorite"');
      expect(out.refs.map((r) => r.backendNodeId)).toContain(124);
      expect(out.refs.map((r) => r.backendNodeId)).toContain(125);
      expect(out.text).toContain('button "Quick Search"');
      expect(out.refs.map((r) => r.backendNodeId)).toContain(126);
      expect(out.refs.map((r) => r.backendNodeId)).not.toContain(127);
      expect(out.text).toContain('button "Export CSV"');
      expect(out.refs.map((r) => r.backendNodeId)).toContain(132);
    });

    it("prunes row-inherited fake button recoveries on passive table data cells and caps [ctx: ...] on Magento-style tables and Reddit comment threads", () => {
      // 1. Magento Admin orders table: row has click handler / pointer cursor, so CDP marks
      //    every passive <td> and inner <div> clickable. Keep one row-opening cell alongside
      //    explicit controls. The other passive cells stay lightweight `cell`s, and
      //    [ctx: ...] uses concise order IDs instead of copying the entire 180-char row.
      const orderRows = [
        {
          id: "000000245",
          customer: "Jane Doe",
          total: "$37.50",
          status: "Canceled",
          email: "jane.doe@hotmail.com",
        },
        {
          id: "000000246",
          customer: "John Smith",
          total: "$128.00",
          status: "Complete",
          email: "john.smith@example.com",
        },
      ];
      const tableNodes: RawNode[] = [
        node({ id: 1, role: "RootWebArea", tag: "#document", name: "Orders / Magento Admin" }),
        node({ id: 2, parentId: 1, role: "main", tag: "main" }),
        node({ id: 3, parentId: 2, role: "table", tag: "table" }),
      ];
      orderRows.forEach((order, idx) => {
        const base = 100 + idx * 30;
        const fullRow = `${order.id} Main Website Main Website Store Default Store View May 2, 2022 11:12:27 AM ${order.customer} ${order.customer} ${order.total} ${order.total} ${order.status} ${order.email}`;
        tableNodes.push(
          node({
            id: base,
            parentId: 3,
            backendNodeId: base,
            role: "row",
            tag: "tr",
            name: fullRow,
            rowAnchor: order.id,
            hasNativeDescendant: true,
            clickable: true,
            cursor: "pointer",
          }),
          // Explicit checkbox cell (uses rowAnchor on control, matching Chrome semantic-graph resolve)
          node({ id: base + 1, parentId: base, role: "cell", tag: "td" }),
          node({
            id: base + 2,
            parentId: base + 1,
            backendNodeId: base + 2,
            role: "checkbox",
            tag: "input",
            name: "Select",
            rowAnchor: order.id,
            domAncestorIds: [base + 1, base, 3],
            attrs: { type: "checkbox" },
          }),
          // Passive data cells with row-inherited clickable + pointer cursor
          node({
            id: base + 3,
            parentId: base,
            backendNodeId: base + 3,
            role: "cell",
            tag: "td",
            name: order.id,
            text: order.id,
            clickable: true,
            cursor: "pointer",
          }),
          node({
            id: base + 4,
            parentId: base,
            backendNodeId: base + 4,
            role: "cell",
            tag: "td",
            name: "Main Website Main Website Store Default Store View",
            clickable: true,
            cursor: "pointer",
          }),
          node({
            id: base + 5,
            parentId: base + 4,
            backendNodeId: base + 5,
            role: "generic",
            tag: "div",
            text: "Main Website Main Website Store Default Store View",
            clickable: true,
            cursor: "pointer",
          }),
          node({
            id: base + 6,
            parentId: base,
            backendNodeId: base + 6,
            role: "cell",
            tag: "td",
            name: order.customer,
            text: order.customer,
            clickable: true,
            cursor: "pointer",
          }),
          node({
            id: base + 7,
            parentId: base,
            backendNodeId: base + 7,
            role: "cell",
            tag: "td",
            name: order.status,
            text: order.status,
            clickable: true,
            cursor: "pointer",
          }),
          node({
            id: base + 8,
            parentId: base,
            backendNodeId: base + 8,
            role: "cell",
            tag: "td",
            name: order.email,
            text: order.email,
            clickable: true,
            cursor: "pointer",
          }),
          // Explicit interactive cell with onclick MUST remain a button
          node({
            id: base + 9,
            parentId: base,
            backendNodeId: base + 9,
            role: "cell",
            tag: "td",
            name: "Quick Note",
            text: "Quick Note",
            clickable: true,
            cursor: "pointer",
            domAncestorIds: [base, 3],
            attrs: { onclick: "openNote()" },
          }),
          // Explicit View action link (without rowAnchor, proving DOM-ancestor row summary extracts order ID)
          node({ id: base + 10, parentId: base, role: "cell", tag: "td" }),
          node({
            id: base + 11,
            parentId: base + 10,
            backendNodeId: base + 11,
            role: "link",
            tag: "a",
            name: "View",
            domAncestorIds: [base + 10, base, 3],
            attrs: { href: `/sales/order/view/order_id/${order.id}` },
          }),
        );
      });

      // Clickable-only row (no explicit links/buttons): collapses N cell buttons into 1 ref on the row
      tableNodes.push(
        node({
          id: 300,
          parentId: 3,
          backendNodeId: 300,
          role: "row",
          tag: "tr",
          name: "ORD-9001 Alice $50.00 Open",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 301,
          parentId: 300,
          backendNodeId: 301,
          role: "cell",
          tag: "td",
          name: "ORD-9001",
          text: "ORD-9001",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 302,
          parentId: 300,
          backendNodeId: 302,
          role: "cell",
          tag: "td",
          name: "Alice",
          text: "Alice",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 303,
          parentId: 300,
          backendNodeId: 303,
          role: "cell",
          tag: "td",
          name: "$50.00",
          text: "$50.00",
          clickable: true,
          cursor: "pointer",
        }),
      );

      // Non-clickable row with 1 standalone clickable cell MUST keep its button ref
      tableNodes.push(
        node({ id: 400, parentId: 3, role: "row", tag: "tr", name: "ORD-9002 Bob Expand" }),
        node({
          id: 401,
          parentId: 400,
          role: "cell",
          tag: "td",
          name: "ORD-9002",
          text: "ORD-9002",
        }),
        node({
          id: 402,
          parentId: 400,
          backendNodeId: 402,
          role: "cell",
          tag: "td",
          name: "Expand",
          text: "Expand",
          clickable: true,
          cursor: "pointer",
        }),
      );

      // Calendar-style row of 3 independently clickable cells with NO row click signal
      // MUST preserve all 3 cell refs so individual days remain selectable.
      tableNodes.push(
        node({ id: 500, parentId: 3, role: "row", tag: "tr", name: "14 15 16" }),
        node({
          id: 501,
          parentId: 500,
          backendNodeId: 501,
          role: "cell",
          tag: "td",
          name: "14",
          text: "14",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 502,
          parentId: 500,
          backendNodeId: 502,
          role: "cell",
          tag: "td",
          name: "15",
          text: "15",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 503,
          parentId: 500,
          backendNodeId: 503,
          role: "cell",
          tag: "td",
          name: "16",
          text: "16",
          clickable: true,
          cursor: "pointer",
        }),
      );

      // Clickable row with a selection checkbox and NO link/button: native-descendant guard
      // blocks row recovery, so pruning must keep the checkbox AND 1 representative data cell
      // ref to open the record (while pruning the remaining duplicate data cells).
      tableNodes.push(
        node({
          id: 600,
          parentId: 3,
          backendNodeId: 600,
          role: "row",
          tag: "tr",
          name: "Select Subject Line Sender Yesterday",
          clickable: true,
          cursor: "pointer",
          hasNativeDescendant: true,
        }),
        node({ id: 601, parentId: 600, role: "cell", tag: "td" }),
        node({
          id: 602,
          parentId: 601,
          backendNodeId: 602,
          role: "checkbox",
          tag: "input",
          name: "Select",
          attrs: { type: "checkbox" },
        }),
        node({
          id: 603,
          parentId: 600,
          backendNodeId: 603,
          role: "cell",
          tag: "td",
          name: "Subject Line",
          text: "Subject Line",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 604,
          parentId: 600,
          backendNodeId: 604,
          role: "cell",
          tag: "td",
          name: "Sender",
          text: "Sender",
          clickable: true,
          cursor: "pointer",
        }),
        node({
          id: 605,
          parentId: 600,
          backendNodeId: 605,
          role: "cell",
          tag: "td",
          name: "Yesterday",
          text: "Yesterday",
          clickable: true,
          cursor: "pointer",
        }),
      );

      const tableOut = renderVom(scene(tableNodes));
      // The extension recovers once before projecting the graph and again during rendering.
      expect(renderVom(scene(applyVomInteractionRecovery(tableNodes))).text).toBe(tableOut.text);
      // Keep one row-opening cell even when other actions are present.
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(103);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(104);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(105);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(106);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(107);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(108);
      // Explicit controls (checkbox, View link, explicit onclick cell) stay interactive
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(102);
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(109);
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(111);
      // Clickable-only row collapses to 1 ref on the row itself, not 3 cell buttons
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(300);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(301);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(302);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(303);
      // Single clickable cell in non-clickable row stays clickable
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(402);
      // Calendar-style row keeps all 3 independently clickable cells
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(501);
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(502);
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(503);
      // Clickable row with checkbox + no link keeps checkbox + 1 representative data cell ref
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(602);
      expect(tableOut.refs.map((r) => r.backendNodeId)).toContain(603);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(604);
      expect(tableOut.refs.map((r) => r.backendNodeId)).not.toContain(605);
      // Disambiguation [ctx: ...] keeps concise numeric order IDs, never copying the 180-char row
      expect(tableOut.text).toContain('link "View" [ctx: 000000245]');
      expect(tableOut.text).toContain('link "View" [ctx: 000000246]');
      expect(tableOut.text).not.toContain("[ctx: 000000245 Main Website");

      // 2. Reddit-style long comment thread: duplicate "Hide −" checkboxes must extract a concise
      //    author/meta header instead of duplicating the entire 250-char comment body in [ctx: ...].
      const longBody1 =
        "Yes! This is particularly problematic with audiobooks. My partner reads them exclusively and even with the library, has not been able to successfully avoid Audible. A ton of audiobooks are exclusive.";
      const longBody2 =
        "Totally agree, and Libby waitlists for popular sci-fi titles can stretch to four months unless your city library consortium purchases additional digital copies.";
      const redditOut = renderVom(
        scene([
          node({ id: 1, role: "RootWebArea", tag: "#document", name: "Forum Thread" }),
          node({ id: 2, parentId: 1, role: "main", tag: "main" }),
          node({
            id: 10,
            parentId: 2,
            role: "article",
            tag: "article",
            name: `alice_reader wrote 4 years ago Hide − ${longBody1}`,
          }),
          node({
            id: 11,
            parentId: 10,
            role: "StaticText",
            tag: "header",
            name: "alice_reader wrote 4 years ago",
          }),
          node({
            id: 12,
            parentId: 10,
            backendNodeId: 212,
            role: "checkbox",
            tag: "input",
            name: "Hide −",
            checked: true,
            attrs: { type: "checkbox" },
          }),
          node({ id: 13, parentId: 10, role: "paragraph", tag: "p", name: longBody1 }),
          node({
            id: 20,
            parentId: 2,
            role: "article",
            tag: "article",
            name: `bob_listener wrote 3 years ago Hide − ${longBody2}`,
          }),
          node({
            id: 21,
            parentId: 20,
            role: "StaticText",
            tag: "header",
            name: "bob_listener wrote 3 years ago",
          }),
          node({
            id: 22,
            parentId: 20,
            backendNodeId: 222,
            role: "checkbox",
            tag: "input",
            name: "Hide −",
            checked: true,
            attrs: { type: "checkbox" },
          }),
          node({ id: 23, parentId: 20, role: "paragraph", tag: "p", name: longBody2 }),
        ]),
      );
      expect(redditOut.text).toContain(
        'checkbox "Hide −" [ctx: alice_reader wrote 4 years ago] [checked]',
      );
      expect(redditOut.text).toContain(
        'checkbox "Hide −" [ctx: bob_listener wrote 3 years ago] [checked]',
      );
      for (const line of redditOut.text.split("\n")) {
        const m = /\[ctx: ([^\]]+)\]/.exec(line);
        if (m) {
          expect([...m[1]].length).toBeLessThanOrEqual(49);
        }
      }
    });
  });
});

describe("delegated popover actions", () => {
  const render = (
    popup: boolean,
    keyboard: boolean,
    disabled = false,
    layer: Partial<VomNode> = {},
  ) =>
    renderVom(
      scene([
        node({ id: 1, tag: "div", attrs: popup ? { popover: "manual" } : {}, ...layer }),
        node({ id: 2, parentId: 1, tag: "ul", role: "list", clickable: true, name: "Price Stock" }),
        ...["Price", "Stock"].map((name, i) =>
          node({
            id: 3 + i,
            rect: { x: 0, y: i * 32, w: 140, h: 30 },
            parentId: 2,
            tag: "li",
            role: "listitem",
            ...(i === 0 ? { name } : { text: name }),
            attrs: keyboard ? { tabindex: i === 0 ? "-1" : "0" } : {},
            disabled: i === 1 && disabled,
          }),
        ),
      ]),
    );
  it("keeps plain lists and passive text out of popup action recovery", () => {
    for (const result of [render(false, true), render(true, false)]) {
      expect(result.text).not.toMatch(/@e\d+ button "Price"/);
    }
  });
  it("requires positive stacking evidence for a custom floating menu", () => {
    for (const position of ["absolute", "fixed"]) {
      expect(render(false, true, false, { position, zIndex: 10 }).text).toMatch(
        /@e\d+ button "Price"/,
      );
      expect(render(false, true, false, { position }).text).not.toMatch(/@e\d+ button "Price"/);
    }
    expect(render(false, true, false, { position: "relative", zIndex: 10 }).text).not.toMatch(
      /@e\d+ button "Price"/,
    );
  });
  it("keeps text-only labels when a menu item has no accessible name", () => {
    expect(render(true, true).text).toMatch(/@e\d+ button "Stock"/);
  });
  it("does not promote disabled items", () => {
    const result = render(true, true, true);
    expect(result.text).toMatch(/@e\d+ button "Price"/);
    expect(result.text).not.toMatch(/@e\d+ button "Stock"/);
  });
  it("walks through inner wrapper containers inside a floating popup", () => {
    const wrapped = (keyboard: boolean, layer: Partial<VomNode>) =>
      renderVom(
        scene([
          node({ id: 1, tag: "div", ...layer }),
          node({ id: 2, parentId: 1, tag: "div", attrs: { class: "menu-inner" } }),
          node({
            id: 3,
            parentId: 2,
            tag: "ul",
            role: "list",
            clickable: true,
            name: "Price Stock",
          }),
          ...["Price", "Stock"].map((name, i) =>
            node({
              id: 4 + i,
              rect: { x: 0, y: i * 32, w: 140, h: 30 },
              parentId: 3,
              tag: "li",
              role: "listitem",
              name,
              attrs: keyboard ? { tabindex: "-1" } : {},
            }),
          ),
        ]),
      );
    expect(wrapped(true, { position: "absolute", zIndex: 1000 }).text).toMatch(
      /@e\d+ button "Price"/,
    );
    expect(wrapped(false, { position: "absolute", zIndex: 1000 }).text).not.toMatch(
      /@e\d+ button "Price"/,
    );
    expect(wrapped(true, { position: "relative", zIndex: 1000 }).text).not.toMatch(
      /@e\d+ button "Price"/,
    );
  });
});

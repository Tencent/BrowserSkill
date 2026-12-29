import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordStepPayload } from "@/lib/record-bridge";
import { startRecordCapture } from "../record-capture";
import { collectHoverSurfaceStates } from "../record-hover-surface";

vi.stubGlobal("chrome", {
  runtime: {
    sendMessage: vi.fn((message: { sequence?: number }) =>
      Promise.resolve({ ok: true, sequence: message.sequence }),
    ),
  },
});

function mockRect(
  el: Element,
  rect: { left: number; top: number; width: number; height: number },
): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: rect.top,
    top: rect.top,
    left: rect.left,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  });
}

function mockHoverStyle(pointerElements: Element[], positionedElements: Element[] = []): void {
  vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
    const style = {
      cursor: pointerElements.includes(el) ? "pointer" : "",
      display: "block",
      pointerEvents: "auto",
      position: positionedElements.includes(el) ? "absolute" : "static",
      visibility: "visible",
    } as CSSStyleDeclaration;
    return style;
  });
}

function mouseOver(el: Element): void {
  el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
}

describe("record-capture semantic", () => {
  let steps: RecordStepPayload[];

  beforeEach(() => {
    steps = [];
    document.body.innerHTML = `
      <label for="q">查询</label>
      <input id="q" name="q" />
      <button type="button" aria-label="搜索">搜索</button>
      <div role="listbox" id="sug">
        <div role="option">建议项</div>
      </div>
    `;
  });

  it("commits final fill value and records semantic click", () => {
    const capture = startRecordCapture("rec-1", (step) => steps.push(step));
    const input = document.querySelector("input")!;
    const button = document.querySelector("button")!;

    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.value = "hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));

    button.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));

    capture.dispose();

    expect(steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "fill",
          value: "hello",
          target: expect.objectContaining({ name: "查询", tag: "input" }),
        }),
        expect.objectContaining({
          op: "click",
          target: expect.objectContaining({ name: "搜索", role: "button" }),
        }),
      ]),
    );
    expect(JSON.stringify(steps)).not.toMatch(/@e\d+/);
    expect(steps.some((s) => "selector" in s)).toBe(false);
  });

  it("masks codes and card numbers typed into a recorded field", () => {
    document.querySelector("input")!.setAttribute("autocomplete", "billing cc-number");
    const capture = startRecordCapture("rec-1", (step) => steps.push(step));
    const input = document.querySelector("input")!;
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.value = "4111111111111111";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    capture.dispose();

    expect(steps).toEqual([expect.objectContaining({ op: "fill", value: "***", redacted: true })]);
    expect(JSON.stringify(steps)).not.toContain("4111111111111111");
  });

  it.each([
    ["shown before recording started", false],
    ["swapped for a text input by its toggle", true],
  ])("masks a password field %s", (_name, swap) => {
    // Neither case changes `type` on a node the recorder watched.
    document.body.innerHTML = swap
      ? `<span id="slot"><input type="password" name="password" aria-label="Password"></span>`
      : `<input type="text" name="password" aria-label="Password">`;
    const capture = startRecordCapture("rec-1", (step) => steps.push(step));
    if (swap) {
      document.querySelector("#slot")!.innerHTML =
        `<input type="text" name="password" aria-label="Password">`;
    }
    const input = document.querySelector("input")!;
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.value = "BSK_SYNTHETIC_PASSWORD";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    capture.dispose();

    expect(steps).toEqual([expect.objectContaining({ op: "fill", value: "***", redacted: true })]);
    expect(JSON.stringify(steps)).not.toContain("BSK_SYNTHETIC_PASSWORD");
  });

  it.each([
    ["after a masked edit", true],
    ["before the first edit", false],
  ])("keeps masking a password field shown as text %s", (_name, editWhileHidden) => {
    document.body.innerHTML = `<input id="pw" type="password" aria-label="Password">`;
    const capture = startRecordCapture("rec-1", (step) => steps.push(step));
    const input = document.querySelector<HTMLInputElement>("#pw")!;
    const edit = (value: string) => {
      input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    };
    if (editWhileHidden) edit("BSK_SYNTHETIC_PASSWORD");
    input.type = "text"; // a "show password" toggle
    edit("BSK_SYNTHETIC_PASSWORDx");
    expect(input.hasAttribute("data-bsk-record-password")).toBe(true);
    capture.stop();
    expect(input.hasAttribute("data-bsk-record-password")).toBe(true);
    capture.dispose();
    expect(input.hasAttribute("data-bsk-record-password")).toBe(false);

    const fills = steps.filter((step) => step.op === "fill");
    expect(fills).toHaveLength(editWhileHidden ? 2 : 1);
    for (const fill of fills) expect(fill).toMatchObject({ value: "***", redacted: true });
    expect(JSON.stringify(steps)).not.toContain("BSK_SYNTHETIC_PASSWORD");
  });

  it("masks and cleans up revealed password inputs across pre-existing, dynamic, lazy, and closed ShadowRoots", async () => {
    const closedRoots = new WeakMap<HTMLElement, ShadowRoot>();
    vi.stubGlobal("chrome", {
      dom: {
        openOrClosedShadowRoot: (el: HTMLElement) => closedRoots.get(el) ?? null,
      },
      runtime: {
        sendMessage: vi.fn((message: { sequence?: number }) =>
          Promise.resolve({ ok: true, sequence: message.sequence }),
        ),
      },
    });

    // 1. Pre-existing open ShadowRoot
    document.body.innerHTML = `<div id="open-host"></div><div id="lazy-host"></div><div id="closed-host"></div>`;
    const openRoot = document.querySelector("#open-host")!.attachShadow({ mode: "open" });
    openRoot.innerHTML = `<input id="open-pw" type="password" autocomplete="off" aria-label="Open PW">`;

    // 2. Pre-existing closed ShadowRoot
    const closedHost = document.querySelector<HTMLElement>("#closed-host")!;
    const closedRoot = closedHost.attachShadow({ mode: "closed" });
    closedRoots.set(closedHost, closedRoot);
    closedRoot.innerHTML = `<input id="closed-pw" type="password" autocomplete="off" aria-label="Closed PW">`;

    const capture = startRecordCapture("rec-shadow-pw", (step) => steps.push(step));

    // 3. Dynamically inserted open ShadowRoot
    const dynamicHost = document.createElement("div");
    const dynamicRoot = dynamicHost.attachShadow({ mode: "open" });
    dynamicRoot.innerHTML = `<input id="dyn-pw" type="password" autocomplete="off" aria-label="Dyn PW">`;
    document.body.appendChild(dynamicHost);
    await Promise.resolve();

    // 4. Lazily attached open ShadowRoot on an already-connected host
    const lazyHost = document.querySelector("#lazy-host")!;
    const lazyRoot = lazyHost.attachShadow({ mode: "open" });
    lazyRoot.innerHTML = `<input id="lazy-pw" type="password" autocomplete="off" aria-label="Lazy PW"><button id="lazy-toggle" type="button">Show</button>`;

    const openPw = openRoot.querySelector<HTMLInputElement>("#open-pw")!;
    const dynPw = dynamicRoot.querySelector<HTMLInputElement>("#dyn-pw")!;
    const lazyPw = lazyRoot.querySelector<HTMLInputElement>("#lazy-pw")!;
    const closedPw = closedRoot.querySelector<HTMLInputElement>("#closed-pw")!;

    for (const [input, secret] of [
      [openPw, "SHADOW_SECRET_OPEN"],
      [dynPw, "SHADOW_SECRET_DYN"],
      [lazyPw, "SHADOW_SECRET_LAZY"],
    ] as const) {
      input.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
      input.value = secret;
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.type = "text";
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true }));
    }

    // Closed shadow root type toggle also gets marked & cleaned.
    closedPw.value = "SHADOW_SECRET_CLOSED";
    closedPw.type = "text";
    await Promise.resolve();

    capture.stop();
    for (const input of [openPw, dynPw, lazyPw, closedPw]) {
      expect(input.hasAttribute("data-bsk-record-password")).toBe(true);
    }

    capture.dispose();
    for (const input of [openPw, dynPw, lazyPw, closedPw]) {
      expect(input.hasAttribute("data-bsk-record-password")).toBe(false);
    }

    // After dispose(), observers are detached so later toggles leave zero residue.
    openPw.type = "password";
    openPw.type = "text";
    await Promise.resolve();
    expect(openPw.hasAttribute("data-bsk-record-password")).toBe(false);

    const fills = steps.filter((step) => step.op === "fill");
    expect(fills).toHaveLength(3);
    for (const fill of fills) expect(fill).toMatchObject({ value: "***", redacted: true });
    const serialized = JSON.stringify(steps);
    expect(serialized).not.toContain("SHADOW_SECRET_OPEN");
    expect(serialized).not.toContain("SHADOW_SECRET_DYN");
    expect(serialized).not.toContain("SHADOW_SECRET_LAZY");
    expect(serialized).not.toContain("SHADOW_SECRET_CLOSED");
  });

  it("ignores autocomplete suggestion clicks while a fill session is open", () => {
    const capture = startRecordCapture("rec-2", (step) => steps.push(step));
    const input = document.querySelector("input")!;
    const option = document.querySelector('[role="option"]')!;

    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.value = "hel";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    option.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    input.value = "hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    capture.dispose();

    expect(steps.filter((s) => s.op === "click")).toHaveLength(0);
    expect(steps.some((s) => s.op === "fill" && s.value === "hello")).toBe(true);
  });

  it("records Enter press but not bare typing keys", () => {
    const capture = startRecordCapture("rec-press", (step) => steps.push(step));
    const input = document.querySelector("input")!;
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    capture.dispose();
    expect(steps.filter((s) => s.op === "press")).toEqual([
      expect.objectContaining({ op: "press", key: "Enter" }),
    ]);
  });

  it("records button clicks inside a non-editable region of an editor", () => {
    document.body.innerHTML = `
      <div id="editor" contenteditable="true" aria-label="Editor">
        Draft
        <div contenteditable="false">
          <span id="chip">report.pdf</span>
          <button type="button">Remove attachment</button>
        </div>
      </div>
    `;
    const capture = startRecordCapture("rec-island", (step) => steps.push(step));
    const editor = document.querySelector<HTMLElement>("#editor")!;
    const button = document.querySelector("button")!;
    // happy-dom does not derive editability from the contenteditable attribute.
    Object.defineProperty(editor, "isContentEditable", { value: true });

    editor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    editor.firstChild!.textContent = "Draft reply";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    // Text inside the region still belongs to the editor session.
    click(document.querySelector("#chip")!);
    click(button);
    capture.dispose();

    expect(steps.map((step) => step.op)).toEqual(["fill", "click"]);
    expect(steps[0]).toMatchObject({ op: "fill", target: { name: "Editor" } });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { role: "button", name: "Remove attachment" },
    });
  });

  it.each([
    false,
    true,
  ])("records a shadow icon's button and geometry (editor=%s)", (inEditor: boolean) => {
    const buttonMarkup = '<button type="button" aria-label="Save"><span></span></button>';
    document.body.innerHTML = inEditor
      ? `<div contenteditable="true"><div contenteditable="false">${buttonMarkup}</div></div>`
      : buttonMarkup;
    const editor = document.querySelector('[contenteditable="true"]');
    if (editor) Object.defineProperty(editor, "isContentEditable", { value: true });
    const button = document.querySelector("button")!;
    const root = button.firstElementChild!.attachShadow({ mode: "open" });
    root.innerHTML = "<span>Icon</span>";
    mockRect(button, { left: 20, top: 30, width: 100, height: 40 });
    mockRect(root.firstElementChild!, { left: 25, top: 35, width: 10, height: 10 });
    const capture = startRecordCapture("rec-shadow-icon", (step) => steps.push(step));
    root.firstElementChild!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, composed: true, button: 0, detail: 1 }),
    );
    capture.dispose();

    expect(steps).toEqual([
      expect.objectContaining({
        op: "click",
        target: { tag: "button", role: "button", name: "Save" },
        geometry: { tag: "button", rect: { x: 20, y: 30, w: 100, h: 40 } },
      }),
    ]);
  });

  it("does not record a button's shadow icon inside the recording overlay", () => {
    document.body.innerHTML =
      '<div data-bsk-overlay><button aria-label="Save"><span></span></button></div>';
    const root = document.querySelector("span")!.attachShadow({ mode: "open" });
    root.innerHTML = "<span>Icon</span>";
    const capture = startRecordCapture("rec-overlay-shadow", (step) => steps.push(step));
    root.firstElementChild!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, composed: true, button: 0, detail: 1 }),
    );
    capture.dispose();

    expect(steps).toEqual([]);
  });

  it("keeps shadow content inside an editor as a fill interaction", () => {
    document.body.innerHTML = '<div contenteditable="true" aria-label="Editor"><span></span></div>';
    Object.defineProperty(document.body.firstElementChild!, "isContentEditable", { value: true });
    const root = document.querySelector("span")!.attachShadow({ mode: "open" });
    root.innerHTML = "<span>Icon</span>";
    const capture = startRecordCapture("rec-editor-shadow", (step) => steps.push(step));
    root.firstElementChild!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, composed: true, button: 0, detail: 1 }),
    );
    capture.dispose();

    expect(steps).toEqual([]);
  });

  it("does not emit page navigation from a child Document capture", () => {
    const originalUrl = location.href;
    const capture = startRecordCapture("rec-child", (step) => steps.push(step), {
      captureNavigation: false,
    });

    history.pushState({}, "", "#inside-frame");
    expect(steps).toEqual([]);

    capture.dispose();
    history.replaceState({}, "", originalUrl);
  });

  it.each([
    ["an open shadow root", true],
    ["the light DOM", false],
  ])("records one select step for a native select in %s", (_name, shadow) => {
    document.body.innerHTML = `<div id="host"></div>`;
    const host = document.querySelector("#host")!;
    const root = shadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML = `
      <select aria-label="Choice">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
    `;
    const select = root.querySelector("select")!;
    const capture = startRecordCapture("rec-shadow-select", (step) => steps.push(step));

    // Native user selection: a composed input, then a non-composed change.
    select.value = "b";
    select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    capture.dispose();

    expect(steps).toEqual([
      expect.objectContaining({
        op: "select",
        target: expect.objectContaining({ role: "combobox", name: "Choice" }),
        values: ["b"],
        labels: ["Beta"],
      }),
    ]);
  });

  it("does not record clicks on anonymous layout divs", () => {
    document.body.innerHTML = `
      <div id="chrome">page chrome</div>
      <button type="button" aria-label="下一步">下一步</button>
    `;
    const capture = startRecordCapture("rec-3", (step) => steps.push(step));
    document
      .querySelector("#chrome")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    document
      .querySelector("button")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      op: "click",
      target: { name: "下一步", role: "button" },
    });
  });

  it("records controls that share a form with a search field", () => {
    // Shape of gov.uk/search: results and filters live in the form that holds the search box.
    document.body.innerHTML = `
      <form id="finder">
        <input type="search" name="keywords" aria-label="Search GOV.UK" />
        <span id="decor">magnifier</span>
        <button type="button">Filter and sort</button>
        <details><summary>Filter by Type</summary>
          <input type="checkbox" id="services" aria-label="Services" />
        </details>
        <div role="button" tabindex="0" aria-label="Search using an image">img</div>
        <ul><li><a href="#renew">Renew or replace your adult passport</a></li></ul>
      </form>
    `;
    const capture = startRecordCapture("rec-search-form", (step) => steps.push(step));
    for (const selector of ["#decor", "button", "summary", "#services", "[role=button]", "a"]) {
      click(document.querySelector(selector)!);
    }
    capture.dispose();

    expect(steps.filter((s) => s.op === "click").map((s) => s.target?.name)).toEqual([
      "Filter and sort",
      "Filter by Type",
      "Services",
      "Search using an image",
      "Renew or replace your adult passport",
    ]);
  });

  it("still treats clicks on the search field's own wrapper as focus chrome", () => {
    document.body.innerHTML = `
      <div class="search-box"><div role="combobox" aria-label="Search">
        <span id="pad"></span><input name="q" />
      </div></div>
    `;
    const capture = startRecordCapture("rec-search-chrome", (step) => steps.push(step));
    click(document.querySelector("#pad")!);
    capture.dispose();

    expect(steps.filter((s) => s.op === "click")).toEqual([]);
  });

  it("records a hover trigger before clicking its revealed menu item", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <ul class="user-menu dropdown-menu">
        <li><a href="/u/me">My profile</a></li>
      </ul>
    `;
    const capture = startRecordCapture("rec-hover-menu", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".user-menu")!;
    const item = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 160, height: 80 });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "Open user navigation menu" },
      geometry: { tag: "button", rect: { x: 900, y: 8, w: 32, h: 32 } },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { role: "link", name: "My profile" },
    });
  });

  it("records hover for compact topbar image buttons before menu item clicks", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="image" style="position: absolute; top: 8px; left: 900px; width: 32px; height: 32px;">
        <img alt="image" />
      </button>
      <ul class="user-menu dropdown-menu">
        <li><a href="/u/me">My profile</a></li>
      </ul>
    `;
    const capture = startRecordCapture("rec-hover-topbar", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".user-menu")!;
    const item = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 160, height: 80 });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "image" },
    });
  });

  it("records hover when the revealed menu item is inside the hover root", () => {
    document.body.innerHTML = `
      <div class="user dropdown" role="button" aria-label="image">
        <img alt="image" />
        <ul>
          <li><a href="/u/me">My profile</a></li>
        </ul>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-contained-menu", (step) => steps.push(step));
    const trigger = document.querySelector('[role="button"]')!;
    const menu = document.querySelector("ul")!;
    const item = document.querySelector("a")!;
    mockRect(trigger, { left: 900, top: 8, width: 32, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 160, height: 80 });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "image" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { role: "link", name: "My profile" },
    });
  });

  it("does not let a revealed topbar menu link replace the pending hover trigger", () => {
    document.body.innerHTML = `
      <a href="/u/me" aria-label="image" style="position: absolute; top: 8px; left: 900px; width: 32px; height: 32px;">
        <img alt="image" />
      </a>
      <ul class="user-menu dropdown-menu">
        <li><a class="dropdown-item profile-link" href="/u/me">My profile</a></li>
      </ul>
    `;
    const capture = startRecordCapture("rec-hover-topbar-link", (step) => steps.push(step));
    const trigger = document.querySelector('a[aria-label="image"]')!;
    const menu = document.querySelector(".user-menu")!;
    const item = document.querySelector("ul a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(item, "getBoundingClientRect").mockReturnValue({
      x: 820,
      y: 72,
      top: 72,
      left: 820,
      right: 916,
      bottom: 104,
      width: 96,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 160, height: 80 });
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const style = {
        cursor: el === item ? "pointer" : "",
        pointerEvents: "auto",
      } as CSSStyleDeclaration;
      return style;
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "link", name: "image" },
    });
  });

  it("keeps the first hover trigger over a later lower-score accepted hover", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu" aria-haspopup="menu" aria-expanded="false">
        <img alt="image" />
      </button>
      <a class="account-menu" role="button" href="/u/me">My profile</a>
    `;
    const capture = startRecordCapture("rec-hover-latch", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const laterHover = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(laterHover, "getBoundingClientRect").mockReturnValue({
      x: 820,
      y: 72,
      top: 72,
      left: 820,
      right: 916,
      bottom: 104,
      width: 96,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const style = {
        cursor: el === laterHover ? "pointer" : "",
        pointerEvents: "auto",
      } as CSSStyleDeclaration;
      return style;
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    laterHover.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    laterHover.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "Open user navigation menu" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { role: "button", name: "My profile" },
    });
  });

  it("keeps the menu opener hover when moving over an accepted menu item", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="新建" aria-haspopup="menu">新建</button>
      <ul class="create-menu dropdown-menu">
        <li class="dropdown-item" tabindex="0">文档C+D</li>
      </ul>
    `;
    const capture = startRecordCapture("rec-hover-menu-opener", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const item = document.querySelector("li")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(item, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([item]);

    mouseOver(trigger);
    mouseOver(item);
    click(item);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { tag: "li", name: "文档C+D" },
    });
  });

  it("does not latch a plain div action item inside a hover surface", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="新建" aria-haspopup="menu">新建</button>
      <div class="create-menu dropdown-menu">
        <div class="tg-menu-item" tabindex="0">文档C+D</div>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-menu-div-action", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const item = document.querySelector(".tg-menu-item")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(item, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([item]);

    mouseOver(trigger);
    mouseOver(item);
    click(item);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { tag: "div", name: "文档C+D" },
    });
  });

  it("keeps the opener hover when a surface action is clicked after the short latch window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T03:43:36.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button" aria-label="新建" aria-haspopup="menu">新建</button>
        <div class="create-menu dropdown-menu">
          <div class="tg-menu-item" tabindex="0">文档C+D</div>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-menu-div-action-slow", (step) =>
        steps.push(step),
      );
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const item = document.querySelector(".tg-menu-item")!;
      mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
      mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
      mockRect(item, { left: 820, top: 48, width: 160, height: 32 });
      mockHoverStyle([item]);

      mouseOver(trigger);
      vi.setSystemTime(new Date("2026-08-07T03:43:47.000Z"));
      mouseOver(item);
      click(item);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "click",
        target: { tag: "div", name: "文档C+D" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("infers a non-policy opener hover from the later surface action", () => {
    document.body.innerHTML = `
      <button type="button">新建</button>
      <div class="create-menu dropdown-menu">
        <div class="tg-menu-item" tabindex="0">文档C+D</div>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-infer-opener", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const item = document.querySelector(".tg-menu-item")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(item, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([trigger, item]);

    mouseOver(trigger);
    mouseOver(item);
    click(item);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { tag: "div", name: "文档C+D" },
    });
  });

  it("does not record a strong-looking surface item when clicking that item itself", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="新建" aria-haspopup="menu">新建</button>
      <div class="create-menu dropdown-menu">
        <li tabindex="0" aria-expanded="false"><div>文档C+D</div></li>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-false-submenu", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const item = document.querySelector("li")!;
    const itemInner = document.querySelector("li div")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(item, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([item, itemInner]);

    mouseOver(trigger);
    mouseOver(item);
    click(itemInner);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { tag: "div", name: "文档C+D" },
    });
  });

  it("records cascaded hover triggers before clicking inside the final surface", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="新建" aria-haspopup="menu">新建</button>
      <ul class="create-menu dropdown-menu">
        <li class="dropdown-item" tabindex="0" aria-haspopup="menu">更多模板</li>
      </ul>
      <div role="menu" class="template-submenu">
        <button type="button">Blank doc</button>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-cascade", (step) => steps.push(step));
    const trigger = document.querySelector("button[aria-label]")!;
    const menu = document.querySelector(".create-menu")!;
    const submenu = document.querySelector(".template-submenu")!;
    const nestedTrigger = document.querySelector("li")!;
    const finalAction = document.querySelector(".template-submenu button")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(nestedTrigger, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([nestedTrigger, finalAction]);

    mouseOver(trigger);
    mockRect(submenu, { left: 984, top: 48, width: 160, height: 80 });
    mockRect(finalAction, { left: 984, top: 48, width: 136, height: 32 });
    mouseOver(nestedTrigger);
    click(finalAction);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "hover",
      target: { tag: "li", name: "更多模板" },
    });
    expect(steps[2]).toMatchObject({
      op: "click",
      target: { role: "button", name: "Blank doc" },
    });
  });

  it("infers the full hover opener chain for nested menu actions", () => {
    document.body.innerHTML = `
      <button type="button">新建</button>
      <div class="create-menu dropdown-menu">
        <li tabindex="0" aria-expanded="false">文档C+D</li>
      </div>
      <div role="menu" class="format-submenu">
        <span tabindex="0">Markdown</span>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-nested-infer", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const submenu = document.querySelector(".format-submenu")!;
    const nestedTrigger = document.querySelector("li")!;
    const finalAction = document.querySelector("span")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(nestedTrigger, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([trigger, nestedTrigger, finalAction]);

    mouseOver(trigger);
    mockRect(submenu, { left: 984, top: 48, width: 160, height: 80 });
    mockRect(finalAction, { left: 984, top: 48, width: 136, height: 32 });
    mouseOver(nestedTrigger);
    mouseOver(finalAction);
    click(finalAction);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "hover",
      target: { tag: "li", name: "文档C+D" },
    });
    expect(steps[2]).toMatchObject({
      op: "click",
      target: { tag: "span", name: "Markdown" },
    });
  });

  it("uses the nested hover trigger label without descendant submenu text", () => {
    document.body.innerHTML = `
      <button type="button">新建</button>
      <div class="create-menu dropdown-menu">
        <li tabindex="0" aria-haspopup="menu">
          <span>多维表格</span>
          <div>
            <span tabindex="0">表格视图</span>
            <div tabindex="0">看板视图</div>
            <span>甘特视图</span>
            <span>日历视图</span>
            <span>相册视图</span>
            <span>架构视图</span>
            <span>神奇表单</span>
          </div>
        </li>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-nested-compact-label", (step) =>
      steps.push(step),
    );
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const nestedTrigger = document.querySelector("li")!;
    const submenu = document.querySelector("li > div")!;
    const finalAction = document.querySelector("li > div div")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 80 });
    mockRect(nestedTrigger, { left: 820, top: 48, width: 160, height: 32 });
    mockHoverStyle([trigger, nestedTrigger, finalAction], [submenu]);

    mouseOver(trigger);
    mockRect(submenu, { left: 984, top: 48, width: 180, height: 220 });
    mockRect(finalAction, { left: 984, top: 48, width: 136, height: 32 });
    mouseOver(nestedTrigger);
    mouseOver(finalAction);
    click(finalAction);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "hover",
      target: { tag: "li", name: "多维表格" },
    });
    expect(JSON.stringify(steps[1]?.target)).not.toContain("看板视图");
    expect(steps[2]).toMatchObject({
      op: "click",
      target: { tag: "div", name: "看板视图" },
    });
  });

  it("does not let a stale pass-through shortcut hover claim a later submenu", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T06:39:40.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button">新建</button>
        <div class="create-menu dropdown-menu">
          <li class="create-menu-item-doc" tabindex="0">
            <span class="menu-item-label">文档</span>
            <span class="text-font-tips">C+D</span>
          </li>
          <li class="create-menu-item-vika" tabindex="0" aria-haspopup="menu">
            <div class="t-dropdown__item-content">
              <span class="menu-item-label">多维表格</span>
            </div>
            <div class="t-dropdown__submenu-wrapper">
              <span tabindex="0">看板视图</span>
            </div>
          </li>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-stale-shortcut", (step) => steps.push(step));
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const shortcut = document.querySelector(".text-font-tips")!;
      const nestedTrigger = document.querySelector(".create-menu-item-vika")!;
      const submenu = document.querySelector(".t-dropdown__submenu-wrapper")!;
      const finalAction = document.querySelector(".t-dropdown__submenu-wrapper span")!;
      mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
      mockRect(menu, { left: 820, top: 48, width: 180, height: 160 });
      mockRect(shortcut, { left: 950, top: 56, width: 29, height: 22 });
      mockRect(nestedTrigger, { left: 820, top: 92, width: 160, height: 32 });
      mockHoverStyle([trigger, shortcut, nestedTrigger, finalAction], [submenu]);

      mouseOver(trigger);
      mouseOver(shortcut);
      mockRect(submenu, { left: 984, top: 92, width: 160, height: 80 });
      mockRect(finalAction, { left: 984, top: 92, width: 136, height: 32 });
      mouseOver(nestedTrigger);
      vi.runOnlyPendingTimers();
      mouseOver(finalAction);
      click(finalAction);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "hover",
        target: { tag: "li", name: "多维表格" },
      });
      expect(JSON.stringify(steps)).not.toContain("C+D");
      expect(steps[2]).toMatchObject({
        op: "click",
        target: { tag: "span", name: "看板视图" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an item inside a newly opened menu claim the parent surface", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T07:12:08.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button">新建</button>
        <div class="create-menu dropdown-menu">
          <li class="create-menu-item-doc" tabindex="0">文档C+D</li>
          <li class="create-menu-item-vika" tabindex="0" aria-haspopup="menu">
            <span>多维表格</span>
          </li>
        </div>
        <div class="t-dropdown__submenu-wrapper">
          <span tabindex="0">看板视图</span>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-parent-surface-owner", (step) =>
        steps.push(step),
      );
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const passThrough = document.querySelector(".create-menu-item-doc")!;
      const nestedTrigger = document.querySelector(".create-menu-item-vika")!;
      const submenu = document.querySelector(".t-dropdown__submenu-wrapper")!;
      const finalAction = document.querySelector(".t-dropdown__submenu-wrapper span")!;
      mockRect(trigger, { left: 42, top: 72, width: 60, height: 32 });
      mockRect(passThrough, { left: 17, top: 113, width: 184, height: 34 });
      mockRect(nestedTrigger, { left: 17, top: 228, width: 184, height: 34 });
      mockHoverStyle([trigger, passThrough, nestedTrigger, finalAction]);

      mouseOver(trigger);
      mockRect(menu, { left: 8, top: 104, width: 201, height: 439 });
      mouseOver(passThrough);
      vi.runOnlyPendingTimers();
      mockRect(submenu, { left: 201, top: 213, width: 114, height: 267 });
      mockRect(finalAction, { left: 209, top: 257, width: 97, height: 34 });
      mouseOver(nestedTrigger);
      vi.runOnlyPendingTimers();
      mouseOver(finalAction);
      click(finalAction);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "hover",
        target: { tag: "li", name: "多维表格" },
      });
      expect(JSON.stringify(steps)).not.toContain("文档C+D");
    } finally {
      vi.useRealTimers();
    }
  });

  it("infers an unowned existing parent surface when a nested submenu is opened", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T07:28:10.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button">新建</button>
        <div class="create-menu dropdown-menu">
          <li class="create-menu-item-doc" tabindex="0">文档C+D</li>
          <li class="create-menu-item-vika" tabindex="0" aria-haspopup="menu">
            <div class="t-dropdown__item-content">
              <span class="menu-item-label">多维表格</span>
            </div>
          </li>
        </div>
        <div class="t-dropdown__submenu-wrapper">
          <span tabindex="0">看板视图</span>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-existing-parent-surface", (step) =>
        steps.push(step),
      );
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const passThrough = document.querySelector(".create-menu-item-doc")!;
      const nestedTrigger = document.querySelector(".create-menu-item-vika")!;
      const submenu = document.querySelector(".t-dropdown__submenu-wrapper")!;
      const finalAction = document.querySelector(".t-dropdown__submenu-wrapper span")!;
      mockRect(trigger, { left: 42, top: 72, width: 60, height: 32 });
      mockRect(menu, { left: 8, top: 104, width: 201, height: 439 });
      mockRect(passThrough, { left: 17, top: 113, width: 184, height: 34 });
      mockRect(nestedTrigger, { left: 17, top: 228, width: 184, height: 34 });
      mockHoverStyle([trigger, passThrough, nestedTrigger, finalAction]);

      mouseOver(passThrough);
      mouseOver(trigger);
      vi.runOnlyPendingTimers();
      mockRect(submenu, { left: 201, top: 213, width: 114, height: 267 });
      mockRect(finalAction, { left: 209, top: 257, width: 97, height: 34 });
      mouseOver(nestedTrigger);
      vi.runOnlyPendingTimers();
      mouseOver(finalAction);
      click(finalAction);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "hover",
        target: { tag: "li", name: "多维表格" },
      });
      expect(JSON.stringify(steps)).not.toContain("文档C+D");
    } finally {
      vi.useRealTimers();
    }
  });

  it("assigns a side submenu to the vertically aligned hover trigger", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T06:55:38.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button">新建</button>
        <div class="create-menu dropdown-menu">
          <li class="create-menu-item-doc" tabindex="0">
            <span class="menu-item-label">文档</span>
            <span class="text-font-tips">C+D</span>
          </li>
          <li class="create-menu-item-vika" tabindex="0" aria-haspopup="menu">
            <div class="t-dropdown__item-content">
              <span class="menu-item-label">多维表格</span>
            </div>
          </li>
        </div>
        <div class="t-dropdown__submenu-wrapper">
          <li class="create-submenu-item-vika-kanban" tabindex="0">
            <span>看板视图</span>
          </li>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-side-submenu-alignment", (step) =>
        steps.push(step),
      );
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const passThrough = document.querySelector(".create-menu-item-doc")!;
      const nestedTrigger = document.querySelector(".create-menu-item-vika")!;
      const submenu = document.querySelector(".t-dropdown__submenu-wrapper")!;
      const finalAction = document.querySelector(".t-dropdown__submenu-wrapper span")!;
      mockRect(trigger, { left: 42, top: 72, width: 60, height: 32 });
      mockRect(menu, { left: 8, top: 104, width: 201, height: 439 });
      mockRect(passThrough, { left: 17, top: 113, width: 184, height: 34 });
      mockRect(nestedTrigger, { left: 17, top: 228, width: 184, height: 34 });
      mockHoverStyle([trigger, passThrough, nestedTrigger, finalAction]);

      mouseOver(trigger);
      mouseOver(passThrough);
      mockRect(submenu, { left: 201, top: 213, width: 114, height: 267 });
      mockRect(finalAction, { left: 209, top: 257, width: 97, height: 34 });
      mouseOver(nestedTrigger);
      mouseOver(finalAction);
      vi.runOnlyPendingTimers();
      click(finalAction);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "hover",
        target: { tag: "li", name: "多维表格" },
      });
      expect(JSON.stringify(steps)).not.toContain("文档C+D");
      expect(steps[2]).toMatchObject({
        op: "click",
        target: { tag: "span", name: "看板视图" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("outputs only one parent path for noisy nested menu hover movement", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T07:02:36.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button">新建</button>
        <div class="create-menu dropdown-menu">
          <li class="create-menu-item-doc" tabindex="0">
            <span class="menu-item-label">文档</span>
            <span class="text-font-tips">C+D</span>
          </li>
          <li class="create-menu-item-vika" tabindex="0" aria-haspopup="menu">
            <div class="t-dropdown__item-content" tabindex="0">
              <span class="menu-item-label">多维表格</span>
            </div>
          </li>
        </div>
        <div class="t-dropdown__submenu-wrapper">
          <div class="create-submenu-item-vika-kanban" tabindex="0">
            <div class="create-submenu-item-label" tabindex="0">
              <span>表格视图</span>
            </div>
          </div>
        </div>
      `;
      const capture = startRecordCapture("rec-hover-noisy-nested-path", (step) => steps.push(step));
      const trigger = document.querySelector("button")!;
      const menu = document.querySelector(".create-menu")!;
      const passThrough = document.querySelector(".create-menu-item-doc")!;
      const nestedTrigger = document.querySelector(".create-menu-item-vika")!;
      const nestedInner = document.querySelector(".t-dropdown__item-content")!;
      const submenu = document.querySelector(".t-dropdown__submenu-wrapper")!;
      const finalItem = document.querySelector(".create-submenu-item-vika-kanban")!;
      const finalHoverItem = document.querySelector(".create-submenu-item-label")!;
      const finalAction = document.querySelector(".create-submenu-item-vika-kanban")!;
      mockRect(trigger, { left: 42, top: 72, width: 60, height: 32 });
      mockRect(menu, { left: 8, top: 104, width: 201, height: 439 });
      mockRect(passThrough, { left: 17, top: 113, width: 184, height: 34 });
      mockRect(nestedTrigger, { left: 17, top: 228, width: 184, height: 34 });
      mockRect(nestedInner, { left: 25, top: 234, width: 168, height: 22 });
      mockHoverStyle([
        trigger,
        passThrough,
        nestedTrigger,
        nestedInner,
        finalItem,
        finalHoverItem,
        finalAction,
      ]);

      mouseOver(trigger);
      mouseOver(nestedTrigger);
      mouseOver(nestedInner);
      mockRect(submenu, { left: 201, top: 213, width: 114, height: 267 });
      mockRect(finalItem, { left: 209, top: 257, width: 97, height: 34 });
      mockRect(finalHoverItem, { left: 209, top: 257, width: 97, height: 34 });
      mockRect(finalAction, { left: 209, top: 257, width: 97, height: 34 });
      mouseOver(passThrough);
      mouseOver(nestedInner);
      mouseOver(finalHoverItem);
      vi.runOnlyPendingTimers();
      click(finalAction);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { role: "button", name: "新建" },
      });
      expect(steps[1]).toMatchObject({
        op: "hover",
        target: { name: "多维表格" },
      });
      expect(JSON.stringify(steps)).not.toContain("文档C+D");
      expect(JSON.stringify(steps)).not.toContain('"表格视图","tag":"div"');
      expect(steps.filter((step) => step.op === "hover")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not infer sibling items in the same surface as hover openers", () => {
    document.body.innerHTML = `
      <button type="button">新建</button>
      <div class="create-menu dropdown-menu">
        <li tabindex="0" aria-expanded="false">文档C+D</li>
        <span tabindex="0">Markdown</span>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-same-surface-action", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".create-menu")!;
    const category = document.querySelector("li")!;
    const finalAction = document.querySelector("span")!;
    mockRect(trigger, { left: 900, top: 8, width: 60, height: 32 });
    mockRect(menu, { left: 820, top: 48, width: 320, height: 80 });
    mockRect(category, { left: 820, top: 48, width: 160, height: 32 });
    mockRect(finalAction, { left: 984, top: 48, width: 136, height: 32 });
    mockHoverStyle([trigger, category, finalAction]);

    mouseOver(trigger);
    mouseOver(category);
    mouseOver(finalAction);
    click(finalAction);
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "新建" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { tag: "span", name: "Markdown" },
    });
  });

  it("records avatar div hover with a semantic image target", () => {
    document.body.innerHTML = `
      <div class="tg-avatar tg-avatar--img tg-avatar--shape-hexagon">
        <img class="tg-avatar__image" />
      </div>
      <ul class="user-menu dropdown-menu">
        <li><a href="/u/me">My profile</a></li>
      </ul>
    `;
    const capture = startRecordCapture("rec-hover-avatar-div", (step) => steps.push(step));
    const trigger = document.querySelector(".tg-avatar")!;
    const image = document.querySelector("img")!;
    const menu = document.querySelector(".user-menu")!;
    const item = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 160, height: 80 });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      cursor: "pointer",
      pointerEvents: "auto",
    } as CSSStyleDeclaration);

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    image.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { tag: "img", role: "img", name: "image" },
    });
    expect(steps[1]).toMatchObject({
      op: "click",
      target: { role: "link", name: "My profile" },
    });
  });

  it("does not let unrelated topbar hovers or menu pass-through items own an avatar menu", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T08:08:45.000Z"));
    try {
      document.body.innerHTML = `
        <button type="button" aria-label="Star">Star</button>
        <div class="tg-avatar tg-avatar--img tg-avatar--shape-hexagon">
          <img class="tg-avatar__image" />
        </div>
        <ul class="user-menu dropdown-menu">
          <li><a href="/u/me">My profile</a></li>
          <li><a href="/dashboard/groups">My groups</a></li>
        </ul>
      `;
      const star = document.querySelector("button")!;
      const avatar = document.querySelector(".tg-avatar")!;
      const image = document.querySelector("img")!;
      const menu = document.querySelector(".user-menu")!;
      const profile = document.querySelector('a[href="/u/me"]')!;
      const groups = document.querySelector('a[href="/dashboard/groups"]')!;
      let menuRect = { left: 0, top: 0, width: 0, height: 0 };
      let profileRect = { left: 0, top: 0, width: 0, height: 0 };
      let groupsRect = { left: 0, top: 0, width: 0, height: 0 };
      mockRect(star, { left: 760, top: 8, width: 60, height: 32 });
      mockRect(avatar, { left: 900, top: 8, width: 32, height: 32 });
      mockRect(image, { left: 900, top: 8, width: 32, height: 32 });
      vi.spyOn(menu, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: menuRect.left,
            y: menuRect.top,
            top: menuRect.top,
            left: menuRect.left,
            right: menuRect.left + menuRect.width,
            bottom: menuRect.top + menuRect.height,
            width: menuRect.width,
            height: menuRect.height,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      vi.spyOn(profile, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: profileRect.left,
            y: profileRect.top,
            top: profileRect.top,
            left: profileRect.left,
            right: profileRect.left + profileRect.width,
            bottom: profileRect.top + profileRect.height,
            width: profileRect.width,
            height: profileRect.height,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      vi.spyOn(groups, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            x: groupsRect.left,
            y: groupsRect.top,
            top: groupsRect.top,
            left: groupsRect.left,
            right: groupsRect.left + groupsRect.width,
            bottom: groupsRect.top + groupsRect.height,
            width: groupsRect.width,
            height: groupsRect.height,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      mockHoverStyle([star, avatar, image, profile, groups]);
      const capture = startRecordCapture("rec-hover-avatar-menu-pass-through", (step) =>
        steps.push(step),
      );

      mouseOver(star);
      mouseOver(avatar);
      mouseOver(image);
      menuRect = { left: 820, top: 48, width: 160, height: 96 };
      profileRect = { left: 830, top: 56, width: 120, height: 28 };
      groupsRect = { left: 830, top: 88, width: 120, height: 28 };
      vi.runOnlyPendingTimers();
      mouseOver(profile);
      mouseOver(groups);
      click(groups);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
      expect(steps[0]).toMatchObject({
        op: "hover",
        target: { tag: "img", role: "img", name: "image" },
      });
      expect(steps[1]).toMatchObject({
        op: "click",
        target: { role: "link", name: "My groups" },
      });
      expect(JSON.stringify(steps)).not.toContain("Star");
      expect(JSON.stringify(steps)).not.toContain("My profile");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not record hover before an unrelated page click", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <main>
        <a href="/projects">Projects</a>
      </main>
    `;
    const capture = startRecordCapture("rec-hover-unrelated-click", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const link = document.querySelector("main a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["click"]);
    expect(steps[0]).toMatchObject({
      op: "click",
      target: { role: "link", name: "Projects" },
    });
  });

  it("records hover before filling a field inside the hover surface", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <div class="user-menu dropdown-menu">
        <label for="nickname">Nickname</label>
        <input id="nickname" />
      </div>
    `;
    const capture = startRecordCapture("rec-hover-fill-surface", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".user-menu")!;
    const input = document.querySelector("input")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 96 });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    input.value = "Ada";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "fill"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "Open user navigation menu" },
    });
    expect(steps[1]).toMatchObject({
      op: "fill",
      target: { tag: "input" },
      value: "Ada",
    });
  });

  it("records hover before selecting inside the hover surface", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <div class="user-menu dropdown-menu">
        <select aria-label="Status">
          <option value="online">Online</option>
          <option value="away">Away</option>
        </select>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-select-surface", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".user-menu")!;
    const select = document.querySelector("select")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    mockRect(menu, { left: 820, top: 48, width: 180, height: 96 });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    select.value = "away";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "select"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "Open user navigation menu" },
    });
    expect(steps[1]).toMatchObject({
      op: "select",
      target: { role: "combobox", name: "Status" },
      values: ["away"],
      labels: ["Away"],
    });
  });

  it("records hover before clicking an unlabelled positioned floating surface", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <div style="position: absolute; top: 48px; left: 820px; width: 160px; height: 80px;">
        <a href="/u/me">My profile</a>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-plain-floating-surface", (step) =>
      steps.push(step),
    );
    const trigger = document.querySelector("button")!;
    const surface = document.querySelector("div")!;
    const link = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      x: 820,
      y: 48,
      top: 48,
      left: 820,
      right: 980,
      bottom: 128,
      width: 160,
      height: 80,
      toJSON: () => ({}),
    });
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const style = {
        cursor: "",
        display: "block",
        pointerEvents: "auto",
        position: el === surface ? "absolute" : "static",
        visibility: "visible",
      } as CSSStyleDeclaration;
      return style;
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]).toMatchObject({
      op: "hover",
      target: { role: "button", name: "Open user navigation menu" },
    });
  });

  it("does not treat ordinary document-flow divs as hover surfaces", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <div>
        <a href="/u/me">My profile</a>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-plain-flow-surface", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const link = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      cursor: "",
      display: "block",
      pointerEvents: "auto",
      position: "static",
      visibility: "visible",
    } as CSSStyleDeclaration);

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["click"]);
  });

  it("does not treat unlabelled sticky containers as hover surfaces", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
      <div style="position: sticky; top: 48px; left: 820px; width: 160px; height: 80px;">
        <a href="/u/me">My profile</a>
      </div>
    `;
    const capture = startRecordCapture("rec-hover-sticky-surface", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    const surface = document.querySelector("div")!;
    const link = document.querySelector("a")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      x: 820,
      y: 48,
      top: 48,
      left: 820,
      right: 980,
      bottom: 128,
      width: 160,
      height: 80,
      toJSON: () => ({}),
    });
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const style = {
        cursor: "",
        display: "block",
        pointerEvents: "auto",
        position: el === surface ? "sticky" : "static",
        visibility: "visible",
      } as CSSStyleDeclaration;
      return style;
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["click"]);
  });

  it("does not record hover before clicking the same trigger", () => {
    document.body.innerHTML = `
      <button type="button" aria-label="Open user navigation menu">avatar</button>
    `;
    const capture = startRecordCapture("rec-hover-same-trigger", (step) => steps.push(step));
    const trigger = document.querySelector("button")!;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 900,
      y: 8,
      top: 8,
      left: 900,
      right: 932,
      bottom: 40,
      width: 32,
      height: 32,
      toJSON: () => ({}),
    });

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["click"]);
  });

  it("does not record hover for ordinary controls without popup signals", () => {
    const capture = startRecordCapture("rec-hover-noise", (step) => steps.push(step));
    const button = document.querySelector("button")!;

    button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    capture.dispose();

    expect(steps.map((s) => s.op)).toEqual(["click"]);
  });

  it("reads click geometry from the control the click is described as", () => {
    // GOV.UK details: the click lands on the text span, the control is the <summary>.
    document.body.innerHTML = `
      <details><summary><span id="text">Help with nationality</span></summary><p>More</p></details>
    `;
    const summary = document.querySelector("summary")!;
    const text = document.querySelector("#text")!;
    mockRect(summary, { left: 30, top: 30, width: 194, height: 25 });
    mockRect(text, { left: 55, top: 31, width: 169, height: 23 });
    const capture = startRecordCapture("rec-geometry", (step) => steps.push(step));

    click(text);
    capture.dispose();

    expect(steps).toEqual([
      expect.objectContaining({
        op: "click",
        target: expect.objectContaining({ role: "button", name: "Help with nationality" }),
        geometry: { tag: "summary", rect: { x: 30, y: 30, w: 194, h: 25 } },
      }),
    ]);
  });

  it("ignores interactions inside browser-skill-overlay ShadowRoot and leaves history.pushState untouched", () => {
    const originalPushState = window.history.pushState;
    const originalReplaceState = window.history.replaceState;
    const overlayHost = document.createElement("browser-skill-overlay");
    overlayHost.setAttribute("data-bsk-overlay", "");
    overlayHost.setAttribute("role", "dialog");
    mockRect(overlayHost, { left: 20, top: 20, width: 240, height: 120 });
    const shadow = overlayHost.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <div role="dialog" aria-label="Help request">
        <label for="overlay-note">Note</label>
        <input id="overlay-note" />
        <select id="overlay-select"><option value="a">A</option><option value="b">B</option></select>
        <button id="overlay-finish" type="button">Finish recording</button>
      </div>
    `;
    document.documentElement.appendChild(overlayHost);

    try {
      const capture = startRecordCapture("rec-overlay-ignore", (step) => steps.push(step));
      expect(window.history.pushState).toBe(originalPushState);
      expect(window.history.replaceState).toBe(originalReplaceState);
      expect(collectHoverSurfaceStates()).toEqual([]);

      const overlayInput = shadow.querySelector<HTMLInputElement>("#overlay-note")!;
      const overlaySelect = shadow.querySelector<HTMLSelectElement>("#overlay-select")!;
      const overlayButton = shadow.querySelector<HTMLButtonElement>("#overlay-finish")!;

      overlayButton.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, composed: true }));
      overlayInput.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
      overlayInput.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true, composed: true }),
      );
      overlayInput.value = "help explanation";
      overlayInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      overlayInput.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, composed: true }),
      );
      overlayInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true }),
      );
      overlayInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true }));
      overlaySelect.value = "b";
      overlaySelect.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      overlayButton.dispatchEvent(
        new MouseEvent("click", { bubbles: true, composed: true, button: 0, detail: 1 }),
      );

      expect(steps).toEqual([]);

      // Real webpage controls on the same document continue recording normally.
      const pageButton = document.querySelector<HTMLButtonElement>("button")!;
      click(pageButton);
      capture.dispose();

      expect(steps.map((s) => s.op)).toEqual(["click"]);
    } finally {
      overlayHost.remove();
    }
  });

  it("avoids full-page querySelectorAll('*') and O(N) getComputedStyle scans during hover recording", () => {
    const filler = Array.from({ length: 200 }, (_, i) => `<div class="card">Item ${i}</div>`).join(
      "",
    );
    document.body.innerHTML = `
      <button type="button" aria-haspopup="menu">More</button>
      <ul class="dropdown-menu">
        <li><a href="/settings">Settings</a></li>
      </ul>
      <section>${filler}</section>
    `;
    const trigger = document.querySelector("button")!;
    const menu = document.querySelector(".dropdown-menu")!;
    const link = document.querySelector("a")!;
    mockRect(trigger, { left: 100, top: 10, width: 60, height: 32 });
    mockRect(menu, { left: 100, top: 44, width: 140, height: 60 });
    mockRect(link, { left: 108, top: 52, width: 120, height: 28 });

    const qsaSpy = vi.spyOn(document, "querySelectorAll");
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          cursor: el === trigger || el === link ? "pointer" : "auto",
          display: "block",
          pointerEvents: "auto",
          position: "static",
          visibility: "visible",
        }) as CSSStyleDeclaration,
    );
    qsaSpy.mockClear();
    styleSpy.mockClear();

    const capture = startRecordCapture("rec-hover-perf", (step) => steps.push(step));
    try {
      mouseOver(trigger);
      mouseOver(link);
      click(link);
    } finally {
      capture.dispose();
      qsaSpy.mockRestore();
      styleSpy.mockRestore();
    }

    expect(qsaSpy.mock.calls.filter(([selector]) => selector === "*")).toHaveLength(0);
    expect(styleSpy.mock.calls.length).toBeLessThan(30);
    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
  });

  it("preserves Account as the menu opener when pointer crosses a neighboring toolbar button before clicking inside the menu", () => {
    document.body.innerHTML = `
      <nav class="toolbar">
        <button id="account" type="button" aria-haspopup="menu">Account</button>
        <button id="notifications" type="button" aria-haspopup="menu">Notifications</button>
      </nav>
      <div id="account-menu" role="menu" style="display: none; position: absolute;">
        <a id="settings" href="/settings">Settings</a>
      </div>
    `;
    const account = document.getElementById("account")!;
    const notifications = document.getElementById("notifications")!;
    const menu = document.getElementById("account-menu")!;
    const settings = document.getElementById("settings")!;

    mockRect(account, { left: 100, top: 10, width: 90, height: 32 });
    mockRect(notifications, { left: 200, top: 10, width: 110, height: 32 });
    mockRect(menu, { left: 100, top: 44, width: 220, height: 80 });
    mockRect(settings, { left: 110, top: 54, width: 180, height: 28 });

    // Bubble-phase listener opens Account's menu when Account is hovered.
    account.addEventListener("mouseover", () => {
      menu.style.display = "block";
    });

    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation(
      (el) =>
        ({
          cursor: el === account || el === notifications || el === settings ? "pointer" : "auto",
          display: el instanceof HTMLElement && el.style.display ? el.style.display : "block",
          pointerEvents: "auto",
          position: el instanceof HTMLElement && el.style.position ? el.style.position : "static",
          visibility: "visible",
        }) as CSSStyleDeclaration,
    );

    const capture = startRecordCapture("rec-neighbor-toolbar", (step) => steps.push(step));
    try {
      mouseOver(account);
      // Pointer crosses neighboring Notifications immediately on its way to Settings.
      mouseOver(notifications);
      mouseOver(settings);
      click(settings);
    } finally {
      capture.dispose();
      styleSpy.mockRestore();
    }

    expect(steps.map((s) => s.op)).toEqual(["hover", "click"]);
    expect(steps[0]?.target?.name).toBe("Account");
    expect(steps[1]?.target?.name).toBe("Settings");
  });
});

describe("record-capture editor values", () => {
  let steps: RecordStepPayload[];

  // Earlier cases replace window.getComputedStyle to fake hover styles; the
  // white-space mode these cases depend on must come from the real cascade.
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Types into an editor that already holds `html`. Chrome stores the lines a
   * person types as <div> blocks and <br> elements exactly as spelled here; the
   * browser cases in `record-editor-value.browser.test.ts` confirm it.
   */
  function recordEditor(html: string, edited?: string): RecordStepPayload[] {
    steps = [];
    document.body.innerHTML = `<div id="editor" contenteditable="true" aria-label="Editor">${html}</div>`;
    const editor = document.querySelector<HTMLElement>("#editor")!;
    // happy-dom does not derive editability from the contenteditable attribute.
    Object.defineProperty(editor, "isContentEditable", { value: true });
    const capture = startRecordCapture("rec-editor-value", (step) => steps.push(step), {
      captureNavigation: false,
    });

    editor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    if (edited !== undefined) {
      editor.innerHTML = edited;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    capture.dispose();
    return steps;
  }

  const value = () => steps.find((step) => step.op === "fill")?.value;

  it.each([
    ["a typed second line", "Alpha<div>Beta</div>", "Alpha\nBeta"],
    ["a Shift+Enter line", "Alpha<br>Beta", "Alpha\nBeta"],
    ["an empty line between two lines", "Alpha<div><br></div><div>Beta</div>", "Alpha\n\nBeta"],
    ["a trailing empty line", "Alpha<div><br></div>", "Alpha\n"],
    ["a single typed line", "Alpha", "Alpha"],
    ["rich structure kept as rendered text", "<p>One</p><p>Two</p>", "One\nTwo"],
  ])("records the value with %s", (_name, html, expected) => {
    recordEditor("", html);

    expect(value()).toBe(expected);
  });

  it("keeps whitespace that a pre-wrap editor displays", () => {
    document.body.innerHTML = `<div id="editor" contenteditable="true" aria-label="Editor" style="white-space: pre-wrap"></div>`;
    const editor = document.querySelector<HTMLElement>("#editor")!;
    Object.defineProperty(editor, "isContentEditable", { value: true });
    steps = [];
    const capture = startRecordCapture("rec-editor-pre", (step) => steps.push(step), {
      captureNavigation: false,
    });

    editor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    editor.innerHTML = "  Alpha  ";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    capture.dispose();

    expect(value()).toBe("  Alpha  ");
  });

  it("trims line edges and reads NBSP as a space where white-space collapses", () => {
    document.body.innerHTML = `<div id="editor" contenteditable="true" aria-label="Editor" style="white-space: normal"></div>`;
    const editor = document.querySelector<HTMLElement>("#editor")!;
    Object.defineProperty(editor, "isContentEditable", { value: true });
    steps = [];
    const capture = startRecordCapture("rec-editor-collapse", (step) => steps.push(step), {
      captureNavigation: false,
    });

    editor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    editor.innerHTML = "  Alpha\u00a0Beta  ";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    capture.dispose();

    expect(value()).toBe("Alpha Beta");
  });

  it("records nothing for an editor that only holds an empty line", () => {
    recordEditor("<p><br></p>", "<p><br></p>");

    expect(steps).toEqual([]);
  });
});

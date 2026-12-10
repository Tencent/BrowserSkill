// @vitest-environment node
// Opt in with BSK_TEST_CHROME=/path/to/chrome; the suite owns its browser/profile and each test gets a fresh tab.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FrameDocumentInfo, toFrameDocumentHandle } from "@/browser-driver/frame-handles";
import { SessionManager } from "@/session-manager/manager";
import { handleFill, handlePress } from "../interaction";
import { handleObserve } from "../observation";
import { type CdpRunner, createStubCdpRunner } from "../shared";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;

let browserSend: Send;
let closeBrowser: (() => void) | undefined;
let browserRun: Promise<void> | undefined;

if (process.env.BSK_TEST_CHROME) {
  beforeAll(async () => {
    const { withChrome } = await import(
      new URL(
        "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
        import.meta.url,
      ).href
    );
    const ready = Promise.withResolvers<Send>();
    const closed = Promise.withResolvers<void>();
    closeBrowser = () => closed.resolve();
    browserRun = withChrome(
      { executable: process.env.BSK_TEST_CHROME, deviceScale: 1, zoom: 1 },
      async (send: Send) => {
        ready.resolve(send);
        await closed.promise;
      },
    );
    browserRun!.catch(ready.reject);
    browserSend = await ready.promise;
  }, 30_000);
  afterAll(async () => {
    closeBrowser?.();
    await browserRun;
  }, 30_000);
}

async function withFillBrowser(
  {
    background,
    markup,
    window: ownWindow = false,
  }: {
    background: boolean;
    markup: string;
    /** With `background`, a visible page in an unfocused window instead of a hidden tab. */
    window?: boolean;
  },
  run: (h: {
    evaluate: (expression: string) => Promise<unknown>;
    ref: (expression: string) => Promise<void>;
    fill: (
      value: string,
      clearBefore?: boolean,
      signal?: AbortSignal,
      selector?: string,
      ref?: string,
    ) => ReturnType<typeof handleFill>;
    press: (key: string, selector: string) => ReturnType<typeof handlePress>;
    afterCommand: (hook: (method: string, params?: object) => void | Promise<void>) => void;
    activate: () => Promise<void>;
    calls: string[];
    observe: () => ReturnType<typeof handleObserve>;
  }) => Promise<void>,
) {
  const send = browserSend;
  // Closing each target restores the launcher's blank foreground page.
  const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    background,
    ...(ownWindow ? { newWindow: true } : {}),
  });
  try {
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    if (!background) await send("Page.bringToFront", {}, sessionId);
    const evaluate = async (expression: string) => {
      const reply = await send<{ result: { value: unknown }; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        sessionId,
      );
      expect(reply.exceptionDetails).toBeUndefined();
      return reply.result.value;
    };
    await evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
    expect(await evaluate("document.hasFocus()")).toBe(!background);
    const manager = new SessionManager({
      agentWindow: {
        create: async () => ({ windowId: 100, initialTabIds: [] }),
        remove: async () => {},
        ensureActiveTab: async () => 4,
      },
    });
    const ctx = await manager.start("aa11");
    const calls: string[] = [];
    let afterCommand: ((method: string, params?: object) => void | Promise<void>) | undefined;
    const cdp: CdpRunner = createStubCdpRunner({
      send: async (_tabId, method, params) => {
        calls.push(method);
        const result = await send(method, params, sessionId);
        await afterCommand?.(method, params);
        return result as never;
      },
      sendToFrame: (_handle, method, params) => cdp.send(4, method, params),
      getAttachmentId: () => sessionId,
      getFrameDocuments: async () => {
        type FrameTree = { frame: { id: string; loaderId?: string }; childFrames?: FrameTree[] };
        const { frameTree } = await send<{ frameTree: FrameTree }>(
          "Page.getFrameTree",
          {},
          sessionId,
        );
        const frames: FrameDocumentInfo[] = [];
        const visit = async (tree: FrameTree, parentFrameId?: string) => {
          const owner = parentFrameId
            ? await send<{ backendNodeId: number }>(
                "DOM.getFrameOwner",
                { frameId: tree.frame.id },
                sessionId,
              )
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
      },
    });
    const deps = {
      cdp,
      tabsApi: {
        get: async (id: number) => ({ id, windowId: 100, active: !background }) as chrome.tabs.Tab,
        query: async () => [{ id: 4, windowId: 100, active: !background } as chrome.tabs.Tab],
      },
    };
    await run({
      evaluate,
      calls,
      observe: () =>
        handleObserve(manager, { session_id: "aa11" }, { ...deps, conditionalSurfaceProbe: false }),
      afterCommand: (hook) => {
        afterCommand = hook;
      },
      activate: async () => {
        await send("Page.bringToFront", {}, sessionId);
      },
      ref: async (expression) => {
        const { result } = await send<{ result: { objectId: string } }>(
          "Runtime.evaluate",
          { expression },
          sessionId,
        );
        const { node } = await send<{ node: { backendNodeId: number } }>(
          "DOM.describeNode",
          { objectId: result.objectId },
          sessionId,
        );
        await send("Runtime.releaseObject", { objectId: result.objectId }, sessionId);
        ctx.refStore.set("e1", node.backendNodeId, { tabId: 4 });
      },
      fill: (value, clearBefore, signal, selector, ref = "e1") =>
        handleFill(
          manager,
          {
            session_id: "aa11",
            ...(selector ? { selector } : { ref }),
            value,
            clear_before: clearBefore,
          },
          { ...deps, signal },
        ),
      press: (key, selector) => handlePress(manager, { session_id: "aa11", selector, key }, deps),
    });
  } finally {
    await send("Target.closeTarget", { targetId });
  }
}

const { acceptedTargets, rejectedTargets, editorMarkup } = await import(
  new URL(
    "../../../../../evals/browser/cases/regression/fill-editor-roots/fill-editor-roots.fixture.mjs",
    import.meta.url,
  ).href
);

type AcceptedTarget = { name: string; markup: string; steps: [string, boolean, string, string?][] };
type RejectedTarget = { name: string; markup: string };
const guard = '<input id="guard" value="untouched"><p id="outside">outside text</p>';
const outsideTarget = `(() => {
  const body = document.body.cloneNode(true);
  body.querySelector('#target').replaceWith(document.createComment('fill target'));
  return body.innerHTML;
})()`;

const unchangedState = `JSON.stringify({
  html: document.body.innerHTML,
  focus: document.activeElement.id,
  selection: [document.querySelector('#guard').selectionStart, document.querySelector('#guard').selectionEnd],
  scroll: [scrollX, scrollY], events: window.fillEvents
})`;

describe.skipIf(!process.env.BSK_TEST_CHROME)("native controls and editing hosts", () => {
  describe.each([
    ["foreground", false],
    ["background", true],
  ] as const)("%s", (_name, background) => {
    it.each(acceptedTargets as AcceptedTarget[])("fills $name", async ({ markup, steps }) => {
      await withFillBrowser({ background, markup: guard + markup }, async (h) => {
        await h.ref("document.querySelector('#target')");
        const outsideBefore = await h.evaluate(outsideTarget);
        for (const [value, clearBefore, expected, domText] of steps) {
          const result = await h.fill(value, clearBefore);
          expect(
            result,
            JSON.stringify({
              value,
              state: await h.evaluate(
                "({ html: document.querySelector('#target').innerHTML, text: document.querySelector('#target').innerText, content: document.querySelector('#target').textContent })",
              ),
            }),
          ).toMatchObject({ value_length: expected.length });
          expect(await h.evaluate(outsideTarget)).toBe(outsideBefore);
          // innerText exposes line breaks introduced by browser editing, while
          // textContent preserves invisible characters that cleanup must not erase.
          const actual = await h.evaluate(`(() => {
            const t = document.querySelector('#target');
            if (t.matches('input,textarea')) return t.value;
            const selection = document.getSelection();
            selection.selectAllChildren(t);
            const selected = selection.toString();
            selection.removeAllRanges();
            return { text: t.innerText, content: t.textContent, selected };
          })()`);
          if (typeof actual === "string") expect(actual).toBe(expected);
          else {
            const { content, selected } = actual as { content: string; selected: string };
            if (domText !== undefined) expect(content).toBe(domText);
            else expect(selected).toBe(expected);
            if (expected === "\u200b") expect(content).toBe(expected);
          }
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
          expect(await h.evaluate("document.querySelector('#outside').textContent")).toBe(
            "outside text",
          );
        }
      });
    }, 30_000);

    it.each(rejectedTargets as RejectedTarget[])("rejects $name without side effects", async ({
      markup,
    }) => {
      await withFillBrowser(
        { background, markup: guard + '<div style="height:1800px"></div>' + markup },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate(`document.querySelector('#guard').focus(); document.querySelector('#guard').setSelectionRange(1, 3);
          window.fillEvents = []; for (const type of ['focus', 'blur', 'input', 'change']) document.addEventListener(type, e => window.fillEvents.push([type, e.target.id]), true);`);
          const before = await h.evaluate(unchangedState);
          for (const [value, clearBefore] of [
            ["hello", true],
            ["", true],
            ["hello", false],
          ] as const) {
            expect(await h.fill(value, clearBefore)).toMatchObject({
              code: "invalid_params",
              data: { reason: "target_not_fillable" },
            });
            expect(await h.evaluate(unchangedState)).toBe(before);
          }
          expect(h.calls).not.toContain("DOM.focus");
          expect(h.calls).not.toContain("DOM.scrollIntoViewIfNeeded");
          expect(h.calls).not.toContain("Input.insertText");
        },
      );
    }, 30_000);

    it("rejects invalid number values before focus", async () => {
      await withFillBrowser(
        { background, markup: guard + '<input id="target" type="number" value="12">' },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate("document.querySelector('#guard').focus(); window.fillEvents = []");
          const before = await h.evaluate(unchangedState);
          expect(await h.fill("invalid")).toMatchObject({
            code: "invalid_params",
            data: { reason: "fill_value_invalid" },
          });
          expect(await h.evaluate(unchangedState)).toBe(before);
          expect(h.calls).not.toContain("DOM.focus");
        },
      );
    }, 30_000);

    it("accepts maxlength truncation optimistically and reports actual_value", async () => {
      await withFillBrowser(
        { background, markup: guard + '<input id="target" maxlength="3" value="old">' },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          expect(await h.fill("longer")).toMatchObject({
            value_length: 3,
            actual_value: "lon",
            formatted: true,
          });
          expect(await h.evaluate("document.querySelector('#target').value")).toBe("lon");
        },
      );
    }, 30_000);

    it("flags password maxlength truncation with formatted: true without leaking actual_value", async () => {
      await withFillBrowser(
        { background, markup: guard + '<input id="target" type="password" maxlength="6">' },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          const truncated = await h.fill("supersecret");
          expect(truncated).toMatchObject({
            value_length: 6,
            formatted: true,
          });
          expect(truncated).not.toHaveProperty("actual_value");
          expect(JSON.stringify(truncated)).not.toMatch(/supers|supersecret/);
          expect(await h.evaluate("document.querySelector('#target').value")).toBe("supers");

          const exact = await h.fill("secret");
          expect(exact).toMatchObject({ value_length: 6 });
          expect(exact).not.toHaveProperty("formatted");
          expect(exact).not.toHaveProperty("actual_value");
          expect(JSON.stringify(exact)).not.toContain("secret");
          expect(await h.evaluate("document.querySelector('#target').value")).toBe("secret");
        },
      );
    }, 30_000);

    it("uses the same contract for selectors", async () => {
      await withFillBrowser({ background, markup: editorMarkup }, async (h) => {
        expect(await h.fill("hello", true, undefined, "#paragraph")).toMatchObject({
          data: { reason: "target_not_fillable" },
        });
        expect(await h.fill("hello", true, undefined, "#editor")).toMatchObject({
          value_length: 5,
        });
        expect(await h.evaluate("document.querySelector('#editor').textContent")).toBe("hello");
      });
    }, 30_000);

    it("notifies the document when clearing a field in a shadow root", async () => {
      await withFillBrowser({ background, markup: '<div id="host"></div>' }, async (h) => {
        await h.evaluate(`
          const root = document.querySelector('#host').attachShadow({ mode: 'open' });
          root.innerHTML = '<input value="old">';
          window.inputValues = [];
          document.addEventListener('input', event => {
            window.inputValues.push(event.composedPath()[0].value);
          });
        `);
        await h.ref("document.querySelector('#host').shadowRoot.querySelector('input')");
        expect(await h.fill("")).toMatchObject({ value_length: 0 });
        // Clearing notifies once; the completion step no longer repeats it.
        expect(await h.evaluate("window.inputValues")).toEqual([""]);
      });
    });
  });
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("fill lifecycle and discoverability", () => {
  it.each([
    "",
    "true",
    "plaintext-only",
  ])("fills the editor ref from observation: %s", async (attribute) => {
    await withFillBrowser(
      {
        background: false,
        markup: editorMarkup.replace(
          "contenteditable aria-label",
          `contenteditable="${attribute}" aria-label`,
        ),
      },
      async (h) => {
        const observation = await h.observe();
        expect(observation).not.toHaveProperty("code");
        if (!("text" in observation)) throw new Error("observation failed");
        const ref = observation.text.match(/(@e\d+) textbox "Message editor"/)?.[1];
        expect(ref, observation.text).toBeDefined();
        expect(await h.fill("from observation", true, undefined, undefined, ref)).toMatchObject({
          value_length: 16,
        });
        expect(await h.evaluate("document.querySelector('#editor').textContent")).toBe(
          "from observation",
        );
      },
    );
  }, 30_000);

  describe.each([
    "document",
    "shadow",
    "closed-shadow",
    "iframe",
  ] as const)("%s date/time fields", (kind) => {
    it.each([
      ["date", "2026-10-14"],
      ["time", "14:30"],
      ["datetime-local", "2026-10-14T14:30"],
      ["month", "2026-10"],
      ["week", "2026-W42"],
    ] as const)(
      "observes and fills a %s input by ref",
      async (type, value) => {
        const input = `<input id="target" type="${type}" aria-label="Booking field">`;
        const markup =
          kind === "document"
            ? input
            : kind === "shadow" || kind === "closed-shadow"
              ? '<div id="container"></div>'
              : '<iframe id="container"></iframe>';
        await withFillBrowser({ background: false, markup }, async (h) => {
          if (kind !== "document") {
            await h.evaluate(`(() => {
            const container = document.querySelector('#container');
            const root = ${
              kind === "shadow"
                ? "container.attachShadow({ mode: 'open' })"
                : kind === "closed-shadow"
                  ? "container.attachShadow({ mode: 'closed' })"
                  : "container.contentDocument.body"
            };
            root.innerHTML = ${JSON.stringify(input)};
            window.bookingInput = root.querySelector('#target');
          })()`);
          }
          const observation = await h.observe();
          expect(observation).not.toHaveProperty("code");
          if (!("text" in observation)) throw new Error("observation failed");
          const ref = observation.text.match(
            /(@e\d+) (?:Date|DateTime|InputTime) "Booking field"/,
          )?.[1];
          expect(ref, observation.text).toBeDefined();
          expect(await h.fill(value, true, undefined, undefined, ref)).toMatchObject({
            value_length: value.length,
          });
          const valueExpression =
            kind === "document"
              ? "document.querySelector('#target').value"
              : "window.bookingInput.value";
          expect(await h.evaluate(valueExpression)).toBe(value);
          const after = await h.observe();
          if (!("text" in after)) throw new Error("observation failed after fill");
          expect(after.text).toContain(`="${value}"`);
        });
      },
      30_000,
    );
  });

  it.each(["iframe", "shadow"])("fills roots and rejects descendants in %s", async (kind) => {
    await withFillBrowser(
      { background: false, markup: guard + '<div id="container"></div>' },
      async (h) => {
        const markup =
          '<div id="editor" contenteditable="true">old<p id="paragraph">keep</p></div>';
        const root =
          kind === "iframe"
            ? "document.querySelector('iframe').contentDocument"
            : "document.querySelector('#container').shadowRoot";
        await h.evaluate(
          kind === "iframe"
            ? `(() => { const f = document.createElement('iframe'); document.body.append(f); f.contentDocument.body.innerHTML = ${JSON.stringify(markup)}; })()`
            : `document.querySelector('#container').attachShadow({mode:'open'}).innerHTML = ${JSON.stringify(markup)}`,
        );
        await h.ref(`${root}.querySelector('#paragraph')`);
        const before = await h.evaluate(`${root}.querySelector('#editor').innerHTML`);
        expect(await h.fill("wrong")).toMatchObject({ data: { reason: "target_not_fillable" } });
        expect(await h.evaluate(`${root}.querySelector('#editor').innerHTML`)).toBe(before);
        await h.ref(`${root}.querySelector('#editor')`);
        expect(await h.fill("hello")).toMatchObject({ value_length: 5 });
        expect(await h.fill("!", false)).toMatchObject({ value_length: 6 });
        expect(await h.evaluate(`${root}.querySelector('#editor').textContent`)).toBe("hello!");
      },
    );
  }, 30_000);

  // TinyMCE, CKEditor 4 and similar editors make an iframe's <body> the editing host.
  it.each([
    ["while another field has focus", "document.querySelector('#guard').focus()"],
    ["while nothing has focus", "document.activeElement.blur()"],
  ])(
    "fills an iframe body editor %s",
    async (_name, focus) => {
      await withFillBrowser({ background: false, markup: guard }, async (h) => {
        const body = "document.querySelector('iframe').contentDocument.body";
        await h.evaluate(`(() => {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const doc = frame.contentDocument;
        doc.open();
        doc.write('<body contenteditable="true"><p>Existing draft</p></body>');
        doc.close();
      })()`);
        await h.evaluate(focus);
        await h.ref(body);
        expect(await h.fill("Body text")).toMatchObject({ value_length: 9 });
        expect(await h.evaluate(`${body}.textContent`)).toBe("Body text");
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        expect(await h.fill(" more", false)).toMatchObject({ value_length: 14 });
        expect(await h.evaluate(`${body}.textContent`)).toBe("Body text more");
      });
    },
    30_000,
  );

  it.each([
    ["DOM.resolveNode", "old"],
    ["selected", "old"],
    ["Input.insertText", "hello"],
    ["finalized", "hello"],
  ])(
    "cancels after %s without leaving temporary content",
    async (phase, expected) => {
      await withFillBrowser(
        { background: false, markup: guard + '<div id="target" contenteditable="true">old</div>' },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          const controller = new AbortController();
          h.afterCommand((method, params) => {
            const script = params as {
              functionDeclaration?: string;
              arguments?: { value: unknown }[];
            };
            const declaration = script?.functionDeclaration ?? "";
            const matched =
              method === phase ||
              (phase === "selected" &&
                declaration.startsWith("function(before, placeCaret") &&
                script.arguments?.[1].value === true) ||
              (phase === "finalized" && declaration.includes("new Event('change'"));
            if (matched) controller.abort();
          });
          expect(await h.fill("hello", true, controller.signal)).toMatchObject({
            code: "cancelled",
          });
          expect(await h.evaluate("document.querySelector('#target').textContent")).toBe(expected);
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
          expect(h.calls.filter((method) => method === "Runtime.releaseObject")).toHaveLength(1);
          if (expected !== "hello") expect(h.calls).not.toContain("Input.insertText");
        },
      );
    },
    30_000,
  );

  it.each([
    "focus",
    "input",
    "change",
  ])("does not report success when a %s handler replaces the editor", async (event) => {
    await withFillBrowser(
      { background: false, markup: guard + '<div id="target" contenteditable="true">old</div>' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`document.querySelector('#target').addEventListener(${JSON.stringify(event)}, event => {
        const replacement = event.target.cloneNode(true); replacement.textContent = 'replacement'; event.target.replaceWith(replacement);
      }, {once:true})`);
        expect(await h.fill("hello")).toHaveProperty("code");
        expect(await h.evaluate("document.querySelector('#target').textContent")).toBe(
          "replacement",
        );
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        // The editor's first input and change events come from the write itself.
        if (event === "focus") expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);

  it("rechecks a root that becomes a descendant during focus", async () => {
    await withFillBrowser(
      {
        background: false,
        markup: guard + '<div id="wrapper"><div id="target" contenteditable="true">old</div></div>',
      },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(
          "document.querySelector('#target').addEventListener('focus', () => document.querySelector('#wrapper').contentEditable = 'true', {once:true})",
        );
        expect(await h.fill("hello")).toMatchObject({ data: { reason: "target_not_fillable" } });
        expect(await h.evaluate("document.querySelector('#target').textContent")).toBe("old");
        expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("fill focus changes", () => {
  it.each([
    ["input", "hidden tab", '<input id="target" value="old">', "value"],
    ["textarea", "hidden tab", '<textarea id="target">old</textarea>', "value"],
    [
      "contenteditable",
      "hidden tab",
      '<div id="target" contenteditable="true">old</div>',
      "textContent",
    ],
    ["input", "unfocused window", '<input id="target" value="old">', "value"],
    [
      "contenteditable",
      "unfocused window",
      '<div id="target" contenteditable="true">old</div>',
      "textContent",
    ],
  ] as const)(
    "clears focus-initialized defaults on a background non-empty %s fill in a %s",
    async (_name, where, markup, field) => {
      const ownWindow = where === "unfocused window";
      await withFillBrowser(
        { background: true, window: ownWindow, markup: guard + markup },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate(`(() => {
            const target = document.querySelector('#target');
            target.addEventListener('focus', () => {
              target.${field} = 'default';
              target.dataset.focusInitialized = 'true';
            });
          })()`);
          expect(await h.fill("hello")).toMatchObject({ value_length: 5, actual_value: "hello" });
          expect(
            await h.evaluate("document.querySelector('#target').dataset.focusInitialized"),
          ).toBe("true");
          expect(await h.evaluate(`document.querySelector('#target').${field}`)).toBe("hello");
          await h.activate();
          expect(await h.evaluate(`document.querySelector('#target').${field}`)).toBe("hello");
        },
      );
    },
    30_000,
  );

  it.each([
    ["input", '<input id="target" value="old">'],
    ["date", '<input id="target" type="date" value="2026-01-01">'],
    ["contenteditable", '<div id="target" contenteditable="true">old</div>'],
  ] as const)(
    "flushes focus in an unfocused window on a %s without key or pointer events the page can see",
    async (name, markup) => {
      await withFillBrowser(
        { background: true, window: true, markup: guard + markup },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate(`(() => {
          window.seen = [];
          for (const type of ['keydown', 'keyup', 'keypress', 'pointermove', 'mousemove',
            'pointerover', 'mouseover', 'pointerout', 'mouseout']) {
            window.addEventListener(type, (event) => window.seen.push(type + ':' + event.isTrusted), true);
          }
          // One-time-code fields often move focus to the next box on keyup.
          document.querySelector('#target').addEventListener('keyup', () => {
            document.querySelector('#guard').focus();
          });
        })()`);
          const value = name === "date" ? "2026-10-14" : "4";
          expect(await h.fill(value)).toMatchObject({ value_length: value.length });
          expect(
            await h.evaluate(
              `document.querySelector('#target').${name === "contenteditable" ? "textContent" : "value"}`,
            ),
          ).toBe(value);
          expect(await h.evaluate("window.seen")).toEqual([]);
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        },
      );
    },
    30_000,
  );

  it("does not clear a background text input when deferred focus moves away", async () => {
    await withFillBrowser(
      { background: true, markup: guard + '<input id="target" value="old">' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`document.querySelector('#target').addEventListener('focus', () => {
          document.querySelector('#guard').focus();
        })`);
        expect(await h.fill("")).toMatchObject({ data: { reason: "fill_focus_lost" } });
        expect(await h.evaluate("document.querySelector('#target').value")).toBe("old");
      },
    );
  }, 30_000);

  it("does not type into or delete from another input when deferred background focus redirects", async () => {
    await withFillBrowser(
      {
        background: true,
        markup: guard + '<input id="target" type="password" value="old-secret">',
      },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`document.querySelector('#target').addEventListener('focus', () => {
          const g = document.querySelector('#guard');
          g.focus();
          g.select();
        })`);
        const result = await h.fill("super-secret-password");
        expect(result).toMatchObject({ data: { reason: "fill_focus_lost" } });
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        expect(await h.evaluate("document.querySelector('#target').value")).toBe("old-secret");
        expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);

  it.each([
    false,
    true,
  ])("stops when focus changes after root caret placement (background=%s)", async (background) => {
    await withFillBrowser(
      { background, markup: guard + '<div id="target" contenteditable="true">old</div>' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        h.afterCommand(async (method, params) => {
          const script = params as {
            functionDeclaration?: string;
            arguments?: { value: unknown }[];
          };
          if (
            method === "Runtime.callFunctionOn" &&
            script.functionDeclaration?.startsWith("function(before, placeCaret") &&
            script.arguments?.[1].value === true
          ) {
            await h.evaluate("document.querySelector('#guard').focus()");
          }
        });
        expect(await h.fill("hello", false)).toMatchObject({ data: { reason: "fill_focus_lost" } });
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        expect(await h.evaluate("document.querySelector('#target').textContent")).toBe("old");
        expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("date-like fill regressions", () => {
  it("keeps a background date fill after the tab becomes active", async () => {
    await withFillBrowser(
      { background: true, markup: guard + '<input id="target" type="date">' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`(() => {
          const target = document.querySelector('#target');
          target.addEventListener('focus', () => {
            target.value = '2026-01-01';
            target.dataset.focusInitialized = 'true';
          });
        })()`);
        expect(await h.fill("2026-10-14")).toMatchObject({ value_length: 10 });
        expect(await h.evaluate("document.querySelector('#target').dataset.focusInitialized")).toBe(
          "true",
        );
        expect(await h.evaluate("document.querySelector('#target').value")).toBe("2026-10-14");
        await h.activate();
        expect(await h.evaluate("document.hasFocus()")).toBe(true);
        expect(await h.evaluate("document.querySelector('#target').value")).toBe("2026-10-14");
        expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);

  it.each([
    ["date", "2026-10-14"],
    ["time", "14:30"],
    ["datetime-local", "2026-10-14T14:30"],
    ["month", "2026-10"],
    ["week", "2026-W42"],
  ] as const)(
    "keeps a background %s clear after deferred focus and tab activation",
    async (type, defaultValue) => {
      await withFillBrowser(
        {
          background: true,
          markup: guard + `<input id="target" type="${type}" value="${defaultValue}">`,
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate(`window.fillEvents = [];
            const target = document.querySelector('#target');
            target.addEventListener('focus', () => {
              target.value = '${defaultValue}';
              window.fillEvents.push('focus:' + target.value);
            });
            target.addEventListener('input', () => {
              window.fillEvents.push('input:' + target.value);
            });`);
          expect(await h.fill("")).toMatchObject({ value_length: 0 });
          expect(await h.evaluate("document.querySelector('#target').value")).toBe("");
          expect(await h.evaluate("window.fillEvents")).toEqual([
            `focus:${defaultValue}`,
            "input:",
          ]);
          await h.activate();
          expect(await h.evaluate("document.querySelector('#target').value")).toBe("");
          expect(
            h.calls.some(
              (method) =>
                method === "Input.dispatchMouseEvent" || method === "Input.dispatchKeyEvent",
            ),
          ).toBe(true);
          expect(h.calls).not.toContain("Input.insertText");
        },
      );
    },
    30_000,
  );

  it("does not clear a background date input before deferred focus redirects away", async () => {
    await withFillBrowser(
      { background: true, markup: guard + '<input id="target" type="date" value="2026-10-14">' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`document.querySelector('#target').addEventListener('focus', () => {
          document.querySelector('#guard').focus();
        })`);
        expect(await h.fill("2026-12-31")).toMatchObject({ data: { reason: "fill_focus_lost" } });
        expect(await h.evaluate("document.querySelector('#target').value")).toBe("2026-10-14");
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
      },
    );
  }, 30_000);

  it.each([
    ["date", "2026-10-14", "2026-10-15"],
    ["time", "12:34", ":56"],
    ["week", "2026-W42", ""],
  ] as const)(
    "rejects --no-clear on a %s input without side effects",
    async (type, initial, value) => {
      await withFillBrowser(
        {
          background: false,
          markup: guard + `<input id="target" type="${type}" step="1" value="${initial}">`,
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate("document.querySelector('#guard').focus(); window.fillEvents = []");
          const before = await h.evaluate(unchangedState);
          expect(await h.fill(value, false)).toMatchObject({
            code: "invalid_params",
            data: { reason: "fill_value_invalid" },
          });
          expect(await h.evaluate(unchangedState)).toBe(before);
          expect(await h.evaluate("document.querySelector('#target').value")).toBe(initial);
          expect(h.calls).not.toContain("DOM.focus");
        },
      );
    },
    30_000,
  );

  it.each([
    ["date", 'min="2026-01-01" max="2026-12-31"', "2027-01-01", "min 2026-01-01, max 2026-12-31"],
    ["date", 'min="2026-01-01" max="2026-12-31"', "2025-12-31", "min 2026-01-01, max 2026-12-31"],
    ["time", 'min="09:00" max="18:00"', "18:30", "min 09:00, max 18:00"],
    ["time", 'min="22:00" max="02:00"', "12:00", "min 22:00, max 02:00"],
    ["datetime-local", 'max="2026-10-14T12:00"', "2026-10-14T12:01", "max 2026-10-14T12:00"],
    ["month", 'min="2026-03"', "2026-02", "min 2026-03"],
    ["week", 'max="2026-W10"', "2026-W42", "max 2026-W10"],
  ] as const)(
    "rejects an out-of-range %s value (%s) before focus",
    async (type, attrs, value, bounds) => {
      await withFillBrowser(
        {
          background: false,
          markup: guard + `<input id="target" type="${type}" ${attrs}>`,
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          await h.evaluate("document.querySelector('#guard').focus(); window.fillEvents = []");
          const before = await h.evaluate(unchangedState);
          expect(await h.fill(value)).toMatchObject({
            code: "invalid_params",
            data: { reason: "fill_value_invalid" },
            message: expect.stringContaining(`(${bounds})`),
          });
          expect(await h.evaluate(unchangedState)).toBe(before);
          expect(h.calls).not.toContain("DOM.focus");
        },
      );
    },
    30_000,
  );

  it.each([
    ["date", 'min="2026-01-01" max="2026-12-31"', "2026-12-31"],
    ["date", 'min="2026-01-01" max="2026-12-31"', "2026-01-01"],
    ["time", 'min="22:00" max="02:00"', "23:30"],
    ["week", 'min="2026-W10" max="2026-W42"', "2026-W42"],
  ] as const)(
    "fills an in-range %s value (%s) %s",
    async (type, attrs, value) => {
      await withFillBrowser(
        { background: false, markup: guard + `<input id="target" type="${type}" ${attrs}>` },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          expect(await h.fill(value)).toMatchObject({ value_length: value.length });
          expect(await h.evaluate("document.querySelector('#target').value")).toBe(value);
        },
      );
    },
    30_000,
  );

  it.each([
    ["date", "2026-10-14"],
    ["time", "14:30"],
    ["datetime-local", "2026-10-14T14:30"],
    ["month", "2026-10"],
    ["week", "2026-W42"],
  ] as const)(
    "notifies a shadow host when filling %s",
    async (type, value) => {
      await withFillBrowser(
        { background: false, markup: guard + '<div id="host"></div>' },
        async (h) => {
          await h.evaluate(`(() => {
          const host = document.querySelector('#host');
          const root = host.attachShadow({ mode: 'open' });
          root.innerHTML = '<input id="target" type="${type}">';
          window.hostInputEvents = [];
          host.addEventListener('input', (event) => {
            window.hostInputEvents.push({
              composed: event.composed,
              value: root.querySelector('#target').value,
            });
          });
        })()`);
          await h.ref("document.querySelector('#host').shadowRoot.querySelector('#target')");
          expect(await h.fill(value)).toMatchObject({ value_length: value.length });
          expect(
            await h.evaluate(
              "document.querySelector('#host').shadowRoot.querySelector('#target').value",
            ),
          ).toBe(value);
          expect(await h.evaluate("window.hostInputEvents")).toEqual([
            { composed: true, value: "" },
            { composed: true, value },
          ]);
          expect(h.calls).not.toContain("Input.insertText");
        },
      );
    },
    30_000,
  );

  it.each([
    ["text", "hello"],
    ["date", "2026-10-14"],
  ] as const)(
    "does not duplicate a shadow component's forwarded change for %s",
    async (type, value) => {
      await withFillBrowser({ background: false, markup: '<div id="host"></div>' }, async (h) => {
        await h.evaluate(`(() => {
        const host = document.querySelector('#host');
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<input id="target" type="${type}">';
        window.hostChanges = 0;
        root.querySelector('#target').addEventListener('change', () => {
          host.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        });
        host.addEventListener('change', () => window.hostChanges++);
      })()`);
        await h.ref("document.querySelector('#host').shadowRoot.querySelector('#target')");
        expect(await h.fill(value)).toMatchObject({ value_length: value.length });
        expect(await h.evaluate("window.hostChanges")).toBe(1);
      });
    },
    30_000,
  );
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("fill caret validation", () => {
  it.each([
    [
      "nested text",
      "<p><strong>old</strong></p>",
      "editor.querySelector('strong').firstChild",
      "3",
      "old",
    ],
    ["empty paragraph", "<p><br></p>", "editor.firstChild", "0", ""],
    ["inline padding break", "old<br>", "editor.firstChild", "3", "old"],
  ])(
    "appends after an editor normalizes its end caret into %s",
    async (_name: string, content: string, node: string, offset: string, before: string) => {
      await withFillBrowser(
        {
          background: false,
          markup:
            guard +
            `<div id="target" contenteditable="true" style="white-space:pre-wrap">${content}</div>`,
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          h.afterCommand(async (method, params) => {
            const script = params as {
              functionDeclaration?: string;
              arguments?: { value: unknown }[];
            };
            if (
              method === "Runtime.callFunctionOn" &&
              script.functionDeclaration?.startsWith("function(before, placeCaret") &&
              script.arguments?.[1].value === true
            ) {
              await h.evaluate(`(() => {
              const editor = document.querySelector('#target');
              document.getSelection().collapse(${node}, ${offset});
            })()`);
            }
          });
          expect(await h.fill("hello", false)).toMatchObject({ value_length: before.length + 5 });
          expect(await h.evaluate("document.querySelector('#target').textContent")).toBe(
            `${before}hello`,
          );
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
          expect(h.calls.filter((method) => method === "Input.insertText")).toHaveLength(1);
        },
      );
    },
    30_000,
  );

  it.each([
    true,
    false,
  ])("fills an empty ProseMirror editor with a noneditable placeholder (clear=%s)", async (clearBefore) => {
    const value = "第一段正文。";
    await withFillBrowser(
      {
        background: false,
        markup:
          guard +
          '<div id="target" class="ProseMirror" contenteditable="true" style="white-space:pre-wrap"></div>',
      },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`(() => {
            const editor = document.querySelector('#target');
            const placeholder = () => {
              if (editor.textContent === '') editor.innerHTML = '<p><span class="syl-placeholder ProseMirror-widget" contenteditable="false" style="position:absolute;user-select:none;pointer-events:none">请输入正文</span><img class="ProseMirror-separator" alt=""><br class="ProseMirror-trailingBreak"></p>';
            };
            placeholder();
            editor.addEventListener('input', () => {
              placeholder();
              const widget = editor.querySelector('.ProseMirror-widget');
              if (widget && editor.textContent !== widget.textContent) {
                widget.remove();
                editor.querySelector('.ProseMirror-separator')?.remove();
                editor.querySelector('.ProseMirror-trailingBreak')?.remove();
              }
            });
            document.addEventListener('selectionchange', () => {
              const selection = document.getSelection();
              if (selection?.isCollapsed && selection.anchorNode === editor &&
                  selection.anchorOffset === editor.childNodes.length &&
                  editor.querySelector('.ProseMirror-widget'))
                selection.collapse(editor.firstChild, 1);
            });
          })()`);
        h.afterCommand(async (method, params) => {
          const script = params as {
            functionDeclaration?: string;
            arguments?: { value: unknown }[];
          };
          if (
            method === "Runtime.callFunctionOn" &&
            script.functionDeclaration?.startsWith("function(before, placeCaret") &&
            script.arguments?.[1].value === true
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(await h.fill(value, clearBefore)).toMatchObject({ value_length: value.length });
        expect(await h.evaluate("document.querySelector('#target').innerText")).toBe(value);
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        expect(h.calls.filter((method) => method === "Input.insertText")).toHaveLength(1);
      },
    );
  }, 30_000);

  it("replaces existing text in a ProseMirror editor that restores a placeholder widget when cleared", async () => {
    const value = "替换后的正文。";
    await withFillBrowser(
      {
        background: false,
        markup:
          guard +
          '<div id="target" class="ProseMirror" contenteditable="true" style="white-space:pre-wrap"><p>旧正文</p></div>',
      },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`(() => {
            const editor = document.querySelector('#target');
            editor.addEventListener('input', () => {
              if (editor.textContent === '') {
                editor.innerHTML = '<p><span class="syl-placeholder ProseMirror-widget" contenteditable="false" style="position:absolute;user-select:none;pointer-events:none">请输入正文</span><img class="ProseMirror-separator" alt=""><br class="ProseMirror-trailingBreak"></p>';
              } else {
                const widget = editor.querySelector('.ProseMirror-widget');
                if (widget && editor.textContent !== widget.textContent) {
                  widget.remove();
                  editor.querySelector('.ProseMirror-separator')?.remove();
                  editor.querySelector('.ProseMirror-trailingBreak')?.remove();
                }
              }
            });
            document.addEventListener('selectionchange', () => {
              const selection = document.getSelection();
              if (selection?.isCollapsed && selection.anchorNode === editor &&
                  selection.anchorOffset === editor.childNodes.length &&
                  editor.querySelector('.ProseMirror-widget'))
                selection.collapse(editor.firstChild, 1);
            });
          })()`);
        expect(await h.fill(value, true)).toMatchObject({ value_length: value.length });
        expect(await h.evaluate("document.querySelector('#target').innerText")).toBe(value);
        expect(await h.fill("", true)).toMatchObject({ value_length: 0 });
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
      },
    );
  }, 30_000);

  it("replaces a draft after selection synchronization in an empty rich-text paragraph", async () => {
    const value = "A long message for the editor. ".repeat(40);
    await withFillBrowser(
      {
        background: false,
        markup:
          guard +
          '<div id="target" contenteditable="true" style="white-space:pre-wrap"><p>existing draft</p></div>',
      },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`(() => {
          const editor = document.querySelector('#target');
          editor.addEventListener('input', () => {
            if (!editor.textContent) editor.innerHTML = '<p><br></p>';
          });
          document.addEventListener('selectionchange', () => {
            const selection = document.getSelection();
            if (selection?.isCollapsed && selection.anchorNode === editor &&
                selection.anchorOffset === editor.childNodes.length && !editor.textContent)
              selection.collapse(editor.firstChild, 0);
          });
        })()`);
        h.afterCommand(async (method, params) => {
          const script = params as {
            functionDeclaration?: string;
            arguments?: { value: unknown }[];
          };
          if (
            method === "Runtime.callFunctionOn" &&
            script.functionDeclaration?.startsWith("function(before, placeCaret") &&
            script.arguments?.[1].value === true
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(await h.fill(value)).toMatchObject({ value_length: value.length });
        expect(await h.evaluate("document.querySelector('#target').textContent")).toBe(value);
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        expect(h.calls.filter((method) => method === "Input.insertText")).toHaveLength(1);
      },
    );
  }, 30_000);

  it.each([
    ["text in the middle", "<p>old</p>", "editor.firstChild.firstChild", "1"],
    ["before an image", '<p>old<img alt=""></p>', "editor.firstChild.firstChild", "3"],
    [
      "before a document image carrying the separator class",
      '<p><img class="ProseMirror-separator" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""></p>',
      "editor.firstChild",
      "0",
    ],
    ["inside an image", '<p>old<img alt=""></p>', "editor.querySelector('img')", "0"],
    ["before two line breaks", "<p>old<br><br></p>", "editor.firstChild.firstChild", "3"],
    ["before empty line breaks", "<p><br><br></p>", "editor.firstChild", "0"],
    [
      "before text next to a widget",
      '<p><span class="ProseMirror-widget" contenteditable="false">placeholder</span>old</p>',
      "editor.firstChild",
      "1",
    ],
    [
      "before multiple line breaks next to a widget",
      '<p><span class="ProseMirror-widget" contenteditable="false">placeholder</span><br><br></p>',
      "editor.firstChild",
      "1",
    ],
    ["before another block", "<p>old</p><p><br></p>", "editor.firstChild.firstChild", "3"],
    ["before a separate break", "<p>old</p><br>", "editor.firstChild.firstChild", "3"],
    [
      "inside a noneditable atom",
      '<p>old<span contenteditable="false">atom</span></p>',
      "editor.querySelector('span').firstChild",
      "4",
    ],
    [
      "inside an independent editing host",
      '<p>old<span contenteditable="false"><span contenteditable="true">inner</span></span></p>',
      "editor.querySelector('[contenteditable=true]').firstChild",
      "5",
    ],
  ])(
    "refuses an editor caret moved %s",
    async (_name: string, content: string, node: string, offset: string) => {
      await withFillBrowser(
        {
          background: false,
          markup:
            guard +
            `<div id="target" class="ProseMirror" contenteditable="true" style="white-space:pre-wrap">${content}</div>`,
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          const before = await h.evaluate("document.querySelector('#target').innerHTML");
          h.afterCommand(async (method, params) => {
            const script = params as {
              functionDeclaration?: string;
              arguments?: { value: unknown }[];
            };
            if (
              method === "Runtime.callFunctionOn" &&
              script.functionDeclaration?.startsWith("function(before, placeCaret") &&
              script.arguments?.[1].value === true
            ) {
              await h.evaluate(`(() => {
              const editor = document.querySelector('#target');
              document.getSelection().collapse(${node}, ${offset});
            })()`);
            }
          });
          expect(await h.fill("hello", false)).toMatchObject({
            data: { reason: "fill_focus_lost" },
          });
          expect(await h.evaluate("document.querySelector('#target').innerHTML")).toBe(before);
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
          expect(h.calls).not.toContain("Input.insertText");
        },
      );
    },
    30_000,
  );

  it("stops if page code moves the caret within the same editor", async () => {
    await withFillBrowser(
      { background: false, markup: guard + '<div id="target" contenteditable="true">old</div>' },
      async (h) => {
        await h.ref("document.querySelector('#target')");
        h.afterCommand(async (method, params) => {
          const script = params as {
            functionDeclaration?: string;
            arguments?: { value: unknown }[];
          };
          if (
            method === "Runtime.callFunctionOn" &&
            script.functionDeclaration?.startsWith("function(before, placeCaret") &&
            script.arguments?.[1].value === true
          ) {
            await h.evaluate(
              "document.getSelection().collapse(document.querySelector('#target'), 0)",
            );
          }
        });
        expect(await h.fill("hello", false)).toMatchObject({ data: { reason: "fill_focus_lost" } });
        expect(await h.evaluate("document.querySelector('#target').textContent")).toBe("old");
        expect(h.calls).not.toContain("Input.insertText");
      },
    );
  }, 30_000);

  it.each([
    ["onto its text", "editor.firstChild.firstChild, 0, editor.lastChild.firstChild, 6", true],
    ["to the last line", "editor.lastChild.firstChild, 0, editor.lastChild.firstChild, 6", false],
    ["to a caret", "editor, 0, editor, 0", false],
  ] as const)(
    "checks an editor selection moved %s before replacing its text",
    async (_name, extent, replaced) => {
      await withFillBrowser(
        {
          background: false,
          markup: guard + '<div id="target" contenteditable="true"><p>old</p><p>second</p></div>',
        },
        async (h) => {
          await h.ref("document.querySelector('#target')");
          const before = await h.evaluate("document.querySelector('#target').innerHTML");
          h.afterCommand(async (method, params) => {
            const script = params as {
              functionDeclaration?: string;
              arguments?: { value: unknown }[];
            };
            if (
              method === "Runtime.callFunctionOn" &&
              script.functionDeclaration?.startsWith("function(before, placeCaret") &&
              script.arguments?.[1].value === true
            ) {
              await h.evaluate(`(() => {
              const editor = document.querySelector('#target');
              document.getSelection().setBaseAndExtent(${extent});
            })()`);
            }
          });
          if (replaced) {
            expect(await h.fill("hello")).toMatchObject({ value_length: 5, actual_value: "hello" });
            expect(await h.evaluate("document.querySelector('#target').innerText")).toBe("hello");
          } else {
            expect(await h.fill("hello")).toMatchObject({ data: { reason: "fill_focus_lost" } });
            expect(await h.evaluate("document.querySelector('#target').innerHTML")).toBe(before);
            expect(h.calls).not.toContain("Input.insertText");
          }
          expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
        },
      );
    },
    30_000,
  );
});

// Like Draft.js (X's post box), the editor keeps its text in a model and renders
// it into nodes it owns, and keeps rendering into them after a page removes them.
// It maps the DOM selection into the model, applies typed text from textInput
// (React's onBeforeInput), and on input only reconciles the leaf at the caret.
const draftEditor = (initial: string) => `(() => {
  const editor = document.querySelector('#target');
  const draft = window.draft = { text: ${JSON.stringify(initial)}, start: 0, end: 0, errors: [] };
  editor.innerHTML = '<div data-contents="true"><div data-block="true" data-offset-key="a-0-0">' +
    '<div data-offset-key="a-0-0"><span data-offset-key="a-0-0"></span></div></div></div>';
  const leaf = editor.querySelector('span');
  const render = () => {
    const node = document.createElement(draft.text ? 'span' : 'br');
    node.dataset.text = 'true';
    if (draft.text) node.textContent = draft.text;
    leaf.replaceChildren(node);
  };
  render();
  const point = (node, offset) => {
    if (node === editor) {
      if (!editor.firstElementChild?.matches('[data-contents]')) return null;
      return offset === 0 ? 0 : draft.text.length;
    }
    const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!editor.contains(element?.closest('[data-offset-key]'))) return null;
    return node.nodeType === Node.TEXT_NODE ? offset : offset === 0 ? 0 : draft.text.length;
  };
  document.addEventListener('selectionchange', () => {
    const selection = document.getSelection();
    if (document.activeElement !== editor || !selection.rangeCount) return;
    const anchor = point(selection.anchorNode, selection.anchorOffset);
    const focus = point(selection.focusNode, selection.focusOffset);
    if (anchor === null || focus === null) return void draft.errors.push('selectionchange');
    draft.start = Math.min(anchor, focus);
    draft.end = Math.max(anchor, focus);
  });
  let pending;
  editor.addEventListener('textInput', (event) => {
    const text = draft.text.slice(0, draft.start) + event.data + draft.text.slice(draft.end);
    const caret = draft.start + event.data.length;
    if (draft.start === draft.end && draft.start > 0) {
      pending = { text, start: caret, end: caret };
      return;
    }
    // A replacement, or text at the start of a leaf, is rendered by the editor.
    event.preventDefault();
    Object.assign(draft, { text, start: caret, end: caret });
    render();
    if (editor.contains(leaf)) document.getSelection().collapse(leaf.firstChild.firstChild, caret);
  });
  editor.addEventListener('input', () => {
    if (pending) Object.assign(draft, pending);
    pending = undefined;
    const anchor = document.getSelection().anchorNode;
    const element = anchor?.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;
    const owner = element?.closest('[data-offset-key]');
    if (!editor.contains(owner)) return void draft.errors.push('input');
    draft.text = owner.textContent;
  });
})()`;

describe.skipIf(!process.env.BSK_TEST_CHROME)("fill editors that keep their own model", () => {
  it.each([
    "old draft",
    "",
  ])("replaces the text of a Draft.js-style editor that starts with %j", async (initial) => {
    await withFillBrowser(
      {
        background: false,
        markup: `${guard}<div id="target" contenteditable="true" style="white-space:pre-wrap"></div>`,
      },
      async (h) => {
        await h.evaluate(draftEditor(initial));
        await h.ref("document.querySelector('#target')");
        for (const [value, clearBefore, expected] of [
          ["hello", true, "hello"],
          ["bye", true, "bye"],
          ["!", false, "bye!"],
        ] as const) {
          const result = await h.fill(value, clearBefore);
          const editor = await h.evaluate(
            "({ model: draft.text, dom: document.querySelector('#target').innerText, errors: draft.errors })",
          );
          expect({ result, editor }).toMatchObject({
            result: { value_length: expected.length, actual_value: expected },
            editor: { model: expected, dom: expected, errors: [] },
          });
          expect(result).not.toHaveProperty("formatted");
        }
        expect(await h.evaluate("document.querySelector('#guard').value")).toBe("untouched");
      },
    );
  }, 30_000);
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("fill native event deduplication", () => {
  it.each([
    ["input append", '<input id="target">', "value", "hello", false, ["hello"]],
    ["input clear", '<input id="target" value="old">', "value", "hello", true, ["", "hello"]],
    ["input clear to empty", '<input id="target" value="old">', "value", "", true, [""]],
    ["textarea append", '<textarea id="target"></textarea>', "value", "hello", false, ["hello"]],
    [
      "contenteditable append",
      '<div id="target" contenteditable="true"></div>',
      "textContent",
      "hello",
      false,
      ["hello"],
    ],
    // The inserted text replaces the selected text in one edit.
    [
      "contenteditable clear",
      '<div id="target" contenteditable="true">old</div>',
      "textContent",
      "hello",
      true,
      ["hello"],
    ],
    [
      "contenteditable clear to empty",
      '<div id="target" contenteditable="true">old</div>',
      "textContent",
      "",
      true,
      [""],
    ],
  ] as const)(
    "does not duplicate the native input for %s",
    async (_name, markup, field, value, clearBefore, expected) => {
      await withFillBrowser({ background: false, markup: guard + markup }, async (h) => {
        await h.ref("document.querySelector('#target')");
        await h.evaluate(`window.fillInputs = [];
          document.querySelector('#target').addEventListener('input', (event) => {
            window.fillInputs.push(event.target.${field});
          });`);
        expect(await h.fill(value, clearBefore)).toMatchObject({ value_length: value.length });
        expect(await h.evaluate("window.fillInputs")).toEqual(expected);
      });
    },
    30_000,
  );
});

describe.skipIf(!process.env.BSK_TEST_CHROME)("press with Shift", () => {
  it.each([
    ["Shift+a", "A"],
    ["Shift+1", "!"],
    ["Shift+;", ":"],
    ["Shift+A", "A"],
    ["a", "a"],
    ["A", "A"],
  ])(
    "types the shifted character for %s",
    async (key, typed) => {
      await withFillBrowser(
        { background: false, markup: '<textarea id="target"></textarea>' },
        async (h) => {
          await h.evaluate(`window.pressKeys = [];
          document.querySelector('#target').addEventListener('keydown', (event) => {
            window.pressKeys.push([event.key, event.code, event.shiftKey]);
          });`);
          const shift = key.startsWith("Shift+");
          expect(await h.press(key, "#target")).toMatchObject({
            key: typed,
            modifiers: shift ? ["shift"] : [],
          });
          expect(await h.evaluate("document.querySelector('#target').value")).toBe(typed);
          const [[eventKey, code, shiftKey]] = (await h.evaluate("window.pressKeys")) as [
            string,
            string,
            boolean,
          ][];
          expect([eventKey, shiftKey]).toEqual([typed, shift]);
          expect(code).toBe(
            key.includes("1") ? "Digit1" : key.includes(";") ? "Semicolon" : "KeyA",
          );
        },
      );
    },
    30_000,
  );
});

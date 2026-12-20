// @vitest-environment node
// Opt in with BSK_TEST_CHROME; the fixture owns its browser, profile and server.
import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  type FrameDocumentGraph,
  toFrameDocumentHandle,
  toRootFrameHandle,
} from "@/browser-driver/frame-handles";
import { pointerTargetValidator } from "@/cooperation/pointer-target";
import { SessionManager } from "@/session-manager/manager";
import { handleClick } from "../interaction";
import { type CdpRunner, createStubCdpRunner } from "../shared";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;
type TreeNode = { frame: { id: string; url?: string }; childFrames?: TreeNode[] };

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "keeps selector hits inside their document and clicks frame refs through checked ancestors",
  async () => {
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      const button = `<button id="button" style="width:100%;height:100%">Frame button</button>
        <script>window.clicks=0;document.querySelector('button').onclick=()=>clicks++;</script>`;
      response.end(
        request.url === "/child"
          ? `<!doctype html><style>html,body{margin:0;height:100%}</style>${button}`
          : `<!doctype html><style>
              body{margin:0}#plain{height:40px}#container{width:400px;height:150px}
              iframe{display:block;width:400px;height:150px;border:0}
              #cover{display:none;position:fixed;inset:0;background:white;z-index:2}
            </style>
            <button id="plain">Plain button</button>
            <div id="container"><iframe id="same" src="/child"></iframe></div>
            <iframe id="cross" src="http://localhost:${(server.address() as { port: number }).port}/child"></iframe>
            <div id="cover"></div>
            <script>window.clicks=0;document.querySelector('#plain').onclick=()=>clicks++;</script>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const { withChrome } = await import(
        new URL(
          "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );
      await withChrome(
        { executable: process.env.BSK_TEST_CHROME, deviceScale: 1, zoom: 1 },
        async (send: Send) => {
          const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
            url: `http://127.0.0.1:${port}/`,
          });
          const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          const local = <T = Record<string, unknown>>(method: string, params?: object) =>
            send<T>(method, params, sessionId);
          const evaluate = async <T>(expression: string, childSession = sessionId) => {
            const reply = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
              "Runtime.evaluate",
              { expression, returnByValue: true },
              childSession,
            );
            expect(reply.exceptionDetails).toBeUndefined();
            return reply.result.value;
          };
          await expect
            .poll(() =>
              evaluate(
                "document.querySelector('#same')?.contentDocument?.querySelector('#button') != null",
              ),
            )
            .toBe(true);
          let crossTarget: { targetId: string; type: string; url: string } | undefined;
          await expect
            .poll(async () => {
              const { targetInfos } = await send<{
                targetInfos: NonNullable<typeof crossTarget>[];
              }>("Target.getTargets");
              crossTarget = targetInfos.find(
                (target) =>
                  target.type === "iframe" && target.url === `http://localhost:${port}/child`,
              );
              return !!crossTarget;
            })
            .toBe(true);
          const { sessionId: crossSession } = await send<{ sessionId: string }>(
            "Target.attachToTarget",
            { targetId: crossTarget!.targetId, flatten: true },
          );
          await expect.poll(() => evaluate("typeof clicks", crossSession)).toBe("number");
          const { frameTree } = await local<{ frameTree: TreeNode }>("Page.getFrameTree");
          const graph: FrameDocumentGraph = {
            rootFrameId: frameTree.frame.id,
            frames: [
              {
                handle: toFrameDocumentHandle(4, { frameId: frameTree.frame.id, loaderId: "" }),
                frameId: frameTree.frame.id,
                loaderId: "",
                processKey: "root",
                isOutOfProcess: false,
              },
            ],
          };
          const sameFrame = frameTree.childFrames!.find(
            (child) => child.frame.url === `http://127.0.0.1:${port}/child`,
          )!;
          const { frameTree: crossTree } = await send<{ frameTree: TreeNode }>(
            "Page.getFrameTree",
            {},
            crossSession,
          );
          const childSessions = new Map<string, string>();
          for (const [frameId, childSession] of [
            [sameFrame.frame.id, undefined],
            [crossTree.frame.id, crossSession],
          ] as const) {
            const owner = await local<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId });
            if (childSession) childSessions.set(frameId, childSession);
            graph.frames.push({
              handle: toFrameDocumentHandle(4, { frameId, loaderId: "" }),
              frameId,
              loaderId: "",
              parentFrameId: graph.rootFrameId,
              ownerBackendNodeId: owner.backendNodeId,
              processKey: childSession ? `oopif:${frameId}` : "root",
              isOutOfProcess: Boolean(childSession),
            });
          }
          let presses = 0;
          const dispatch: CdpRunner["sendToFrame"] = async (handle, method, params) => {
            if (
              method === "Input.dispatchMouseEvent" &&
              (params as { type?: string }).type === "mousePressed"
            )
              presses++;
            const targetSession = handle.frameId ? childSessions.get(handle.frameId) : undefined;
            return send(method, params, targetSession ?? sessionId) as never;
          };
          const cdp: CdpRunner = createStubCdpRunner({
            send: (tab, method, params) => dispatch(toRootFrameHandle(tab), method, params),
            sendToFrame: dispatch,
            hasOwnFrameTarget: (_tab, frameId) => childSessions.has(frameId),
            getFrameDocuments: async () => graph,
            getAttachmentId: () => sessionId,
          });
          cdp.verifyPointerTarget = pointerTargetValidator(cdp);
          const manager = new SessionManager({
            agentWindow: {
              create: async () => ({ windowId: 100, initialTabIds: [] }),
              remove: async () => {},
              ensureActiveTab: async () => 4,
            },
          });
          const ctx = await manager.start("frame-hit-test");
          const tab = { id: 4, windowId: 100, active: true } as chrome.tabs.Tab;
          const click = (target: { selector?: string; ref?: string }) =>
            handleClick(
              manager,
              { session_id: ctx.sessionId, ...target },
              {
                cdp,
                tabsApi: { get: async () => tab, query: async () => [tab] },
              },
            );
          const sameClicks = () =>
            evaluate<number>("document.querySelector('#same').contentWindow.clicks");
          for (const selector of ["#container", "#same"]) {
            const before = presses;
            expect(await click({ selector })).toMatchObject({
              message: "The pointer target is covered or unavailable; synchronize before clicking",
              data: { effect_state: "none" },
            });
            expect(presses).toBe(before);
            expect(await sameClicks()).toBe(0);
          }
          expect(await click({ selector: "#plain" })).toMatchObject({ used_selector: "#plain" });
          expect(await evaluate("clicks")).toBe(1);

          for (const [ref, expression, frameId, childSession] of [
            [
              "e1",
              "document.querySelector('#same').contentDocument.querySelector('#button')",
              sameFrame.frame.id,
              undefined,
            ],
            ["e2", "document.querySelector('#button')", crossTree.frame.id, crossSession],
          ] as const) {
            const { result } = await send<{ result: { objectId: string } }>(
              "Runtime.evaluate",
              { expression },
              childSession ?? sessionId,
            );
            const { node } = await send<{ node: { backendNodeId: number } }>(
              "DOM.describeNode",
              { objectId: result.objectId },
              childSession ?? sessionId,
            );
            await send(
              "Runtime.releaseObject",
              { objectId: result.objectId },
              childSession ?? sessionId,
            );
            ctx.refStore.set(ref, node.backendNodeId, {
              tabId: 4,
              frameId,
            });
            expect(await click({ ref })).toMatchObject({ used_ref: ref });
            const before = presses;
            await evaluate("document.querySelector('#cover').style.display='block'");
            expect(await click({ ref })).toMatchObject({
              message: "The pointer target is covered or unavailable; synchronize before clicking",
              data: { effect_state: "none" },
            });
            expect(presses).toBe(before);
            await evaluate("document.querySelector('#cover').style.display='none'");
          }
          expect(await sameClicks()).toBe(1);
          expect(await evaluate("clicks", crossSession)).toBe(1);
          expect(presses).toBe(3);
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

const componentPage = `<!doctype html><style>body{margin:0;font:16px sans-serif}.b{display:block;margin:10px}
  #shade{position:absolute;left:0;top:0;width:200px;height:700px}</style>
<button class="b" id="icon" aria-label="Close" style="width:60px;height:40px;padding:0;border:0"><x-icon></x-icon></button>
<button class="b" id="closed" aria-label="Dismiss" style="width:60px;height:40px;padding:0;border:0"><x-closed-icon></x-closed-icon></button>
<x-button class="b" id="slotted">Save changes</x-button>
<x-button class="b" id="label"><span>Save draft</span></x-button>
<x-button class="b" id="glyph"><svg width="24" height="24" style="display:block"><rect width="24" height="24"/></svg></x-button>
<x-button class="b" id="nested"><x-icon></x-icon></x-button>
<x-tab class="b" id="tab" role="tab" tabindex="0" style="width:220px">Billing</x-tab>
<button class="b" id="covered" style="width:60px;height:40px">Covered</button>
<script>
const svg = '<svg width="60" height="40" style="display:block"><rect width="60" height="40"/></svg>';
customElements.define('x-icon', class extends HTMLElement { constructor() { super(); this.attachShadow({mode:'open'}).innerHTML = svg; } });
customElements.define('x-closed-icon', class extends HTMLElement { constructor() { super(); this.attachShadow({mode:'closed'}).innerHTML = svg; } });
customElements.define('x-button', class extends HTMLElement { constructor() { super(); this.attachShadow({mode:'open'}).innerHTML = '<button style="padding:8px 16px;font:16px sans-serif"><slot></slot></button>'; } });
customElements.define('x-tab', class extends HTMLElement { constructor() { super(); this.attachShadow({mode:'open'}).innerHTML = '<div style="padding:10px"><slot></slot></div>'; } });
customElements.define('x-shade', class extends HTMLElement { constructor() { super(); this.attachShadow({mode:'open'}).innerHTML = '<div style="width:200px;height:700px"></div>'; } });
window.clicks = {};
const count = (id) => () => { clicks[id] = (clicks[id] || 0) + 1; };
for (const id of ['icon', 'closed', 'tab', 'covered']) document.getElementById(id).addEventListener('click', count(id));
for (const id of ['slotted', 'label', 'glyph', 'nested']) document.getElementById(id).shadowRoot.querySelector('button').addEventListener('click', count(id));
</script>`;

it.skipIf(!process.env.BSK_TEST_CHROME)(
  "clicks component controls whose pointer target is inside a shadow tree",
  async () => {
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end(componentPage);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { withChrome } = await import(
        new URL(
          "../../../../../evals/browser/cases/regression/snapshot-coordinates/chrome.mjs",
          import.meta.url,
        ).href
      );
      await withChrome(
        { executable: process.env.BSK_TEST_CHROME, deviceScale: 1, zoom: 1 },
        async (send: Send) => {
          const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
            url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
          });
          const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          const evaluate = async <T>(expression: string) =>
            (
              await send<{ result: { value: T } }>(
                "Runtime.evaluate",
                { expression, returnByValue: true },
                sessionId,
              )
            ).result.value;
          await expect.poll(() => evaluate("typeof clicks")).toBe("object");
          const { frameTree } = await send<{ frameTree: { frame: { id: string } } }>(
            "Page.getFrameTree",
            {},
            sessionId,
          );
          const graph: FrameDocumentGraph = {
            rootFrameId: frameTree.frame.id,
            frames: [
              {
                handle: toFrameDocumentHandle(4, { frameId: frameTree.frame.id, loaderId: "" }),
                frameId: frameTree.frame.id,
                loaderId: "",
                processKey: "root",
                isOutOfProcess: false,
              },
            ],
          };
          let presses = 0;
          const dispatch: CdpRunner["sendToFrame"] = async (_handle, method, params) => {
            if (
              method === "Input.dispatchMouseEvent" &&
              (params as { type?: string }).type === "mousePressed"
            )
              presses++;
            return send(method, params, sessionId) as never;
          };
          const cdp: CdpRunner = createStubCdpRunner({
            send: (tab, method, params) => dispatch(toRootFrameHandle(tab), method, params),
            sendToFrame: dispatch,
            getFrameDocuments: async () => graph,
            getAttachmentId: () => sessionId,
          });
          cdp.verifyPointerTarget = pointerTargetValidator(cdp);
          const manager = new SessionManager({
            agentWindow: {
              create: async () => ({ windowId: 100, initialTabIds: [] }),
              remove: async () => {},
              ensureActiveTab: async () => 4,
            },
          });
          const ctx = await manager.start("component-hit");
          const tab = { id: 4, windowId: 100, active: true } as chrome.tabs.Tab;
          const click = async (ref: string, expression: string) => {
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
            ctx.refStore.set(ref, node.backendNodeId, { tabId: 4, frameId: frameTree.frame.id });
            return handleClick(
              manager,
              { session_id: ctx.sessionId, ref },
              { cdp, tabsApi: { get: async () => tab, query: async () => [tab] } },
            );
          };

          const inner = (id: string) =>
            `document.getElementById('${id}').shadowRoot.querySelector('button')`;
          // Icon components, a closed root and a host role; then an inner button under
          // slotted text, a slotted element, a slotted graphic and a slotted component.
          for (const [ref, expression] of [
            ["icon", "document.getElementById('icon')"],
            ["closed", "document.getElementById('closed')"],
            ["tab", "document.getElementById('tab')"],
            ["slotted", inner("slotted")],
            ["label", inner("label")],
            ["glyph", inner("glyph")],
            ["nested", inner("nested")],
          ]) {
            expect(await click(ref, expression)).toMatchObject({ used_ref: ref });
          }
          expect(await evaluate("clicks")).toEqual({
            icon: 1,
            closed: 1,
            tab: 1,
            slotted: 1,
            label: 1,
            glyph: 1,
            nested: 1,
          });

          // A component that covers a control still blocks it.
          await evaluate(
            "document.body.append(Object.assign(document.createElement('x-shade'), {id: 'shade'}))",
          );
          const before = presses;
          expect(await click("covered", "document.getElementById('covered')")).toMatchObject({
            message: "The pointer target is covered or unavailable; synchronize before clicking",
          });
          expect(presses).toBe(before);
          expect(await evaluate("clicks.covered")).toBeUndefined();
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

import { describe, expect, it, vi } from "vitest";
import { toFrameDocumentHandle } from "@/browser-driver/frame-handles";
import { type CdpRunner, cdpRunnerForFrame, createStubCdpRunner } from "../../shared";
import type { CapturedNode } from "../capture-types";
import { enrichFormControlStates } from "../form-capture";
import { decodeDocument } from "../snapshot";

interface Control {
  id: number;
  value: string;
  type?: string;
  checked?: boolean;
  attrs?: Record<string, string>;
}

function snapshot(groups: Control[][]) {
  const strings: string[] = [];
  const str = (value: string) => {
    let index = strings.indexOf(value);
    if (index < 0) index = strings.push(value) - 1;
    return index;
  };
  const documents = groups.map((controls, groupIndex) => ({
    frameId: `frame-${groupIndex}`,
    nodes: {
      parentIndex: [-1, 0, ...controls.map(() => 1)],
      nodeName: [str("html"), str("body"), ...controls.map(() => str("input"))],
      backendNodeId: [8000 + groupIndex * 2, 8001 + groupIndex * 2, ...controls.map((c) => c.id)],
      attributes: [
        [],
        [],
        ...controls.map((c) => [
          str("type"),
          str(c.type ?? "text"),
          str("placeholder"),
          str("snapshot placeholder"),
          ...Object.entries(c.attrs ?? {}).flatMap(([k, v]) => [str(k), str(v)]),
        ]),
      ],
      inputChecked: { index: controls.flatMap((c, i) => (c.checked ? [i + 2] : [])) },
      inputValue: {
        index: controls.map((_, i) => i + 2),
        value: controls.map((c) => str(c.value)),
      },
      contentDocumentIndex: { index: [] as number[], value: [] as number[] },
    },
  }));
  const root = documents[0].nodes;
  for (let i = 1; i < documents.length; i++) {
    root.contentDocumentIndex.index.push(root.backendNodeId.length);
    root.contentDocumentIndex.value.push(i);
    root.parentIndex.push(1);
    root.nodeName.push(str("iframe"));
    root.backendNodeId.push(9000 + i);
    root.attributes.push([]);
  }
  return { strings, documents };
}

function state(value: string) {
  return {
    value,
    defaultValue: "",
    placeholder: "live placeholder",
    state: value ? "filled" : "empty",
    sensitive: false,
  };
}

function reply(entries: Array<[number, unknown]>) {
  return {
    result: {
      deepSerializedValue: {
        type: "array",
        value: entries.map(([backendNodeId, fields]) => ({
          type: "array",
          value: [
            { type: "node", value: { backendNodeId } },
            { type: "string", value: JSON.stringify(fields) },
          ],
        })),
      },
    },
  };
}

async function fakeCdp(
  groups: Control[][],
  evaluate: (params: Record<string, unknown>) => unknown,
) {
  const snap = snapshot(groups);
  const send = vi.fn(async (_tabId: number, method: string, params?: object) => {
    if (method === "Runtime.evaluate") return evaluate(params as Record<string, unknown>);
    return {};
  });
  const nodes = await decodeControls(snap);
  return { send, cdp: createStubCdpRunner({ send: send as CdpRunner["send"] }), nodes };
}

async function decodeControls(snap: ReturnType<typeof snapshot>) {
  return Promise.all(
    snap.documents.map(async (doc) =>
      (await decodeDocument(doc, snap.strings)).nodes.map((node) => ({ ...node, rect: null })),
    ),
  );
}

describe("form state identity", () => {
  it("only verifies a single document's text fields even when sibling frames are present", async () => {
    const fields = [
      { id: 11, value: "one" },
      { id: 12, value: "two" },
    ];
    const { cdp, nodes } = await fakeCdp([fields, []], (params) => {
      expect(params.expression).toContain("const verifyCount = 2;");
      return {
        result: {
          deepSerializedValue: {
            type: "string",
            value: JSON.stringify(
              fields.map(({ value }) => ({
                ...state(value),
                placeholder: "snapshot placeholder",
                inForm: false,
              })),
            ),
          },
        },
      };
    });
    expect(await enrichFormControlStates(cdp, 7, nodes)).toBe(true);
    expect(nodes[0].filter((n) => n.tag === "input").map((n) => n.inForm)).toEqual([false, false]);

    const split = await fakeCdp([[fields[0]], [fields[1]]], (params) => {
      expect(params.expression).toContain("const verifyCount = 0;");
      return reply([
        [12, { ...state("two"), inForm: false }],
        [11, { ...state("one"), inForm: true }],
      ]);
    });
    expect(await enrichFormControlStates(split.cdp, 7, split.nodes)).toBe(true);
    expect(split.nodes.map((group) => group.find((n) => n.tag === "input")?.inForm)).toEqual([
      true,
      false,
    ]);
  });

  it.each([
    "match",
    "reordered",
    "mixed",
    "malformed",
    "sensitive",
  ])("validates compact text input evidence (%s) before adding form ownership", async (mode) => {
    const controls = [
      { id: 11, value: "one" },
      { id: 12, value: "two" },
    ];
    let reads = 0;
    const { cdp, nodes } = await fakeCdp([controls], (params) => {
      reads++;
      if (reads === 2) {
        expect(params.expression).toContain("const verifyCount = 0;");
        return reply([
          [12, { ...state("live two"), inForm: false }],
          [11, { ...state("live one"), inForm: true }],
        ]);
      }
      expect(params.expression).toContain("const verifyCount = 2;");
      const live = controls.map((control) => ({
        ...state(control.value),
        placeholder: "snapshot placeholder",
        inForm: true,
      }));
      if (mode === "reordered") live.reverse();
      if (mode === "mixed") live[0].inForm = false;
      if (mode === "sensitive") live[1].sensitive = true;
      return {
        result: {
          deepSerializedValue: {
            type: "string",
            value: mode === "malformed" ? "[" : JSON.stringify(live),
          },
        },
      };
    });
    expect(await enrichFormControlStates(cdp, 7, nodes)).toBe(true);
    const data = nodes[0]
      .filter((node) => node.tag === "input")
      .map((node) => [node.formValue, node.inForm]);
    expect(reads).toBe(mode === "match" ? 1 : 2);
    expect(data).toEqual(
      mode === "match"
        ? [
            ["one", true],
            ["two", true],
          ]
        : [
            ["live one", true],
            ["live two", false],
          ],
    );
  });

  it("keeps native checked state separate from explicit values and omits synthetic 'on' on unchecked checkboxes", async () => {
    const { cdp, nodes } = await fakeCdp(
      [
        [
          { id: 10, type: "checkbox", value: "on", checked: false },
          { id: 11, type: "checkbox", value: "subscribe", checked: true },
          { id: 12, type: "radio", value: "choice", checked: true },
          { id: 13, type: "text", value: "on" },
        ],
      ],
      () =>
        reply([
          [
            10,
            {
              defaultValue: "",
              checked: false,
              placeholder: "",
              state: "empty",
              sensitive: false,
            },
          ],
          [11, { ...state("subscribe"), checked: true }],
          [12, { ...state("choice"), checked: true }],
          [13, state("on")],
        ]),
    );
    const read = () =>
      nodes[0].filter((n) => n.tag === "input").map((n) => [n.formValue, n.checked, n.formState]);
    const expected = [
      [undefined, false, "empty"],
      ["subscribe", true, "filled"],
      ["choice", true, "filled"],
      ["on", undefined, "filled"],
    ];
    expect(read()).toEqual(expected);
    await enrichFormControlStates(cdp, 7, nodes);
    expect(read()).toEqual(expected);
  });

  it("matches reordered controls by identity and preserves controls missing from the batch", async () => {
    // The snapshot includes a shadow input. The runtime query skips it,
    // encounters a new input, and sees the remaining inputs in a new order.
    const { cdp, nodes } = await fakeCdp(
      [
        [
          { id: 10, value: "" },
          { id: 11, value: "old email" },
          { id: 12, value: "old city" },
        ],
      ],
      () =>
        reply([
          [99, state("new control")],
          [12, state("上海")],
          [11, state("alice@example.com")],
        ]),
    );
    await enrichFormControlStates(cdp, 7, nodes);
    expect(nodes[0].find((n) => n.backendNodeId === 10)).toMatchObject({
      formValue: "",
      formState: "empty",
      formPlaceholder: "snapshot placeholder",
    });
    expect(nodes[0].find((n) => n.backendNodeId === 11)).toMatchObject({
      formValue: "alice@example.com",
    });
    expect(nodes[0].find((n) => n.backendNodeId === 12)).toMatchObject({ formValue: "上海" });
    expect(nodes[0].some((n) => n.backendNodeId === 99)).toBe(false);
  });

  it("does not shift state between frames when one frame is absent from the runtime batch", async () => {
    const { cdp, nodes } = await fakeCdp(
      [
        [],
        [{ id: 11, value: "inaccessible frame" }],
        [{ id: 21, value: "old second" }],
        [{ id: 31, value: "old third" }],
      ],
      () =>
        reply([
          [31, state("third frame")],
          [21, state("second frame")],
        ]),
    );
    await enrichFormControlStates(cdp, 7, nodes);
    const controls = nodes.slice(1).flat();
    expect(controls.find((n) => n.backendNodeId === 11)?.formValue).toBe("inaccessible frame");
    expect(controls.find((n) => n.backendNodeId === 21)?.formValue).toBe("second frame");
    expect(controls.find((n) => n.backendNodeId === 31)?.formValue).toBe("third frame");
  });

  it("keeps identical backend ids in different OOPIF targets separate", async () => {
    const sendToFrame = vi.fn(async (handle, method) => {
      if (method === "Runtime.evaluate") return reply([[11, state(handle.frameId)]]);
      return {};
    });
    const send = vi.fn(async () => {
      throw new Error("unexpected top-level target");
    });
    const cdp = createStubCdpRunner({
      send: send as unknown as CdpRunner["send"],
      sendToFrame: sendToFrame as unknown as CdpRunner["sendToFrame"],
    });
    for (const frameId of ["left-frame", "right-frame"]) {
      const handle = toFrameDocumentHandle(7, { frameId });
      const nodes = await decodeControls(snapshot([[{ id: 11, value: "old" }]]));
      await enrichFormControlStates(cdpRunnerForFrame(cdp, handle), 7, nodes);
      expect(nodes[0].find((n) => n.backendNodeId === 11)?.formValue).toBe(frameId);
      expect(sendToFrame).toHaveBeenCalledWith(
        handle,
        "Runtime.releaseObjectGroup",
        expect.anything(),
        { allowReattach: false },
      );
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    "unsupported",
    "legacy",
    "malformed",
    "invalid-state",
  ])("preserves snapshot data when enrichment is %s", async (mode) => {
    const { cdp, send, nodes } = await fakeCdp([[{ id: 11, value: "snapshot value" }]], () => {
      if (mode === "unsupported") throw new Error("serialization unsupported");
      if (mode === "legacy") return { result: { value: { controls: [state("wrong value")] } } };
      const result = reply([
        [11, mode === "invalid-state" ? { value: "wrong value" } : state("wrong value")],
      ]);
      if (mode === "malformed")
        result.result.deepSerializedValue.value[0].value[1].value = "not json";
      return result;
    });
    expect(await enrichFormControlStates(cdp, 7, nodes)).toBe(mode !== "unsupported");
    expect(nodes[0].find((n) => n.backendNodeId === 11)).toMatchObject({
      formValue: "snapshot value",
      formPlaceholder: "snapshot placeholder",
    });
    expect(send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
  });

  it("releases the batch's remote objects when capture is cancelled", async () => {
    const controller = new AbortController();
    const { cdp, send, nodes } = await fakeCdp([[{ id: 11, value: "old" }]], () => {
      controller.abort();
      return reply([[11, state("new")]]);
    });
    await expect(enrichFormControlStates(cdp, 7, nodes, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
  });

  it("releases OOPIF remote objects through cdpRunnerForFrame even after guard.signal aborts", async () => {
    const controller = new AbortController();
    const handle = toFrameDocumentHandle(7, { frameId: "oopif-frame", loaderId: "loader-1" });
    const nodes = await decodeControls(snapshot([[{ id: 11, value: "old" }]]));
    const sendToFrame = vi.fn(async (_h, method, _params, guard) => {
      guard?.signal?.throwIfAborted();
      if (method === "Runtime.evaluate") {
        controller.abort();
        return reply([[11, state("new")]]);
      }
      return {};
    });
    const cdp = createStubCdpRunner({
      send: vi.fn(async () => ({})) as CdpRunner["send"],
      sendToFrame: sendToFrame as CdpRunner["sendToFrame"],
    });
    const scoped = cdpRunnerForFrame(cdp, handle, {
      ignoreFrameNavigation: true,
      signal: controller.signal,
    });
    await expect(
      enrichFormControlStates(scoped, 7, nodes, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(sendToFrame).toHaveBeenLastCalledWith(
      handle,
      "Runtime.releaseObjectGroup",
      expect.objectContaining({ objectGroup: expect.any(String) }),
      { ignoreFrameNavigation: true, allowReattach: false },
    );
  });

  it("does not report success when cancelled during object cleanup", async () => {
    const controller = new AbortController();
    const nodes = await decodeControls(snapshot([[{ id: 11, value: "old" }]]));
    const cdp: CdpRunner = createStubCdpRunner({
      send: vi.fn(async (_tabId, method) => {
        if (method === "Runtime.evaluate") return reply([[11, state("new")]]);
        if (method === "Runtime.releaseObjectGroup") controller.abort();
        return {};
      }) as CdpRunner["send"],
    });
    await expect(enrichFormControlStates(cdp, 7, nodes, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(cdp.send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
  });

  it("skips entries without node identity while still applying valid entries", async () => {
    const { cdp, nodes } = await fakeCdp(
      [
        [
          { id: 11, value: "snapshot value" },
          { id: 12, value: "old value" },
        ],
      ],
      () => {
        const result = reply([
          [11, state("wrong value")],
          [12, state("live value")],
        ]);
        const element = result.result.deepSerializedValue.value[0].value[0];
        delete (element.value as { backendNodeId?: number }).backendNodeId;
        return result;
      },
    );
    await enrichFormControlStates(cdp, 7, nodes);
    expect(nodes[0].find((n) => n.backendNodeId === 11)?.formValue).toBe("snapshot value");
    expect(nodes[0].find((n) => n.backendNodeId === 12)?.formValue).toBe("live value");
  });

  it.each([
    "password",
    "text",
  ])("redacts a sensitive %s control after identity matching", async (type) => {
    const { cdp, nodes } = await fakeCdp([[{ id: 11, value: "secret", type }]], () =>
      reply([[11, { ...state("secret"), sensitive: true }]]),
    );
    await enrichFormControlStates(cdp, 7, nodes);
    const control = nodes[0].find((n) => n.backendNodeId === 11);
    expect(control?.formState).toBe("filled");
    expect(control?.formValue).toBeUndefined();
    expect(control?.formDefaultValue).toBeUndefined();
    expect(control?.attrs.value).toBeUndefined();
  });

  it.each<Record<string, string>>([
    { autocomplete: "billing cc-number" },
    { "data-bsk-record-password": "" },
    // A password shown as text: only its name or id still says what it is.
    { name: "user_password" },
    { id: "login-pwd" },
  ])("redacts %j controls in snapshot decoding and live form enrichment", async (extraAttrs) => {
    const { cdp, nodes } = await fakeCdp(
      [[{ id: 11, value: "secret", type: "text", attrs: { value: "secret", ...extraAttrs } }]],
      () => reply([[11, { ...state("secret"), state: "default", sensitive: false }]]),
    );
    expect(nodes[0].find((n) => n.backendNodeId === 11)).toMatchObject({
      formState: "filled",
    });
    expect(nodes[0].find((n) => n.backendNodeId === 11)?.formValue).toBeUndefined();
    await enrichFormControlStates(cdp, 7, nodes);
    const control = nodes[0].find((n) => n.backendNodeId === 11);
    expect(control?.formState).toBe("filled");
    expect(control?.formValue).toBeUndefined();
    expect(control?.formDefaultValue).toBeUndefined();
    expect(control?.attrs.value).toBeUndefined();
  });

  it("keeps one bounded batch without per-control CDP queries", async () => {
    const controls = Array.from({ length: 251 }, (_, i) => ({ id: i + 1, value: "old" }));
    const elements = controls.map((c) => ({
      backendNodeId: c.id,
      tagName: "INPUT",
      type: "text",
      value: `live ${c.id}`,
      defaultValue: "",
      placeholder: "",
    }));
    const { cdp, send, nodes } = await fakeCdp([controls], (params) => {
      const doc = {
        querySelectorAll: (selector: string) =>
          selector === "input,textarea,select" ? elements : [],
      };
      const entries = new Function("document", `return ${params.expression}`)(doc) as Array<
        [{ backendNodeId: number }, string]
      >;
      expect(entries).toHaveLength(250);
      return reply(entries.map(([element, json]) => [element.backendNodeId, JSON.parse(json)]));
    });
    await enrichFormControlStates(cdp, 7, nodes);
    expect(nodes[0].find((n) => n.backendNodeId === 250)?.formValue).toBe("live 250");
    expect(nodes[0].find((n) => n.backendNodeId === 251)?.formValue).toBe("old");
    expect(send.mock.calls.filter(([, method]) => method === "Runtime.evaluate")).toHaveLength(1);
    expect(
      send.mock.calls.filter(([, method]) => method === "Runtime.releaseObjectGroup"),
    ).toHaveLength(1);
    expect(send).not.toHaveBeenCalledWith(7, "DOM.resolveNode", expect.anything());
    expect(send).not.toHaveBeenCalledWith(7, "Runtime.callFunctionOn", expect.anything());
  });
});

it("marks a password shown as text sensitive in the page probe and returns no value for it", async () => {
  const doc = document.implementation.createHTMLDocument("login");
  doc.body.innerHTML =
    '<input id="11" name="email" value="a@b.c">' +
    '<input id="12" name="password" type="text" value="BSK_SYNTHETIC_SHOWN">' +
    '<input id="login-pwd" data-node="13" value="BSK_SYNTHETIC_SHOWN">' +
    '<input id="14" name="password_reset_email" type="email" value="c@d.e">';
  const probed: Record<string, Record<string, unknown>> = {};
  const { cdp, nodes } = await fakeCdp(
    [[11, 12, 13, 14].map((id) => ({ id, value: "snapshot" }))],
    (params) => {
      const entries = new Function("document", `return ${params.expression}`)(doc) as [
        HTMLInputElement,
        string,
      ][];
      return reply(
        entries.map(([element, json]) => {
          const id = Number(element.dataset.node ?? element.id);
          probed[id] = JSON.parse(json);
          return [id, probed[id]];
        }),
      );
    },
  );
  await enrichFormControlStates(cdp, 7, nodes);
  expect(probed[11]).toMatchObject({ sensitive: false, value: "a@b.c" });
  expect(probed[14]).toMatchObject({ sensitive: false, value: "c@d.e" });
  for (const id of [12, 13]) {
    expect(probed[id]).toMatchObject({ sensitive: true, state: "filled" });
    expect(probed[id]).not.toHaveProperty("value");
    expect(nodes[0].find((n) => n.backendNodeId === id)?.formValue).toBeUndefined();
  }
  expect(JSON.stringify(probed)).not.toContain("BSK_SYNTHETIC_SHOWN");
});

it("captures actual native form membership independently of the form's accessibility role", async () => {
  const doc = document.implementation.createHTMLDocument("ownership");
  doc.body.innerHTML =
    '<form id="order" role="none"><input id="11" type="range" aria-label="Playback progress"></form><input id="12" type="range"><input id="13" type="range" form="order">';
  const { cdp, nodes } = await fakeCdp(
    [[11, 12, 13].map((id) => ({ id, type: "range", value: "0" }))],
    (params) => {
      const entries = new Function("document", `return ${params.expression}`)(doc) as [
        HTMLInputElement,
        string,
      ][];
      return reply(entries.map(([element, json]) => [Number(element.id), JSON.parse(json)]));
    },
  );
  await enrichFormControlStates(cdp, 7, nodes);
  expect(nodes[0].filter((n) => n.tag === "input").map((n) => n.inForm)).toEqual([
    true,
    false,
    true,
  ]);
});

it.each([
  true,
  false,
  undefined,
])("reads missing range ownership by backend identity, preserving unknown results (%s)", async (inForm) => {
  const nodes = await decodeControls(snapshot([[{ id: 11, type: "range", value: "0" }]]));
  const send = vi.fn(async (_tabId, method) => {
    if (method === "Runtime.evaluate") return reply([]);
    if (method === "DOM.resolveNode") return { object: { objectId: "closed-shadow-range" } };
    if (method === "Runtime.callFunctionOn") return { result: { value: inForm } };
    return {};
  });
  await enrichFormControlStates(createStubCdpRunner({ send: send as CdpRunner["send"] }), 7, nodes);
  expect(send).toHaveBeenCalledWith(
    7,
    "DOM.resolveNode",
    expect.objectContaining({ backendNodeId: 11 }),
  );
  expect(nodes[0].find((n) => n.backendNodeId === 11)?.inForm).toBe(inForm);
  expect(send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
});

it("bounds missing range-owner reads and keeps the uninspected remainder unknown", async () => {
  const nodes = await decodeControls(
    snapshot([Array.from({ length: 65 }, (_, i) => ({ id: i + 1, type: "range", value: "0" }))]),
  );
  const send = vi.fn(async (_tabId, method, params) => {
    if (method === "Runtime.evaluate") return reply([]);
    if (method === "DOM.resolveNode") return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn") return { result: { value: false } };
    return {};
  });
  await enrichFormControlStates(createStubCdpRunner({ send: send as CdpRunner["send"] }), 7, nodes);
  expect(send.mock.calls.filter(([, method]) => method === "DOM.resolveNode")).toHaveLength(64);
  expect(nodes[0].find((n) => n.backendNodeId === 64)?.inForm).toBe(false);
  expect(nodes[0].find((n) => n.backendNodeId === 65)?.inForm).toBeUndefined();
});

it("drains in-flight range reads before releasing objects after a terminal error", async () => {
  const nodes = await decodeControls(
    snapshot([
      [
        { id: 11, type: "range", value: "0" },
        { id: 12, type: "range", value: "0" },
      ],
    ]),
  );
  let rejectFirst!: (reason: Error) => void;
  let resolveSecond!: (value: unknown) => void;
  const send = vi.fn(async (_tabId, method, params) => {
    if (method === "Runtime.evaluate") return reply([]);
    if (method === "DOM.resolveNode")
      return new Promise((resolve, reject) => {
        if (params.backendNodeId === 11) rejectFirst = reject;
        else resolveSecond = resolve;
      });
    return {};
  });
  let settled = false;
  const result = enrichFormControlStates(
    createStubCdpRunner({ send: send as CdpRunner["send"] }),
    7,
    nodes,
  ).catch((error) => {
    settled = true;
    return error;
  });
  await vi.waitFor(() => expect(resolveSecond).toBeTypeOf("function"));
  const error = Object.assign(new Error("renderer timed out"), { name: "CdpReadTimeoutError" });
  rejectFirst(error);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
  expect(send).not.toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
  resolveSecond({ object: { objectId: "second" } });
  expect(await result).toBe(error);
  expect(send).toHaveBeenCalledWith(7, "Runtime.releaseObjectGroup", expect.anything());
  expect(send).not.toHaveBeenCalledWith(7, "Runtime.callFunctionOn", expect.anything());
});

it("keeps fallback owner reads with identical backend ids scoped to their OOPIF target", async () => {
  const sendToFrame = vi.fn(async (handle, method) => {
    if (method === "Runtime.evaluate") return reply([]);
    if (method === "DOM.resolveNode") return { object: { objectId: "range" } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: handle.frameId === "owned-frame" } };
    return {};
  });
  const send = vi.fn(async () => {
    throw new Error("unexpected root target");
  });
  const cdp = createStubCdpRunner({
    send: send as unknown as CdpRunner["send"],
    sendToFrame: sendToFrame as unknown as CdpRunner["sendToFrame"],
  });
  for (const frameId of ["owned-frame", "free-frame"]) {
    const handle = toFrameDocumentHandle(7, { frameId });
    const nodes = await decodeControls(snapshot([[{ id: 11, type: "range", value: "0" }]]));
    await enrichFormControlStates(cdpRunnerForFrame(cdp, handle), 7, nodes);
    expect(nodes[0].find((n) => n.backendNodeId === 11)?.inForm).toBe(frameId === "owned-frame");
    expect(sendToFrame).toHaveBeenCalledWith(
      handle,
      "Runtime.callFunctionOn",
      expect.objectContaining({ objectId: "range" }),
    );
  }
  expect(send).not.toHaveBeenCalled();
});

it("inspects Open Shadow DOM form controls, marks untouched <select> as default, and keeps unchecked checkboxes empty without synthetic 'on'", async () => {
  const doc = document.implementation.createHTMLDocument("shadow-select-checkbox");
  doc.body.innerHTML = `
    <form id="f">
      <select id="101"><option value="us">United States</option><option value="uk">United Kingdom</option></select>
      <select id="102"><option value="a">A</option><option value="b" selected>B</option></select>
      <select id="103"><option value="">Choose...</option><option value="x">X</option></select>
      <input id="104" type="checkbox" />
      <input id="105" type="checkbox" checked />
      <input id="106" type="checkbox" value="newsletter" />
      <div id="host"></div>
    </form>
  `;
  const selectChanged = doc.getElementById("102") as HTMLSelectElement;
  selectChanged.value = "a";
  const host = doc.getElementById("host") as HTMLDivElement;
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<input id="107" type="text" value="" /><div id="nested"></div>`;
  const shadowInput = shadow.getElementById("107") as HTMLInputElement;
  shadowInput.value = "shadow-typed";
  const nestedHost = shadow.getElementById("nested") as HTMLDivElement;
  const nestedShadow = nestedHost.attachShadow({ mode: "open" });
  nestedShadow.innerHTML = `<select id="108"><option value="en">English</option><option value="zh">Chinese</option></select>`;

  const capturedNodes: CapturedNode[] = [
    {
      backendNodeId: 101,
      parentBackendNodeId: 1,
      tag: "select",
      attrs: {},
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
    },
    {
      backendNodeId: 102,
      parentBackendNodeId: 1,
      tag: "select",
      attrs: {},
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
    },
    {
      backendNodeId: 103,
      parentBackendNodeId: 1,
      tag: "select",
      attrs: {},
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
    },
    {
      backendNodeId: 104,
      parentBackendNodeId: 1,
      tag: "input",
      attrs: { type: "checkbox" },
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
      formValue: "on",
      checked: false,
    },
    {
      backendNodeId: 105,
      parentBackendNodeId: 1,
      tag: "input",
      attrs: { type: "checkbox", checked: "" },
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
      checked: true,
    },
    {
      backendNodeId: 106,
      parentBackendNodeId: 1,
      tag: "input",
      attrs: { type: "checkbox", value: "newsletter" },
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
      checked: false,
    },
    {
      backendNodeId: 107,
      parentBackendNodeId: 1,
      tag: "input",
      attrs: { type: "text" },
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
    },
    {
      backendNodeId: 108,
      parentBackendNodeId: 1,
      tag: "select",
      attrs: {},
      rect: null,
      paintOrder: 0,
      position: "static",
      pointerEvents: "auto",
    },
  ];

  const cdp = createStubCdpRunner({
    send: vi.fn(async (_tabId, method, params) => {
      if (method === "Runtime.evaluate") {
        const entries = new Function(
          "document",
          `return ${(params as { expression: string }).expression}`,
        )(doc) as Array<[HTMLElement, string]>;
        return reply(entries.map(([el, json]) => [Number(el.id), JSON.parse(json)]));
      }
      return {};
    }) as CdpRunner["send"],
  });

  await enrichFormControlStates(cdp, 7, [capturedNodes]);

  const byId = new Map(capturedNodes.map((n) => [n.backendNodeId, n]));
  expect(byId.get(101)).toMatchObject({
    formState: "default",
    formValue: "us",
    formDefaultValue: "us",
  });
  expect(byId.get(102)).toMatchObject({
    formState: "filled",
    formValue: "a",
    formDefaultValue: "b",
  });
  expect(byId.get(103)).toMatchObject({ formState: "empty", formValue: "" });
  expect(byId.get(104)).toMatchObject({ formState: "empty", checked: false });
  expect(byId.get(104)?.formValue).toBeUndefined();
  expect(byId.get(105)).toMatchObject({ formState: "default", checked: true });
  expect(byId.get(105)?.formValue).toBeUndefined();
  expect(byId.get(106)).toMatchObject({
    formState: "empty",
    checked: false,
    formValue: "newsletter",
  });
  expect(byId.get(107)).toMatchObject({ formState: "filled", formValue: "shadow-typed" });
  expect(byId.get(108)).toMatchObject({
    formState: "default",
    formValue: "en",
    formDefaultValue: "en",
  });
});

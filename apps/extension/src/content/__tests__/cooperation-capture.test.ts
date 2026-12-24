import { afterEach, expect, it, vi } from "vitest";
import { guardedRunner } from "@/cooperation/action-guard";
import {
  COOPERATION_ARM,
  COOPERATION_ARM_FRAME,
  COOPERATION_DISABLE,
  COOPERATION_READ,
  COOPERATION_SUBFRAME_READY,
  type FrameState,
  type InputExpectation,
} from "@/cooperation/types";
import { createStubCdpRunner } from "@/tools/shared";
import { attachCooperationCapture } from "../cooperation-capture";
import { withSyntheticAgentInput } from "../dom-primitives";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function collector(shadowRoot?: (element: HTMLElement) => ShadowRoot | null) {
  let receive!: (message: unknown, sender: unknown, reply: (result: unknown) => void) => void;
  vi.stubGlobal("chrome", {
    dom: shadowRoot ? { openOrClosedShadowRoot: shadowRoot } : undefined,
    runtime: {
      sendMessage: vi.fn(async () => {}),
      onMessage: {
        addListener: (listener: typeof receive) => {
          receive = listener;
        },
        removeListener: vi.fn(),
      },
    },
  });
  dispose = attachCooperationCapture();
  return (
    kind = COOPERATION_READ,
    lease: string | undefined = kind === COOPERATION_ARM_FRAME ? undefined : "first",
    input?: InputExpectation,
  ): FrameState | undefined => {
    let result: unknown;
    receive({ kind, ...(lease !== undefined ? { lease } : {}), input }, {}, (value) => {
      result = value;
    });
    return result as FrameState | undefined;
  };
}

it("collects and arms page interaction when crypto.randomUUID is unavailable", () => {
  // Ordinary HTTP origins expose getRandomValues but not randomUUID.
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  document.body.innerHTML = '<input aria-label="City" value="Shanghai">';

  const read = collector();
  const initial = read()!;
  expect(initial.document).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  expect(initial.fields).toEqual([expect.objectContaining({ label: "City", value: "Shanghai" })]);
  expect(read(COOPERATION_ARM, "first", { type: "pointerdown", x: 10, y: 20 })).toMatchObject({
    document: initial.document,
    fields: initial.fields,
  });

  dispose!();
  dispose = undefined;
  const restarted = collector();
  expect(restarted()!.document).not.toBe(initial.document);
});

it("retires old collection leases so delayed reads cannot restart collection after stop", () => {
  const read = collector();
  expect(read()).toBeDefined();
  read(COOPERATION_DISABLE);
  expect(read()).toBeUndefined();
  expect(read(COOPERATION_READ, "second")).toBeDefined();
  read(COOPERATION_DISABLE, "first");
  expect(read(COOPERATION_READ, "second")).toBeDefined();
  expect(read(COOPERATION_READ, "first")).toBeUndefined();
});

it("requires the dispatched native time as well as coordinates before attributing an input to the Agent", () => {
  document.body.innerHTML = '<input aria-label="City">';
  const read = collector();
  read();
  const timestamp = Date.now();
  const point = { x: 10, y: 20 };
  const press = (time: number) => {
    const event = new MouseEvent("pointerdown", {
      bubbles: true,
      clientX: point.x,
      clientY: point.y,
    });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: time - performance.timeOrigin },
    });
    completeInput(document.querySelector("input")!, event);
  };
  read(COOPERATION_ARM, "first", { type: "pointerdown", ...point, timestamp });
  press(timestamp);
  expect(read()).toMatchObject({ human: 0, editing: false });
  read(COOPERATION_ARM, "first", { type: "pointerdown", ...point, timestamp });
  press(timestamp + 5);
  expect(read()).toMatchObject({ human: 1, editing: false });
});

it.each([
  "pointerdown",
] as const)("compares native %s in visual viewport coordinates after pinch zoom and pan", (type) => {
  document.body.innerHTML = "<button>Apply</button>";
  const timestamp = 1_790_000_000_000;
  const ticks = 1000;
  vi.spyOn(Date, "now").mockReturnValue(timestamp);
  vi.spyOn(performance, "now").mockReturnValue(ticks);
  vi.stubGlobal("visualViewport", { offsetLeft: 33, offsetTop: 36, scale: 2 });
  const read = collector();
  read();
  const input = { type, x: 280, y: 143, timestamp };
  const dispatch = (clientX: number, clientY: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: ticks },
    });
    completeInput(document.querySelector("button")!, event);
  };
  read(COOPERATION_ARM, "first", input);
  dispatch(313, 179);
  expect(read()).toMatchObject({ human: 0, busy: false });

  read(COOPERATION_ARM, "first", input);
  dispatch(280, 143);
  expect(read()).toMatchObject({ human: 1 });
});

// Native events use the renderer's monotonic clock. Its cached epoch origin
// can diverge from the wall clock used by CDP in a long-running browser.
it.each(
  [-120_000, -8.8, -5, -3, -1.5, 0, 1.5, 3, 5, 8.8, 120_000].flatMap((skew) =>
    (["pointerdown", "keydown", "keypress"] as const).map((type) => ({ skew, type })),
  ),
)("attributes $type with $skew ms of epoch drift without swallowing human input", ({
  skew,
  type,
}) => {
  document.body.innerHTML = '<input aria-label="City">';
  const epoch = 1_790_000_000_000;
  const ticks = 50_000;
  vi.spyOn(Date, "now").mockReturnValue(epoch);
  vi.spyOn(performance, "now").mockReturnValue(ticks);
  vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(epoch - ticks + skew);
  const read = collector();
  read();
  const expected: InputExpectation = { type, timestamp: epoch, key: "", x: 10, y: 20 };
  const press = (timeStamp: number) => {
    const event =
      type === "keydown" || type === "keypress"
        ? new KeyboardEvent(type, { bubbles: true, key: "" })
        : new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 20 });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: timeStamp },
    });
    completeInput(document.querySelector("input")!, event);
  };
  read(COOPERATION_ARM, "first", expected);
  press(ticks);
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
  read(COOPERATION_ARM, "first", expected);
  press(ticks + 5);
  expect(read()).toMatchObject({ human: 1 });
});

it("fails closed when clock sampling is interrupted rather than accepting a wide input window", () => {
  document.body.innerHTML = "<button>Continue</button>";
  const read = collector();
  read();
  vi.spyOn(Date, "now").mockReturnValue(1_790_000_000_000);
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 50));
  expect(
    read(COOPERATION_ARM, "first", {
      type: "pointerdown",
      x: 0,
      y: 0,
      timestamp: Date.now(),
    }),
  ).toBeUndefined();
  const event = new MouseEvent("pointerdown", { bubbles: true });
  Object.defineProperties(event, {
    isTrusted: { value: true },
    timeStamp: { value: 120 },
  });
  completeInput(document.querySelector("button")!, event);
  expect(read()).toMatchObject({ human: 1 });
});

it.each([
  -2.2, -1.2, 0.2, 1.3,
])("allows %s ms of clock quantization without a broad input window", (rounding) => {
  document.body.innerHTML = "<button>Continue</button>";
  const read = collector();
  read();
  vi.spyOn(Date, "now").mockReturnValue(1_790_000_000_000);
  vi.spyOn(performance, "now").mockReturnValue(1000);
  read(COOPERATION_ARM, "first", {
    type: "pointerdown",
    x: 0,
    y: 0,
    timestamp: Date.now(),
  });
  const event = new MouseEvent("pointerdown", { bubbles: true });
  Object.defineProperties(event, {
    isTrusted: { value: true },
    timeStamp: { value: 1000 + rounding },
  });
  completeInput(document.querySelector("button")!, event);
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
});

it("recognizes the recorded native key timestamp discrepancy but rejects nearby human input", () => {
  document.body.innerHTML = '<input aria-label="Quantity">';
  const read = collector();
  read();
  vi.spyOn(Date, "now").mockReturnValue(1_792_555_077_785);
  vi.spyOn(performance, "now").mockReturnValue(803.6000003814697);
  const input: InputExpectation = { type: "keydown", key: "", timestamp: Date.now() };
  const press = (timeStamp: number) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, key: "" });
    Object.defineProperties(event, { isTrusted: { value: true }, timeStamp: { value: timeStamp } });
    completeInput(document.querySelector("input")!, event);
  };
  read(COOPERATION_ARM, "first", input);
  press(804.8999996185303);
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
  read(COOPERATION_ARM, "first", input);
  press(808.6000003814697);
  expect(read()).toMatchObject({ human: 1, editing: true, busy: true });
});

it("consumes a clock-matched expectation once and preserves the next same-position input", () => {
  document.body.innerHTML = "<button>Download</button>";
  const read = collector();
  read();
  const epoch = 1_792_557_963_885;
  const ticks = 12500.300000190737;
  vi.spyOn(Date, "now").mockReturnValue(epoch);
  vi.spyOn(performance, "now").mockReturnValue(12504);
  vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(epoch - ticks);
  const input: InputExpectation = { type: "pointerdown", x: 0, y: 0, timestamp: epoch };
  const press = (timeStamp: number) => {
    const event = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperties(event, { isTrusted: { value: true }, timeStamp: { value: timeStamp } });
    completeInput(document.querySelector("button")!, event);
  };
  read(COOPERATION_ARM, "first", input);
  press(ticks);
  expect(read()).toMatchObject({ human: 0, busy: false });
  // Even an adjacent input in the same precision bucket cannot reuse the lease.
  press(ticks + 0.5);
  expect(read()).toMatchObject({ human: 1 });
  read(COOPERATION_ARM, "first", input);
  press(12509);
  expect(read()).toMatchObject({ human: 2 });
});

it.each([
  "pointerdown",
  "keydown",
  "keypress",
] as const)("recognizes rounded native %s time at the epoch projection without swallowing later human input", (type) => {
  document.body.innerHTML = '<input aria-label="Target">';
  const read = collector();
  read();
  // Captured from a first-attempt native input: the renderer sample and the
  // projected epoch differ by 1.8 ms, and native conversion adds another 0.8 ms.
  const epoch = 1_792_664_525_469;
  const ticks = 5977.199999809265;
  vi.spyOn(Date, "now").mockReturnValue(epoch);
  vi.spyOn(performance, "now").mockReturnValue(ticks);
  vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(epoch - 5979);
  const input: InputExpectation = { type, timestamp: epoch, x: 10, y: 20, key: "Enter" };
  const press = (timeStamp: number) => {
    const event =
      type === "keydown" || type === "keypress"
        ? new KeyboardEvent(type, { bubbles: true, key: "Enter" })
        : new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 20 });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: timeStamp },
    });
    completeInput(document.querySelector("input")!, event);
  };
  read(COOPERATION_ARM, "first", input);
  press(5979.800000190735);
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
  read(COOPERATION_ARM, "first", input);
  press(ticks + 5);
  expect(read()).toMatchObject({ human: 1 });
});

function edit(target: HTMLInputElement | HTMLTextAreaElement, value: string) {
  target.focus();
  const before = new InputEvent("beforeinput", {
    bubbles: true,
    composed: true,
    inputType: "insertText",
    data: value,
  });
  Object.defineProperty(before, "isTrusted", { value: true });
  target.dispatchEvent(before);
  target.value = value;
  const input = new InputEvent("input", {
    bubbles: true,
    composed: true,
    inputType: "insertText",
    data: value,
  });
  Object.defineProperty(input, "isTrusted", { value: true });
  target.dispatchEvent(input);
}

function completeInput(target: Element, event: MouseEvent | KeyboardEvent) {
  if (target instanceof HTMLElement) target.focus();
  if (!event.isTrusted) Object.defineProperty(event, "isTrusted", { value: true });
  target.dispatchEvent(event);
  if (event.type === "pointerdown") {
    pointer(target, "pointerup");
    pointer(target, "click");
  } else if (target instanceof HTMLInputElement) {
    edit(target, target.value + "x");
  }
}

function pointer(target: Element, type: string) {
  const event = new MouseEvent(type, { bubbles: true, composed: true });
  Object.defineProperty(event, "isTrusted", { value: true });
  target.dispatchEvent(event);
}

it("keeps scrolling and ineffective keys out of human control and its quiet clock", () => {
  document.body.innerHTML = '<input aria-label="City">';
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  for (const type of ["wheel", "scroll"]) pointer(target, type);
  for (const key of ["Shift", "Tab", "ArrowLeft", "Backspace", "Escape"]) {
    for (const type of ["keydown", "keyup"]) {
      const event = new KeyboardEvent(type, { bubbles: true, key });
      Object.defineProperty(event, "isTrusted", { value: true });
      target.dispatchEvent(event);
    }
  }
  expect(read()).toMatchObject({
    human: 0,
    lastInput: 0,
    busy: false,
    editing: false,
    pending: false,
  });
});

it("waits for a possible click without revoking control, and releases a cancelled gesture", () => {
  document.body.innerHTML = "<button>Apply</button>";
  const read = collector();
  read();
  const target = document.querySelector("button")!;
  pointer(target, "pointerdown");
  expect(read()).toMatchObject({ human: 0, busy: false, pending: true, lastInput: 0 });
  pointer(target, "pointercancel");
  expect(read()).toMatchObject({ human: 0, pending: false, lastInput: 0 });
  pointer(target, "pointerdown");
  pointer(target, "pointerup");
  pointer(target, "click");
  expect(read()).toMatchObject({
    human: 1,
    editing: false,
    pending: false,
    events: [{ type: "click" }],
  });
});

it("ignores toolbar gestures while allowing them to finish a page-originated press", async () => {
  document.body.innerHTML =
    "<button>Apply</button><browser-skill-overlay><button>Pause</button></browser-skill-overlay>";
  const read = collector();
  const first = read()!;
  const toolbar = document.querySelector("browser-skill-overlay button")!;
  pointer(toolbar, "pointerdown");
  pointer(toolbar, "pointerup");
  pointer(toolbar, "click");
  expect(read()).toMatchObject({ revision: first.revision, human: 0, pending: false });
  pointer(document.querySelector("button")!, "pointerdown");
  pointer(toolbar, "pointerup");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(read()).toMatchObject({ human: 0, pending: false });
});

it("confirms changed content and releases editing when the field becomes readonly", () => {
  document.body.innerHTML = '<input aria-label="City" value="old">';
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  edit(target, "old");
  expect(read()?.human).toBe(0);
  edit(target, "new");
  expect(read()).toMatchObject({ human: 1, editing: true, fields: [{ value: "new" }] });
  target.readOnly = true;
  expect(read()?.editing).toBe(false);
});

it("keeps native file-selection notifications out of text editing and field values", () => {
  document.body.innerHTML = '<input type="file">';
  const read = collector();
  read();
  for (const type of ["input", "change"]) {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "isTrusted", { value: true });
    document.querySelector("input")!.dispatchEvent(event);
  }
  expect(read()).toMatchObject({ human: 0, editing: false, fields: [] });
});

it("protects an unfinished composition without inventing an edit when it is cancelled", () => {
  document.body.innerHTML = "<input>";
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  for (const type of ["compositionstart", "compositionend"]) {
    const event = new CompositionEvent(type, { bubbles: true });
    Object.defineProperty(event, "isTrusted", { value: true });
    target.dispatchEvent(event);
    expect(read()).toMatchObject({
      human: 0,
      pending: type === "compositionstart",
      editing: false,
    });
  }
});

it("releases composition protection when the person finishes editing with a page click", async () => {
  document.body.innerHTML = "<input><button>Done</button>";
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  target.focus();
  const start = new CompositionEvent("compositionstart", { bubbles: true });
  Object.defineProperty(start, "isTrusted", { value: true });
  target.dispatchEvent(start);
  edit(target, "上");
  expect(read()).toMatchObject({ editing: true, busy: true });
  // Some native cancellation/focus paths omit compositionend. The actual
  // click ending the edit must release that stale composition state too.
  pointer(document.querySelector("button")!, "click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(read()).toMatchObject({ editing: false, busy: false, pending: false });
});

it("keeps a real drag held after Chrome cancels its pointer stream", () => {
  document.body.innerHTML = '<div draggable="true">Move</div>';
  const read = collector();
  read();
  const target = document.querySelector("div")!;
  pointer(target, "pointerdown");
  pointer(target, "dragstart");
  pointer(target, "pointercancel");
  expect(read()).toMatchObject({ human: 1, busy: true, pending: false });
  pointer(target, "dragend");
  expect(read()).toMatchObject({ human: 1, busy: false, pending: false });
});

it("retires native text attribution by command id and preserves subsequent human typing", async () => {
  document.body.innerHTML = '<input type="password" aria-label="Password"><button>Next</button>';
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  const next = document.querySelector("button")!;
  target.focus();
  read(COOPERATION_ARM, "first", {
    type: "beforeinput",
    text: "private synthetic text",
    id: "new",
  });
  read(COOPERATION_ARM, "first", { type: "clear", id: "old" });
  edit(target, "private synthetic text");
  expect(read()).toMatchObject({ human: 0, editing: false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Moving focus away from a password field after insertText dispatches a native
  // change event on blur; it must not be misclassified as human intervention.
  next.focus();
  const blurChange = new Event("change", { bubbles: true });
  Object.defineProperty(blurChange, "isTrusted", { value: true });
  target.dispatchEvent(blurChange);
  expect(read()).toMatchObject({ human: 0, editing: false, fields: [] });
  target.focus();
  read(COOPERATION_ARM, "first", {
    type: "beforeinput",
    text: "manual synthetic text",
    id: "last",
  });
  read(COOPERATION_ARM, "first", { type: "clear", id: "last" });
  edit(target, "manual synthetic text");
  const state = read();
  expect(state).toMatchObject({ human: 1, editing: true, fields: [] });
  next.focus();
  target.dispatchEvent(blurChange);
  expect(read()).toMatchObject({ human: 1, editing: false, fields: [] });
  expect(JSON.stringify(state)).not.toMatch(/private synthetic text|manual synthetic text/);
});

it("preserves editing when clicking inside a contenteditable host and releases on non-editable controls", () => {
  document.body.innerHTML =
    '<div id="editor" contenteditable="true" tabindex="0"><p>Paragraph</p><button id="chip" contenteditable="false" type="button">Remove</button></div><button id="outside" type="button">Done</button>';
  const read = collector();
  read();
  const editor = document.querySelector<HTMLElement>("#editor")!;
  const paragraph = editor.querySelector<HTMLElement>("p")!;
  const chip = editor.querySelector<HTMLElement>("#chip")!;
  Object.defineProperty(editor, "isContentEditable", { get: () => true });
  Object.defineProperty(paragraph, "isContentEditable", { get: () => true });
  Object.defineProperty(chip, "isContentEditable", { get: () => false });
  editor.focus();
  const before = new InputEvent("beforeinput", {
    bubbles: true,
    composed: true,
    inputType: "insertText",
    data: "Edited",
  });
  Object.defineProperty(before, "isTrusted", { value: true });
  editor.dispatchEvent(before);
  paragraph.textContent = "Edited";
  const input = new InputEvent("input", {
    bubbles: true,
    composed: true,
    inputType: "insertText",
    data: "Edited",
  });
  Object.defineProperty(input, "isTrusted", { value: true });
  editor.dispatchEvent(input);
  expect(read()).toMatchObject({ human: 1, editing: true });

  pointer(paragraph, "pointerdown");
  pointer(paragraph, "pointerup");
  pointer(paragraph, "click");
  expect(read()).toMatchObject({ human: 2, editing: true });

  pointer(chip, "pointerdown");
  pointer(chip, "pointerup");
  pointer(chip, "click");
  expect(read()).toMatchObject({ human: 3, editing: false });
});

it("releases select pointer state when the native menu swallows pointerup or is cancelled with Escape", () => {
  document.body.innerHTML =
    '<select aria-label="Category"><option value="a">A</option><option value="b">B</option></select>';
  const read = collector();
  read();
  const select = document.querySelector("select")!;

  pointer(select, "pointerdown");
  expect(read()).toMatchObject({ human: 0, pending: true, busy: false });
  const escape = new KeyboardEvent("keydown", { bubbles: true, key: "Escape" });
  Object.defineProperty(escape, "isTrusted", { value: true });
  select.dispatchEvent(escape);
  const escapeUp = new KeyboardEvent("keyup", { bubbles: true, key: "Escape" });
  Object.defineProperty(escapeUp, "isTrusted", { value: true });
  select.dispatchEvent(escapeUp);
  expect(read()).toMatchObject({ human: 0, pending: false, busy: false });

  pointer(select, "pointerdown");
  expect(read()).toMatchObject({ human: 0, pending: true, busy: false });
  select.value = "b";
  for (const type of ["input", "change"]) {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "isTrusted", { value: true });
    select.dispatchEvent(event);
  }
  expect(read()).toMatchObject({
    human: 1,
    pending: false,
    busy: false,
    editing: false,
  });
});

it("publishes scroll transitions once per burst and ignores idle window blur", () => {
  vi.useFakeTimers();
  document.body.innerHTML = "<button>Apply</button>";
  const read = collector();
  const initial = read()!;
  vi.mocked(chrome.runtime.sendMessage).mockClear();

  window.dispatchEvent(new Event("blur"));
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  expect(read()!.revision).toBe(initial.revision);

  document.dispatchEvent(new Event("scroll"));
  document.dispatchEvent(new Event("scroll"));
  document.dispatchEvent(new Event("scroll"));
  expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  expect(read()?.scrolling).toBe(true);

  vi.advanceTimersByTime(120);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2);
  expect(read()?.scrolling).toBe(false);
  vi.useRealTimers();
});

it("releases an editing hold when the window blurs so switching back to chat hands control back", () => {
  document.body.innerHTML = '<input aria-label="City" value="Shanghai">';
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  edit(target, "Beijing");
  expect(read()).toMatchObject({ human: 1, editing: true, busy: false });

  window.dispatchEvent(new Event("blur"));
  expect(read()).toMatchObject({ human: 1, editing: false, busy: false, pending: false });
});

it("clears text attribution when preparation fails before native dispatch", async () => {
  document.body.innerHTML = "<input>";
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  target.focus();
  const native = vi.fn();
  const runner = guardedRunner(createStubCdpRunner({ send: native }), {
    prepare: async (input) => {
      read(COOPERATION_ARM, "first", input);
      throw new Error("target changed");
    },
    finishInput: async (input) => {
      read(COOPERATION_ARM, "first", { type: "clear", id: input.id });
    },
  });
  await expect(runner.send(7, "Input.insertText", { text: "same text" })).rejects.toThrow(
    "target changed",
  );
  expect(native).not.toHaveBeenCalled();
  edit(target, "same text");
  expect(read()).toMatchObject({ human: 1, editing: true });
});

it("prioritizes a human key even when its text matches a pending native insertion", () => {
  document.body.innerHTML = "<input>";
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  target.focus();
  read(COOPERATION_ARM, "first", { type: "beforeinput", text: "x", id: "agent" });
  const key = new KeyboardEvent("keydown", { bubbles: true, key: "x" });
  Object.defineProperty(key, "isTrusted", { value: true });
  target.dispatchEvent(key);
  edit(target, "x");
  expect(read()).toMatchObject({ human: 1, editing: true });
});

it("does not treat an unmatched keyless command key as human before a native insertion", () => {
  // Background tabs throttle the 0ms attribution timer, so the keyup left by a
  // CDP focus flush would otherwise still mark the next insertText as human.
  document.body.innerHTML = "<input>";
  const read = collector();
  read();
  const target = document.querySelector("input")!;
  target.focus();
  for (const type of ["keydown", "keyup"]) {
    const key = new KeyboardEvent(type, { bubbles: true, key: "" });
    Object.defineProperty(key, "isTrusted", { value: true });
    target.dispatchEvent(key);
  }
  read(COOPERATION_ARM, "first", { type: "beforeinput", text: "x", id: "agent" });
  edit(target, "x");
  expect(read()).toMatchObject({ human: 0, editing: false });
  // A real keystroke still transfers control.
  const key = new KeyboardEvent("keydown", { bubbles: true, key: "y" });
  Object.defineProperty(key, "isTrusted", { value: true });
  target.dispatchEvent(key);
  edit(target, "xy");
  expect(read()).toMatchObject({ human: 1, editing: true });
});

it("recognizes editing events retargeted from a closed shadow input", () => {
  document.body.innerHTML = '<div id="host"></div>';
  const host = document.querySelector<HTMLElement>("#host")!;
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = '<input aria-label="Closed note">';
  const read = collector((element) => (element === host ? root : null));
  read();
  const target = root.querySelector("input")!;
  target.focus();
  const dispatch = (type: string) => {
    const event = new InputEvent(type, {
      bubbles: true,
      composed: true,
      inputType: "insertText",
      data: "human",
    });
    Object.defineProperty(event, "isTrusted", { value: true });
    host.dispatchEvent(event);
  };
  dispatch("beforeinput");
  target.value = "human";
  dispatch("input");
  expect(read()).toMatchObject({ human: 1, editing: true, fields: [{ value: "human" }] });
});

it.each([
  '<input readonly value="selected">',
  '<input type="checkbox">',
  '<input type="radio">',
  '<input type="range">',
  "<select><option>Selected</option></select>",
])("returns control after a discrete control interaction: %s", (html) => {
  document.body.innerHTML = html;
  const read = collector();
  read();
  const target = document.body.firstElementChild!;
  pointer(target, "pointerdown");
  pointer(target, "pointerup");
  pointer(target, "click");
  expect(read()).toMatchObject({ human: 1, editing: false, busy: false });
});

it("distinguishes identically labelled fields and observes open shadow controls", () => {
  document.body.innerHTML = '<input aria-label="Choice"><div id="host"></div>';
  const shadow = document.querySelector("#host")!.attachShadow({ mode: "open" });
  shadow.innerHTML = '<input aria-label="Choice" value="second">';
  const read = collector();
  const first = read()!;
  expect(first.fields).toHaveLength(2);
  expect(new Set(first.fields.map((f) => f.id)).size).toBe(2);
  expect(first.fieldsComplete).toBe(true);
  edit(shadow.querySelector("input")!, "human note");
  expect(read()).toMatchObject({ editing: true, events: [{ type: "input", label: "Choice" }] });
});

it("keeps native input attribution valid across renderer delay without accepting nearby human input", () => {
  document.body.innerHTML = "<button>Continue</button>";
  const read = collector();
  read();
  const timestamp = Date.now();
  read(COOPERATION_ARM, "first", { type: "pointerdown", x: 0, y: 0, timestamp });
  vi.spyOn(Date, "now").mockReturnValue(timestamp + 500);
  const event = new MouseEvent("pointerdown", { bubbles: true });
  Object.defineProperties(event, {
    isTrusted: { value: true },
    timeStamp: { value: timestamp - performance.timeOrigin },
  });
  document.querySelector("button")!.dispatchEvent(event);
  expect(read()).toMatchObject({ human: 0 });
  completeInput(
    document.querySelector("button")!,
    new MouseEvent("pointerdown", { bubbles: true }),
  );
  expect(read()).toMatchObject({ human: 1 });
  vi.restoreAllMocks();
});

it("attributes a keyless caret command to the Agent while preserving subsequent human input", async () => {
  document.body.innerHTML = '<input aria-label="Quantity" value="1">';
  const read = collector();
  read();
  const press = (key: string, timestamp: number) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, key });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: timestamp - performance.timeOrigin },
    });
    completeInput(document.querySelector("input")!, event);
  };
  const cdp = createStubCdpRunner({
    send: vi.fn(async (_tabId, _method, params: any) => {
      // Chromium emits an empty key for native editor commands without a key descriptor.
      press(params?.key ?? "", (params?.timestamp ?? 0) * 1000);
      return {} as never;
    }),
  });
  const runner = guardedRunner(cdp, {
    prepare: async (input) => {
      read(COOPERATION_ARM, "first", input);
    },
  });
  await runner.send(7, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    commands: ["moveToEndOfDocument"],
  });
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
  press("2", Date.now());
  expect(read()).toMatchObject({ human: 1, editing: true, busy: true });
});

it("samples text overflow locally without publishing full values or a value digest", () => {
  document.body.innerHTML = "<input>".repeat(65) + "<textarea></textarea>";
  const tail = document.querySelector("textarea")!;
  tail.value = "a".repeat(500) + "private-tail";
  const read = collector();
  const first = read()!;
  expect(first.fieldsComplete).toBe(false);
  expect(first.overflowSample).toBeDefined();
  expect(read()).toMatchObject({ overflowSample: first.overflowSample, revision: first.revision });
  expect(JSON.stringify(first)).not.toContain("private-tail");
  tail.value += "!";
  const next = read()!;
  expect(next.revision).toBeGreaterThan(first.revision);
  expect(next.overflowSample).toBe(first.overflowSample);
  tail.replaceWith(tail.cloneNode(true));
  expect(read()!.overflowSample).not.toBe(first.overflowSample);
  document.body.append(document.createElement("select"));
  expect(read()!.overflowSample).toBeUndefined();
});

it("detects silent value changes beyond the bounded delta and excludes password values", () => {
  document.body.innerHTML =
    Array.from(
      { length: 65 },
      (_, index) => `<input aria-label="Field ${index}" value="old">`,
    ).join("") + '<input type="password" value="private-value">';
  const read = collector();
  const first = read()!;
  expect(first.fieldsComplete).toBe(false);
  expect(first.fields).toHaveLength(64);
  expect(first.overflowSample).toBeUndefined();
  document.querySelectorAll("input")[64].value = "new";
  const second = read()!;
  expect(second.revision).toBeGreaterThan(first.revision);
  expect(JSON.stringify(second)).not.toContain("private-value");
});

it("keeps codes and card details the person types out of field state", () => {
  document.body.innerHTML =
    '<input aria-label="Code" autocomplete="one-time-code">' +
    '<input aria-label="Card" autocomplete="billing cc-number">' +
    '<input aria-label="City">';
  const read = collector();
  read();
  for (const [input, value] of [...document.querySelectorAll("input")].map(
    (input, index) => [input, ["482913", "4111111111111111", "Shanghai"][index]] as const,
  )) {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const state = read()!;
  expect(state.fields).toEqual([expect.objectContaining({ label: "City", value: "Shanghai" })]);
  expect(JSON.stringify(state)).not.toMatch(/482913|4111111111111111/);
});

it("keeps a password field shown as text and newly marked secret fields out of field state", () => {
  document.body.innerHTML =
    '<input id="pw" type="password" aria-label="Password">' +
    '<input id="code" type="text" aria-label="Code" value="482913">';
  const read = collector();
  expect(read()?.fields).toEqual([expect.objectContaining({ label: "Code", value: "482913" })]);

  const pw = document.querySelector<HTMLInputElement>("#pw")!;
  pw.type = "text";
  pw.value = "BSK_SYNTHETIC_PASSWORD";
  pw.dispatchEvent(new Event("input", { bubbles: true }));

  const code = document.querySelector<HTMLInputElement>("#code")!;
  code.setAttribute("autocomplete", "one-time-code");

  const state = read()!;
  expect(state.fields).toEqual([]);
  expect(JSON.stringify(state)).not.toMatch(/BSK_SYNTHETIC_PASSWORD|482913/);
});

it("keeps a password shown as text out of field state when its type never changed in view", () => {
  // Shown before capture started, so no type change was ever observed.
  document.body.innerHTML =
    '<input name="password" type="text" aria-label="Password" value="BSK_SYNTHETIC_SHOWN">' +
    '<span id="slot"><input type="password" name="confirm_password" aria-label="Confirm"></span>' +
    '<input aria-label="City" value="Shanghai">';
  const read = collector();
  expect(read()?.fields).toEqual([expect.objectContaining({ label: "City", value: "Shanghai" })]);

  // A framework toggle that swaps the node instead of changing its type.
  document.querySelector("#slot")!.innerHTML =
    '<input type="text" name="confirm_password" aria-label="Confirm">';
  const swapped = document.querySelector<HTMLInputElement>('[name="confirm_password"]')!;
  swapped.value = "BSK_SYNTHETIC_SWAPPED";
  swapped.dispatchEvent(new Event("input", { bubbles: true }));

  const state = read()!;
  expect(state.fields).toEqual([expect.objectContaining({ label: "City", value: "Shanghai" })]);
  expect(JSON.stringify(state)).not.toMatch(/BSK_SYNTHETIC/);
});

it("does not describe ambiguous or truncated field values as complete incremental evidence", () => {
  document.body.innerHTML =
    '<input aria-label="City"><input aria-label="City"><textarea aria-label="Notes"></textarea>';
  document.querySelector("textarea")!.value = "x".repeat(600);
  const read = collector();
  expect(read()?.fieldsComplete).toBe(false);
  const first = read()!;
  document.querySelector("textarea")!.value = "x".repeat(599) + "y";
  expect(read()!.revision).toBeGreaterThan(first.revision);
});

it("does not acquire an editing lease when scrolling over an input", () => {
  document.body.innerHTML = '<input aria-label="City">';
  const read = collector();
  read();
  pointer(document.querySelector("input")!, "wheel");
  expect(read()).toMatchObject({ human: 0, editing: false, busy: false });
});

it("listens for wheel only while collecting so pages keep legacy mousewheel handlers", () => {
  // Chromium does not run a node's `mousewheel` listeners when it has a `wheel` listener.
  const added = [vi.spyOn(document, "addEventListener"), vi.spyOn(window, "addEventListener")];
  const removed = vi.spyOn(window, "removeEventListener");
  const wheel = (...spies: (typeof removed)[]) =>
    spies.flatMap((spy) => spy.mock.calls).filter(([type]) => type === "wheel").length;
  const read = collector();
  expect(wheel(...added)).toBe(0);
  read();
  expect(wheel(...added)).toBe(1);
  read(COOPERATION_DISABLE);
  expect(wheel(removed)).toBe(1);
});

it("attributes an Agent wheel that an earlier document listener stops", () => {
  document.body.innerHTML = '<input type="number" aria-label="Volume" value="5">';
  const field = document.querySelector("input")!;
  // Registered by the page before cooperation starts; its wheel handler changes the value.
  const stop = (event: Event) => {
    event.stopImmediatePropagation();
    field.value = String(Number(field.value) + 1);
    const input = new InputEvent("input", { bubbles: true });
    Object.defineProperty(input, "isTrusted", { value: true });
    field.dispatchEvent(input);
  };
  document.addEventListener("wheel", stop, true);
  try {
    const read = collector();
    read();
    const timestamp = Date.now();
    const point = { x: 10, y: 20 };
    const wheel = () => {
      // happy-dom's WheelEvent is not a MouseEvent; Chromium's is.
      const event = new MouseEvent("wheel", { bubbles: true, clientX: point.x, clientY: point.y });
      Object.defineProperties(event, {
        isTrusted: { value: true },
        timeStamp: { value: timestamp - performance.timeOrigin },
      });
      field.dispatchEvent(event);
    };
    read(COOPERATION_ARM, "first", { type: "wheel", ...point, timestamp });
    wheel();
    expect(read()).toMatchObject({ human: 0 });
    wheel();
    expect(read()).toMatchObject({ human: 1 });
  } finally {
    document.removeEventListener("wheel", stop, true);
  }
});

it("preserves editing across a focus transition into a shadow field", async () => {
  document.body.innerHTML =
    '<input type="range"><div id="host" tabindex="0"></div><button>Done</button>';
  const root = document.querySelector("#host")!.attachShadow({ mode: "open" });
  root.innerHTML = '<input aria-label="Shadow note">';
  const read = collector();
  read();
  const outer = document.querySelector<HTMLInputElement>("input")!;
  const focusout = (target: Element, relatedTarget: Element) => {
    const event = new FocusEvent("focusout", { bubbles: true, composed: true, relatedTarget });
    Object.defineProperty(event, "isTrusted", { value: true });
    target.dispatchEvent(event);
  };
  outer.focus();
  const input = root.querySelector<HTMLInputElement>("input")!;
  pointer(input, "pointerdown");
  focusout(outer, root.host);
  input.focus();
  pointer(input, "pointerup");
  edit(input, "human note");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(read()).toMatchObject({ editing: true, busy: false });
  focusout(input, document.querySelector("button")!);
  document.querySelector("button")!.focus();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(read()).toMatchObject({ editing: false });
});

it("loads silently with zero startup messages and zero DOM listeners until explicitly armed", async () => {
  const closedRoots = new WeakMap<HTMLElement, ShadowRoot>();
  document.body.innerHTML =
    '<input aria-label="City" value="Shanghai"><div id="preexisting-closed"></div>';
  const preHost = document.querySelector<HTMLElement>("#preexisting-closed")!;
  const preClosed = preHost.attachShadow({ mode: "closed" });
  closedRoots.set(preHost, preClosed);

  const read = collector((el) => closedRoots.get(el) ?? null);
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();

  // Unarmed mutations and human pointer events are ignored before COOPERATION_ARM_FRAME / COOPERATION_READ.
  const field = document.querySelector<HTMLInputElement>("input")!;
  const press = new MouseEvent("pointerdown", { bubbles: true, clientX: 5, clientY: 5 });
  Object.defineProperty(press, "isTrusted", { value: true });
  field.dispatchEvent(press);
  document.body.appendChild(document.createElement("span")).textContent = "unarmed";

  expect(read(COOPERATION_ARM_FRAME)).toEqual({ ok: true });

  // Once armed (even before any `COOPERATION_READ` grants a lease or traverses `controls()`),
  // dynamically inserted light-DOM and closed-ShadowRoot subframes emit `COOPERATION_SUBFRAME_READY`.
  const firstFrame = document.createElement("iframe");
  const secondFrame = document.createElement("iframe");
  document.body.append(firstFrame, secondFrame);
  await vi.waitFor(
    () => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
        kind: COOPERATION_SUBFRAME_READY,
      });
    },
    { interval: 5 },
  );

  // Pre-existing closed ShadowRoot observed solely by `COOPERATION_ARM_FRAME` reports dynamic iframes.
  vi.mocked(chrome.runtime.sendMessage).mockClear();
  preClosed.appendChild(document.createElement("iframe"));
  await vi.waitFor(
    () => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
        kind: COOPERATION_SUBFRAME_READY,
      });
    },
    { interval: 5 },
  );

  // Dynamically inserted closed ShadowRoot host containing an iframe reports `COOPERATION_SUBFRAME_READY`
  // AND continues observing subsequent iframe insertions inside that closed ShadowRoot.
  vi.mocked(chrome.runtime.sendMessage).mockClear();
  const dynamicHost = document.createElement("div");
  const dynamicClosed = dynamicHost.attachShadow({ mode: "closed" });
  closedRoots.set(dynamicHost, dynamicClosed);
  dynamicClosed.appendChild(document.createElement("iframe"));
  document.body.appendChild(dynamicHost);
  await vi.waitFor(
    () => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
        kind: COOPERATION_SUBFRAME_READY,
      });
    },
    { interval: 5 },
  );

  vi.mocked(chrome.runtime.sendMessage).mockClear();
  dynamicClosed.appendChild(document.createElement("iframe"));
  await vi.waitFor(
    () => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
        kind: COOPERATION_SUBFRAME_READY,
      });
    },
    { interval: 5 },
  );

  expect(read()).toMatchObject({
    human: 0,
    structure: 0,
  });
});

it.each([
  ["leased", "lease-arm"],
  ["lease-less", undefined],
] as const)("tears down all capture listeners and MutationObserver on COOPERATION_DISABLE after %s COOPERATION_ARM_FRAME", async (_mode, armLease) => {
  const docAdd = vi.spyOn(document, "addEventListener");
  const docRemove = vi.spyOn(document, "removeEventListener");
  const winAdd = vi.spyOn(window, "addEventListener");
  const winRemove = vi.spyOn(window, "removeEventListener");

  const read = collector();
  expect(docAdd).not.toHaveBeenCalled();
  expect(winAdd).not.toHaveBeenCalled();

  expect(read(COOPERATION_ARM_FRAME, armLease)).toEqual({ ok: true });
  const attachedDocEvents = docAdd.mock.calls.map(([type]) => type);
  const attachedWinEvents = winAdd.mock.calls.map(([type]) => type);
  expect(attachedDocEvents.length).toBeGreaterThanOrEqual(19);
  expect(attachedWinEvents).toEqual(expect.arrayContaining(["blur", "wheel"]));

  // Release tears down every attached listener and disconnects the MutationObserver.
  expect(read(COOPERATION_DISABLE, armLease ?? "release-lease")).toMatchObject({ busy: false });
  expect(docRemove.mock.calls.map(([type]) => type)).toEqual(attachedDocEvents);
  expect(winRemove.mock.calls.map(([type]) => type)).toEqual(attachedWinEvents);

  // After disable, dynamic iframes no longer trigger COOPERATION_SUBFRAME_READY.
  vi.mocked(chrome.runtime.sendMessage).mockClear();
  document.body.appendChild(document.createElement("iframe"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();

  // A delayed COOPERATION_ARM_FRAME with a retired lease is ignored instead of re-arming.
  if (armLease) {
    docAdd.mockClear();
    winAdd.mockClear();
    expect(read(COOPERATION_ARM_FRAME, armLease)).toEqual({ ok: false });
    expect(docAdd).not.toHaveBeenCalled();
    expect(winAdd).not.toHaveBeenCalled();
  }
});

it("ignores internal data-bsk-* attributes and browser-skill-overlay mutations and UI interactions", async () => {
  document.body.innerHTML =
    '<input id="search" aria-label="Search" value="ok"><input id="secret" aria-label="Secret" value="s3cr3t">';
  const read = collector();
  const initial = read()!;

  // Recording / sensitive-field private markers and overlay host mount must not advance `structure` or `revision`.
  document.documentElement.setAttribute("data-bsk-record-document", "doc-1");
  const secret = document.querySelector<HTMLInputElement>("#secret")!;
  secret.setAttribute("data-bsk-record-password", "");
  const overlayHost = document.createElement("browser-skill-overlay");
  overlayHost.setAttribute("data-bsk-overlay", "");
  const shadow = overlayHost.attachShadow({ mode: "open" });
  shadow.innerHTML =
    '<div class="help-card"><input id="help-note" aria-label="Help note"><button id="help-send">Continue</button></div>';
  document.documentElement.appendChild(overlayHost);

  await Promise.resolve();
  expect(read()).toMatchObject({
    document: initial.document,
    revision: initial.revision,
    structure: 0,
    human: 0,
    editing: false,
  });

  // Clicking, focusing, and typing inside the extension's own ShadowRoot UI must not advance `human` or `editing`.
  const helpNote = shadow.querySelector<HTMLInputElement>("#help-note")!;
  const helpSend = shadow.querySelector<HTMLButtonElement>("#help-send")!;
  for (const target of [helpNote, helpSend]) {
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      composed: true,
      clientX: 4,
      clientY: 4,
    });
    Object.defineProperty(down, "isTrusted", { value: true });
    target.dispatchEvent(down);
  }
  helpNote.focus();
  helpNote.value = "User typed note inside HelpRequestOverlay";
  const inputEvent = new InputEvent("input", { bubbles: true, composed: true });
  Object.defineProperty(inputEvent, "isTrusted", { value: true });
  helpNote.dispatchEvent(inputEvent);

  const afterOverlay = read()!;
  expect(afterOverlay).toMatchObject({
    revision: initial.revision,
    structure: 0,
    human: 0,
    editing: false,
  });
  expect(afterOverlay.fields).toEqual([expect.objectContaining({ label: "Search", value: "ok" })]);
  // Removing the recording DOM attribute after cleanup must not re-expose the secret field to cooperation.
  secret.removeAttribute("data-bsk-record-password");
  expect(read()!.fields).toEqual([expect.objectContaining({ label: "Search", value: "ok" })]);
  overlayHost.remove();
  document.documentElement.removeAttribute("data-bsk-record-document");
});

it("classifies a non-submitted media timeline without masking business fields", () => {
  document.body.innerHTML =
    '<video id="preview"></video><label>Playback progress<input id="timeline" type="range" value="1"></label><input aria-label="Order total" value="100"><input type="range" aria-label="Order amount" value="10">';
  const read = collector();
  const before = read()!;
  expect(before.fields[0]).toMatchObject({ value: "1", kind: "media_progress" });
  expect(before.fields.slice(1).every((field) => field.kind === undefined)).toBe(true);
  const progress = document.querySelector<HTMLInputElement>("#timeline")!;
  progress.value = "2";
  expect(read()!.fields[0]).toMatchObject({ value: "2", kind: "media_progress" });
  progress.name = "order_amount";
  expect(read()!.fields[0].kind).toBeUndefined();
});

it.each([
  "form",
  "external",
  "ambiguous",
  "missing",
])("does not classify a %s timeline as incidental", (kind) => {
  document.body.innerHTML =
    '<video id="preview"></video><input id="timeline" type="range" aria-label="Playback progress">';
  const timeline = document.querySelector<HTMLInputElement>("#timeline")!;
  if (kind === "form") {
    const form = document.createElement("form");
    document.body.append(form);
    form.append(timeline);
  }
  if (kind === "external") {
    const form = document.createElement("form");
    form.id = "order";
    document.body.append(form);
    timeline.setAttribute("form", "order");
  }
  if (kind === "ambiguous") document.body.append(document.createElement("video"));
  if (kind === "missing") document.querySelector("video")!.remove();
  expect(collector()()!.fields[0].kind).toBeUndefined();
});

it("reports programmatic focus changes even without a human event", () => {
  document.body.innerHTML = '<button id="pause">Pause</button><input id="order">';
  const read = collector();
  const first = read()!.focus;
  document.querySelector<HTMLInputElement>("#order")!.focus();
  const current = read()!;
  expect(current.focus).not.toBe(first);
  expect(current.human).toBe(0);
});

it("records media sources independently of playback time, including runtime-only source changes", () => {
  document.body.innerHTML = '<video><source src="one.webm" type="video/webm"></video>';
  const video = document.querySelector("video")!;
  const source = video.querySelector("source")!;
  const read = collector();
  const first = read()!;
  video.currentTime = 1;
  expect(read()!.media).toEqual(first.media);
  source.src = "two.webm";
  const changed = read()!;
  expect(changed.media).not.toEqual(first.media);
  expect(changed.revision).toBeGreaterThan(first.revision);
  Object.defineProperty(video, "currentSrc", { configurable: true, value: "selected.webm" });
  const selected = read()!;
  expect(selected.media![0].currentSrc).toBe("selected.webm");
  expect(selected.revision).toBeGreaterThan(changed.revision);
  Object.defineProperty(video, "srcObject", { configurable: true, value: {} });
  const stream = read()!;
  expect(stream.media![0].srcObject).toEqual(expect.any(String));
  Object.defineProperty(video, "srcObject", { configurable: true, value: {} });
  expect(read()!.media![0].srcObject).not.toBe(stream.media![0].srcObject);
});

it("collects media and deep focus in open shadow roots", () => {
  document.body.innerHTML = '<div id="host"></div>';
  const root = document.querySelector("#host")!.attachShadow({ mode: "open" });
  root.innerHTML = '<audio><source src="one.ogg"></audio><button>Pause</button>';
  const read = collector();
  expect(read()!.focusIsDocument).toBe(true);
  root.querySelector<HTMLButtonElement>("button")!.focus();
  const focused = read()!;
  expect(focused.focusIsDocument).toBe(false);
  expect(focused.media).toHaveLength(1);
  root.querySelector("source")!.src = "two.ogg";
  expect(read()!.media).not.toEqual(focused.media);
});

it("collects source and recipient changes inside closed shadow roots", () => {
  document.body.innerHTML = '<div id="host"></div>';
  const host = document.querySelector<HTMLElement>("#host")!;
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML =
    '<video><source src="one.webm"></video><button>Pause</button><button>Buy</button>';
  const read = collector((element) => (element === host ? root : null));
  const buttons = root.querySelectorAll<HTMLButtonElement>("button");
  buttons[0].focus();
  const first = read()!;
  expect(host.shadowRoot).toBeNull();
  expect(first.media).toHaveLength(1);
  buttons[1].focus();
  root.querySelector("source")!.src = "two.webm";
  const changed = read()!;
  expect(changed.focus).not.toBe(first.focus);
  expect(changed.media).not.toEqual(first.media);
  expect(changed.revision).toBeGreaterThan(first.revision);
});

it.each([
  "matched",
  "wrong-time",
  "expired",
] as const)("attributes an atomic Enter keypress only in its native task (%s)", async (scenario) => {
  document.body.innerHTML = '<form><input aria-label="Query"></form>';
  const target = document.querySelector("input")!;
  const form = document.querySelector("form")!;
  const read = collector();
  read();
  const timestamp = Date.now();
  const key = (type: string, offset = 0) => {
    const event = new KeyboardEvent(type, { key: "Enter", bubbles: true });
    Object.defineProperties(event, {
      isTrusted: { value: true },
      timeStamp: { value: timestamp + offset - performance.timeOrigin },
    });
    target.dispatchEvent(event);
  };
  const submit = () => {
    const event = new Event("submit", { bubbles: true });
    Object.defineProperty(event, "isTrusted", { value: true });
    form.dispatchEvent(event);
  };
  read(COOPERATION_ARM, "first", { type: "keydown", key: "Enter", timestamp, keypress: true });
  key("keydown");
  if (scenario === "expired") await new Promise((resolve) => setTimeout(resolve, 0));
  key("keypress", scenario === "wrong-time" ? 5 : 0);
  submit();
  key("keyup");
  expect(read()?.human).toBe(scenario === "matched" ? 0 : 1);
  // A later unarmed person still owns their keypress and submission.
  key("keydown", 10);
  key("keypress", 10);
  submit();
  key("keyup", 10);
  expect(read()?.human).toBe(scenario === "matched" ? 1 : 2);
});

const page =
  '<header><span id="cell" data-rev="0">Version: rev-0</span><p id="other">Other</p></header>';
/** How far each counter moved across `change`, and what the frame logged for it. */
function across(read: () => FrameState | undefined, change: () => void) {
  const before = read()!;
  change();
  const after = read()!;
  return {
    structure: after.structure - before.structure,
    textual: after.textual! - before.textual!,
    texts: after.texts!.slice(before.texts!.length),
    after,
  };
}

it("logs a batch that only replaces visible text, whichever way the page writes it", () => {
  document.body.innerHTML = page;
  const read = collector();
  const cell = document.querySelector<HTMLElement>("#cell")!;

  // The arena's own update: page-private data and textContent in one task.
  const first = across(read, () => {
    cell.dataset.rev = "1";
    cell.textContent = "Version: rev-1";
  });
  expect(first).toMatchObject({ structure: 1, textual: 1 });
  expect(first.texts).toEqual([
    {
      sequence: first.after.textual,
      id: expect.any(String),
      label: "span#cell",
      previous_value: "Version: rev-0",
      value: "Version: rev-1",
    },
  ]);

  const second = across(read, () => {
    (cell.firstChild as Text).data = "  Version:\n rev-2 ";
  });
  expect(second).toMatchObject({ structure: 1, textual: 1 });
  expect(second.texts).toMatchObject([
    { previous_value: "Version: rev-1", value: "Version: rev-2" },
  ]);

  // Two writes before anyone reads are one replacement, first text to last.
  const third = across(read, () => {
    cell.textContent = "Version: rev-3";
    cell.textContent = "Version: rev-4";
  });
  expect(third.texts).toMatchObject([
    { previous_value: "Version: rev-2", value: "Version: rev-4" },
  ]);
});

it.each<[string, () => unknown]>([
  ["a node is added", () => document.querySelector("header")!.append(document.createElement("b"))],
  ["text appears where there was none", () => document.querySelector("header")!.append("new")],
  ["text is emptied", () => (document.querySelector("#cell")!.textContent = "")],
  ["a class changes", () => document.querySelector("#cell")!.setAttribute("class", "hidden")],
  ["the element is hidden", () => document.querySelector("#cell")!.setAttribute("hidden", "")],
  // The observation reads data-state, and a style sheet reads data-shown.
  ["observed data changes", () => document.querySelector("#cell")!.setAttribute("data-state", "x")],
  ["styled data changes", () => document.querySelector("#cell")!.setAttribute("data-shown", "no")],
  [
    "punctuated data-* attribute changes",
    () => document.querySelector("#cell")!.setAttribute("data-shown.now", "no"),
  ],
  ["a heading changes", () => (document.querySelector("h2")!.textContent = "Renamed")],
  ["a label changes", () => (document.querySelector("label")!.textContent = "Renamed")],
  // Refs inside a row or list item are identified by its text.
  ["a list item changes", () => (document.querySelector("li")!.textContent = "Renamed")],
  ["a table cell changes", () => (document.querySelector("td")!.textContent = "Renamed")],
  ["a name source changes", () => (document.querySelector("#named")!.textContent = "Renamed")],
  ["the old text is not unique", () => (document.querySelector("#twin")!.textContent = "Solo")],
  [
    "text changes along with structure",
    () => {
      document.querySelector("#cell")!.textContent = "Version: rev-1";
      document.querySelector("#other")!.remove();
    },
  ],
])("keeps requiring a fresh observation when %s", (_name, change) => {
  document.body.innerHTML = `<style>[data-shown="no"] { display: none }</style>${page}
    <h2>Title</h2><label>Name</label><span id="named">Describes</span>
    <button aria-describedby="named">Go</button><i id="twin">Twin</i><i>Twin</i>
    <ul><li>Item</li></ul><table><tbody><tr><td>Cell</td></tr></tbody></table>`;
  const read = collector();
  expect(across(read, change)).toMatchObject({ structure: 1, textual: 0, texts: [] });
});

it("marks the log incomplete once it drops a replacement", () => {
  document.body.innerHTML = page;
  const read = collector();
  const cell = document.querySelector("#cell")!;
  read();
  for (let version = 1; version <= 70; version++) {
    // Exercise multiple scan windows.
    vi.setSystemTime(Date.now() + 200);
    cell.textContent = `Version: rev-${version}`;
    read();
  }
  const state = read()!;
  expect(state.textual).toBe(70);
  expect(state.texts).toHaveLength(64);
  expect(state.texts![0]).toMatchObject({ sequence: 7, value: "Version: rev-7" });
  expect(state.textFloor).toBe(6);
});

it("keeps a single fast ticker patchable and still detects a duplicate in another attribute", () => {
  document.body.innerHTML = page;
  const cell = document.querySelector("#cell")!;
  document.querySelector("#other")!.setAttribute("title", "Tick 24");
  const read = collector();
  read();
  for (let i = 1; i <= 24; i++) {
    if (i % 2) cell.textContent = `Tick ${i}`;
    else (cell.firstChild as Text).data = `Tick ${i}`;
    read();
  }
  expect(read()).toMatchObject({ structure: 24, textual: 24 });
  expect(
    across(read, () => {
      cell.textContent = "Tick 25";
    }),
  ).toMatchObject({ textual: 0, texts: [] });
});

it("drops ticker evidence after another mutation, including an edit in a shadow tree", () => {
  document.body.innerHTML = page;
  const shadow = document.querySelector("#other")!.attachShadow({ mode: "open" });
  shadow.innerHTML = "<span>Other</span>";
  const cell = document.querySelector("#cell")!;
  const read = collector();
  read();
  for (let i = 1; i <= 3; i++) {
    cell.textContent = `Tick ${i}`;
    read();
  }
  shadow.querySelector("span")!.textContent = "Tick 3";
  read();
  expect(
    across(read, () => {
      cell.textContent = "Tick 4";
    }),
  ).toMatchObject({ textual: 0, texts: [] });
});

it("still limits document scans to ten per second when alternating text targets", () => {
  document.body.innerHTML = page;
  const read = collector();
  const cells = document.querySelectorAll("#cell, #other");
  read();
  for (let version = 1; version <= 12; version++) {
    cells[version % 2].textContent = `Version: rev-${version}`;
    read();
  }
  expect(read()).toMatchObject({ structure: 12, textual: 10 });
});

it("reports whether a style tied to focus could show or hide content", () => {
  document.body.innerHTML = `<style>
      button:focus { outline: 2px solid; color: red }
      #menu-button:focus + .panel { display: block }
    </style>
    <button id="plain">Plain</button>
    <div class="menu"><button id="menu-button">Open</button><div class="panel">Panel</div></div>`;
  const read = collector();
  expect(read()).toMatchObject({ focusNeutral: true });
  document.querySelector<HTMLElement>("#plain")!.focus();
  expect(read()).toMatchObject({ focusNeutral: true });
  document.querySelector<HTMLElement>("#menu-button")!.focus();
  expect(read()).toMatchObject({ focusNeutral: false });
});

it("deduplicates shared shadow stylesheets, limits focus queries to active focus paths, and prunes detached shadow roots without dropping live ones", () => {
  let cssRulesAccesses = 0;
  const sharedRules = [
    {
      type: 1,
      selectorText: "button:focus + .panel",
      style: {
        length: 1,
        item: () => "display",
        getPropertyValue: () => "",
      },
    },
  ];
  const sharedSheet = {
    get cssRules() {
      cssRulesAccesses += 1;
      return sharedRules;
    },
  } as unknown as CSSStyleSheet;

  const hosts: HTMLElement[] = [];
  const rootsList: ShadowRoot[] = [];
  for (let i = 0; i < 6; i++) {
    const host = document.createElement("x-widget");
    const sr = host.attachShadow({ mode: "open" });
    sr.innerHTML = `<button>Open ${i}</button><div class="panel">Panel ${i}</div><input value="v${i}">`;
    Object.defineProperty(sr, "adoptedStyleSheets", {
      configurable: true,
      get: () => [sharedSheet],
    });
    document.body.append(host);
    hosts.push(host);
    rootsList.push(sr);
  }
  const read = collector((el) => el.shadowRoot);
  expect(read()).toMatchObject({ focusNeutral: true });
  // Shared CSSStyleSheet must only have its rules walked once despite 6 ShadowRoots.
  const initialRuleReads = cssRulesAccesses;
  expect(initialRuleReads).toBeLessThanOrEqual(2);

  // Focusing inside shadow root 2 should avoid querying unfocused shadow roots (0, 1, 3, 4, 5).
  const querySpies = rootsList.map((sr) => vi.spyOn(sr, "querySelector"));
  const btn2 = rootsList[2]!.querySelector("button")!;
  btn2.focus();
  for (const spy of querySpies) spy.mockClear();
  read();
  expect(querySpies[2]).toHaveBeenCalled();
  expect(querySpies[0]).not.toHaveBeenCalled();
  expect(querySpies[4]).not.toHaveBeenCalled();

  // Removing one shadow host must prune only that detached root without breaking observation of live ones.
  const detachedInput = rootsList[5]!.querySelector("input")!;
  const liveInput = rootsList[0]!.querySelector("input")!;
  hosts[5]!.remove();
  read();
  const baselineRev = read()!.revision;
  // Mutations inside the already-detached ShadowRoot must be ignored.
  detachedInput.setAttribute("data-after-detach", "1");
  expect(read()!.revision).toBe(baselineRev);
  // Mutations in remaining live ShadowRoots must still advance revision without re-disconnecting everything.
  liveInput.setAttribute("data-live", "1");
  expect(read()!.revision).toBeGreaterThan(baselineRev);
});

it("recovers after pending @import stylesheet finishes loading, invalidates constructed stylesheet replaceSync, and checks slotted :focus-within", () => {
  let importLoaded = false;
  const pendingSheet = {
    ownerNode: document.body,
    get cssRules() {
      return [
        {
          type: 3,
          get styleSheet() {
            return importLoaded
              ? {
                  cssRules: [
                    {
                      type: 1,
                      selectorText: "[data-late]",
                      style: { length: 1, item: () => "display", getPropertyValue: () => "" },
                    },
                  ],
                }
              : null;
          },
        },
      ];
    },
  } as unknown as CSSStyleSheet;

  let constructedRules = [
    {
      type: 1,
      selectorText: "[data-first]",
      style: { length: 1, item: () => "display", getPropertyValue: () => "" },
    },
  ];
  const constructedSheet = {
    ownerNode: null,
    get cssRules() {
      return constructedRules;
    },
  } as unknown as CSSStyleSheet;

  const slotHost = document.createElement("x-slotted");
  const slotSr = slotHost.attachShadow({ mode: "open" });
  const slotStyleRules = [
    {
      type: 1,
      selectorText: ".wrap:focus-within .menu",
      style: { length: 1, item: () => "display", getPropertyValue: () => "" },
    },
  ];
  Object.defineProperty(slotSr, "adoptedStyleSheets", {
    configurable: true,
    get: () => [
      {
        ownerNode: null,
        get cssRules() {
          return slotStyleRules;
        },
      } as unknown as CSSStyleSheet,
      constructedSheet,
    ],
  });
  slotSr.innerHTML = `<div class="wrap"><slot></slot><div class="menu">Menu</div></div>`;
  const slottedInput = document.createElement("input");
  slotHost.append(slottedInput);
  document.body.append(slotHost);

  const origStyleSheets = Object.getOwnPropertyDescriptor(Document.prototype, "styleSheets");
  Object.defineProperty(document, "styleSheets", {
    configurable: true,
    get: () => [pendingSheet],
  });
  try {
    const read = collector((el) => el.shadowRoot);
    // While @import.styleSheet is null, styleFacts is unreadable -> focusNeutral false.
    expect(read()).toMatchObject({ focusNeutral: false });

    // Once @import loads (top-level cssRules.length stays 1), sheetFactsCache must NOT pin readable:false.
    importLoaded = true;
    const afterImport = read()!;
    expect(afterImport.focusNeutral).toBe(true);

    // Same rule-count constructed replaceSync (different selector length) must invalidate styles.key.
    constructedRules = [
      {
        type: 1,
        selectorText: "[data-second-longer-attr]",
        style: { length: 1, item: () => "display", getPropertyValue: () => "" },
      },
    ];
    const revBefore = read()!.revision;
    slottedInput.setAttribute("data-second-longer-attr", "on");
    expect(read()!.revision).toBeGreaterThan(revBefore);

    // Focusing slotted light-DOM input must include host ShadowRoot so :focus-within is detected.
    if (!slottedInput.assignedSlot) {
      Object.defineProperty(slottedInput, "assignedSlot", {
        configurable: true,
        get: () => slotSr.querySelector("slot"),
      });
    }
    const origQuerySelector = slotSr.querySelector.bind(slotSr);
    const slotQuerySpy = vi.spyOn(slotSr, "querySelector").mockImplementation((sel: string) => {
      if (sel === ".wrap:focus-within .menu" && document.activeElement === slottedInput) {
        return origQuerySelector(".menu");
      }
      return origQuerySelector(sel);
    });
    slottedInput.focus();
    const focused = read()!;
    expect(slotQuerySpy).toHaveBeenCalledWith(".wrap:focus-within .menu");
    expect(focused.focusNeutral).toBe(false);
  } finally {
    if (origStyleSheets) Object.defineProperty(document, "styleSheets", origStyleSheets);
  }
});

it("attributes trusted side effects of Firefox synthetic agent input without masking real human input", async () => {
  document.body.innerHTML = `
    <label for="confirm">Confirm</label>
    <input id="confirm" type="checkbox" name="confirm" />
    <div id="editor" contenteditable="true" aria-label="Editor"></div>
  `;
  const read = collector();
  read();
  const checkbox = document.querySelector<HTMLInputElement>("#confirm")!;
  const editor = document.querySelector<HTMLElement>("#editor")!;

  // 1. Synthetic click on checkbox causes browser-native trusted input/change.
  withSyntheticAgentInput(() => {
    checkbox.checked = true;
    const inputEvt = new Event("input", { bubbles: true, composed: true });
    Object.defineProperty(inputEvt, "isTrusted", { value: true });
    checkbox.dispatchEvent(inputEvt);
    const changeEvt = new Event("change", { bubbles: true });
    Object.defineProperty(changeEvt, "isTrusted", { value: true });
    checkbox.dispatchEvent(changeEvt);
  });
  expect(read()).toMatchObject({ human: 0, editing: false });

  // 2. Synthetic execCommand("insertText") on contenteditable emits trusted input without matching beforeinput.
  Object.defineProperty(editor, "isContentEditable", { configurable: true, get: () => true });
  editor.focus();
  withSyntheticAgentInput(() => {
    editor.textContent = "第一段";
    const inputEvt = new Event("input", { bubbles: true, composed: true });
    Object.defineProperty(inputEvt, "isTrusted", { value: true });
    editor.dispatchEvent(inputEvt);
  });
  expect(read()).toMatchObject({ human: 0, editing: false });

  // 3. After synthetic task ends, real human trusted input still revokes authority immediately.
  await new Promise((resolve) => setTimeout(resolve, 0));
  editor.textContent = "真人修改";
  const humanEvt = new Event("input", { bubbles: true, composed: true });
  Object.defineProperty(humanEvt, "isTrusted", { value: true });
  editor.dispatchEvent(humanEvt);
  expect(read()).toMatchObject({ human: 1, editing: true });
});

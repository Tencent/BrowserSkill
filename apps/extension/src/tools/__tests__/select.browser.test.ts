// @vitest-environment node
// Opt in with BSK_TEST_CHROME; the fixture owns a headless browser and profile.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import { handleSelect } from "../interaction";
import { type CdpRunner, createStubCdpRunner } from "../shared";

type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;

let send: Send;
let close: (() => void) | undefined;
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
    close = () => closed.resolve();
    browserRun = withChrome(
      { executable: process.env.BSK_TEST_CHROME, deviceScale: 1, zoom: 1 },
      async (command: Send) => {
        ready.resolve(command);
        await closed.promise;
      },
    );
    browserRun!.catch(ready.reject);
    send = await ready.promise;
  }, 30_000);
  afterAll(async () => {
    close?.();
    await browserRun;
  }, 30_000);
}

describe.skipIf(!process.env.BSK_TEST_CHROME)("select disabled state in Chrome", () => {
  it.each([
    { name: "directly disabled", markup: "<select disabled></select>", disabled: true },
    {
      name: "disabled fieldset",
      markup: "<fieldset disabled><select></select></fieldset>",
      disabled: true,
    },
    {
      name: "first legend exception",
      markup: "<fieldset disabled><legend><select></select></legend></fieldset>",
      disabled: false,
    },
    {
      name: "second legend",
      markup:
        "<fieldset disabled><legend>First</legend><legend><select></select></legend></fieldset>",
      disabled: true,
    },
    {
      name: "disabled by focus handler",
      markup: '<select onfocus="this.disabled=true"></select>',
      disabled: true,
      focusDisables: true,
    },
    {
      name: "fieldset disabled by focus handler",
      markup: '<fieldset><select onfocus="this.parentElement.disabled=true"></select></fieldset>',
      disabled: true,
      focusDisables: true,
    },
    { name: "enabled", markup: "<select></select>", disabled: false },
  ])("respects $name", async ({ markup, disabled, focusDisables }) => {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    try {
      const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const evaluate = async (expression: string) => {
        const reply = await send<{ result: { value: unknown }; exceptionDetails?: unknown }>(
          "Runtime.evaluate",
          { expression, returnByValue: true },
          sessionId,
        );
        expect(reply.exceptionDetails).toBeUndefined();
        return reply.result.value;
      };
      await evaluate(`document.body.innerHTML = ${JSON.stringify(markup)};
        const select = document.querySelector('select');
        select.innerHTML = '<option value="us">United States</option><option value="ca">Canada</option>';
        window.events = [];
        for (const type of ['input', 'change']) select.addEventListener(type, () => window.events.push(type));`);
      const manager = new SessionManager({
        agentWindow: {
          create: async () => ({ windowId: 100, initialTabIds: [] }),
          remove: async () => {},
          ensureActiveTab: async () => 4,
        },
      });
      await manager.start("aa11");
      const cdp: CdpRunner = createStubCdpRunner({
        send: async (_tabId, method, params) => send(method, params, sessionId) as never,
      });
      const result = await handleSelect(
        manager,
        {
          session_id: "aa11",
          selector: "select",
          values: ["ca"],
        },
        {
          cdp,
          tabsApi: {
            get: async (id) => ({ id, windowId: 100, active: true }) as chrome.tabs.Tab,
            query: async () => [{ id: 4, windowId: 100, active: true } as chrome.tabs.Tab],
          },
        },
      );
      expect(result).toMatchObject(
        disabled
          ? { code: "invalid_params", message: "select requires an enabled <select>" }
          : { selected_values: ["ca"] },
      );
      if (disabled) {
        // Only a select rejected before scrolling or focusing is free of page
        // effects; one disabled by its own focus handler keeps an unknown effect.
        expect((result as { data?: { effect_state?: string } }).data?.effect_state).toBe(
          focusDisables ? undefined : "none",
        );
      }
      expect(
        await evaluate(
          "({ value: document.querySelector('select').value, events: window.events })",
        ),
      ).toEqual({ value: disabled ? "us" : "ca", events: disabled ? [] : ["input", "change"] });
    } finally {
      await send("Target.closeTarget", { targetId });
    }
  });

  it.each([
    {
      name: "disabled option",
      options:
        '<option value="us">United States</option><option value="ca" disabled>Canada</option>',
    },
    {
      name: "option inside disabled optgroup",
      options:
        '<option value="us">United States</option><optgroup label="North" disabled><option value="ca">Canada</option></optgroup>',
    },
  ])("refuses $name without mutating selection", async ({ options }) => {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    try {
      const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const evaluate = async (expression: string) => {
        const reply = await send<{ result: { value: unknown }; exceptionDetails?: unknown }>(
          "Runtime.evaluate",
          { expression, returnByValue: true },
          sessionId,
        );
        expect(reply.exceptionDetails).toBeUndefined();
        return reply.result.value;
      };
      await evaluate(`document.body.innerHTML = '<select>${options}</select>';
        const select = document.querySelector('select');
        window.events = [];
        for (const type of ['input', 'change']) select.addEventListener(type, () => window.events.push(type));`);
      const manager = new SessionManager({
        agentWindow: {
          create: async () => ({ windowId: 100, initialTabIds: [] }),
          remove: async () => {},
          ensureActiveTab: async () => 4,
        },
      });
      await manager.start("aa11");
      const cdp: CdpRunner = createStubCdpRunner({
        send: async (_tabId, method, params) => send(method, params, sessionId) as never,
      });
      const result = await handleSelect(
        manager,
        { session_id: "aa11", selector: "select", values: ["ca"] },
        {
          cdp,
          tabsApi: {
            get: async (id) => ({ id, windowId: 100, active: true }) as chrome.tabs.Tab,
            query: async () => [{ id: 4, windowId: 100, active: true } as chrome.tabs.Tab],
          },
        },
      );
      expect(result).toMatchObject({
        code: "invalid_params",
        data: { reason: "target_disabled", effect_state: "none", disabled: "ca" },
      });
      expect(
        await evaluate(
          "({ value: document.querySelector('select').value, events: window.events })",
        ),
      ).toEqual({ value: "us", events: [] });
    } finally {
      await send("Target.closeTarget", { targetId });
    }
  });

  it("lists the closest options first when a long list has no match", async () => {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    try {
      const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      await send(
        "Runtime.evaluate",
        {
          expression: `document.body.innerHTML = '<select>' +
            Array.from({ length: 40 }, (_, i) => '<option value="c' + i + '">Country ' + i + '</option>').join('') +
            '<option value="KR">Korea, Republic of</option>' +
            '<option value="us-east-1">N. Virginia</option>' +
            '<option value="dup1">Other</option>' +
            '<option value="dup2">Other</option></select>'`,
        },
        sessionId,
      );
      const manager = new SessionManager({
        agentWindow: {
          create: async () => ({ windowId: 100, initialTabIds: [] }),
          remove: async () => {},
          ensureActiveTab: async () => 4,
        },
      });
      await manager.start("aa11");
      const cdp: CdpRunner = createStubCdpRunner({
        send: async (_tabId, method, params) => send(method, params, sessionId) as never,
      });
      const select = (value: string) =>
        handleSelect(
          manager,
          { session_id: "aa11", selector: "select", values: [value] },
          {
            cdp,
            tabsApi: {
              get: async (id) => ({ id, windowId: 100, active: true }) as chrome.tabs.Tab,
              query: async () => [{ id: 4, windowId: 100, active: true } as chrome.tabs.Tab],
            },
          },
        );
      const similar = await select("korea");
      expect(similar).toMatchObject({ data: { reason: "option_not_found", effect_state: "none" } });
      const { message, data } = similar as unknown as {
        message: string;
        data: { available: string[] };
      };
      expect(data.available).toHaveLength(12);
      expect(data.available[0]).toBe('KR="Korea, Republic of"');
      expect(message).toContain('(available: KR="Korea, Republic of" | c0="Country 0" | ');
      expect(message).toContain(" | +32 more)");
      // Matching by option value prefix also surfaces options past the first 12.
      const byValue = await select("us-east");
      expect(byValue).toMatchObject({
        data: { reason: "option_not_found", effect_state: "none" },
      });
      expect((byValue as unknown as { data: { available: string[] } }).data.available[0]).toBe(
        'us-east-1="N. Virginia"',
      );
      // Ambiguous labels past the first 12 list the conflicting options first with explicit values.
      for (const query of ["Other", "other"]) {
        const ambiguous = await select(query);
        expect(ambiguous).toMatchObject({
          data: { reason: "option_ambiguous", effect_state: "none", count: 2 },
        });
        const amb = ambiguous as unknown as { message: string; data: { available: string[] } };
        expect(amb.data.available.slice(0, 2)).toEqual(['dup1="Other"', 'dup2="Other"']);
        expect(amb.message).toContain('(available: dup1="Other" | dup2="Other" | ');
        expect(amb.message).toContain(" | +32 more)");
      }
      // Without a similar option the list keeps the page's own order.
      expect(await select("Atlantis")).toMatchObject({
        data: { available: expect.arrayContaining(['c0="Country 0"', 'c11="Country 11"']) },
      });
      expect(await select("KR")).toMatchObject({ selected_values: ["KR"] });
      expect(await select("dup2")).toMatchObject({ selected_values: ["dup2"] });
    } finally {
      await send("Target.closeTarget", { targetId });
    }
  });
});

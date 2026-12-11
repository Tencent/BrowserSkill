// V12: every WebExtension API and BiDi command the 0.5 design depends on, on the Firefox under test.
// Run it against ESR 153 (`--firefox <path to ESR>`) to validate the strict_min_version decision.

import { BidiError } from "../lib/bidi.mjs";
import { result } from "../lib/harness.mjs";
import { waitTabsComplete } from "./util.mjs";

export const REQUIRED_APIS = [
  "tabs.query",
  "tabs.captureTab",
  "tabs.group",
  "tabs.ungroup",
  "tabs.goBack",
  "tabs.goForward",
  "tabs.move",
  "tabGroups.query",
  "tabGroups.update",
  "windows.create",
  "windows.update",
  "sessions.setTabValue",
  "sessions.getTabValue",
  "sessions.setWindowValue",
  "sessions.getWindowValue",
  "scripting.executeScript",
  "scripting.registerContentScripts",
  "webNavigation.getAllFrames",
  "webNavigation.onCommitted.addListener",
  "webRequest.onBeforeRequest.addListener",
  "webRequest.filterResponseData",
  "downloads.download",
  "downloads.removeFile",
  "downloads.onCreated.addListener",
  "alarms.create",
  "storage.session.get",
  "permissions.request",
  "permissions.contains",
  "runtime.getFrameId",
  "runtime.getBrowserInfo",
];

// Commands are sent with empty params: "unknown command" means missing, anything else means present.
export const REQUIRED_BIDI_COMMANDS = [
  "browser.getClientWindows",
  "browser.close",
  "browsingContext.activate",
  "browsingContext.captureScreenshot",
  "browsingContext.create",
  "browsingContext.getTree",
  "browsingContext.handleUserPrompt",
  "browsingContext.navigate",
  "browsingContext.setViewport",
  "browsingContext.startScreencast",
  "browsingContext.stopScreencast",
  "emulation.setUserAgentOverride",
  "emulation.setLocaleOverride",
  "input.performActions",
  "input.setFiles",
  "script.evaluate",
  "script.callFunction",
  "webExtension.install",
];

export const BIDI_EVENTS = [
  "browsingContext.userPromptOpened",
  "browsingContext.userPromptClosed",
  "log.entryAdded",
  "input.fileDialogOpened",
];

export default {
  id: "api-surface",
  title: "API availability for the minimum supported Firefox",
  covers: ["V12"],
  async run(ctx) {
    const browser = await ctx.launch({ profile: ctx.profile("api"), enhanced: true });
    const probe = ctx.newProbe();
    const { hello, hostPermission } = await browser.installProbe(probe);
    const { hub } = probe;

    const types = await hub.request("has", { paths: REQUIRED_APIS });
    const missingApis = REQUIRED_APIS.filter((p) => types[p] !== "function");
    const tab = (await hub.call("tabs.create", { url: ctx.server.url("/page/api") })).id;
    await waitTabsComplete(hub, [tab]);
    const content = await hub.request("contentProbe", { tabId: tab });
    const injectImmediately = await hub.request("testInjectImmediately", { tabId: tab });
    const dataCollection = Array.isArray(hello.permissions?.data_collection);

    const bidi = await browser.openBidi();
    const commands = {};
    for (const method of REQUIRED_BIDI_COMMANDS) {
      if (method === "browser.close") {
        commands[method] = "not-probed";
        continue;
      }
      try {
        await bidi.send(method, {}, { timeoutMs: 10000 });
        commands[method] = "ok";
      } catch (e) {
        commands[method] = e instanceof BidiError ? e.error : `error: ${e.message}`;
      }
    }
    const missingCommands = Object.entries(commands)
      .filter(([, v]) => v === "unknown command")
      .map(([k]) => k);
    const events = {};
    for (const event of BIDI_EVENTS) {
      try {
        await bidi.send("session.subscribe", { events: [event] });
        events[event] = "ok";
      } catch (e) {
        events[event] = e instanceof BidiError ? e.error : e.message;
      }
    }
    await browser.kill();

    const contentOk = content.openOrClosedShadowRoot && content.exportFunction === "function";
    const ok =
      missingApis.length === 0 &&
      missingCommands.length === 0 &&
      injectImmediately.ok &&
      contentOk &&
      dataCollection;
    return [
      result(
        "V12",
        ok ? "pass" : "fail",
        ok
          ? `all ${REQUIRED_APIS.length} APIs and ${REQUIRED_BIDI_COMMANDS.length} BiDi commands present on ${hello.browserInfo?.version}`
          : `missing on ${hello.browserInfo?.version}: ${[...missingApis, ...missingCommands].join(", ") || "see details"}`,
        {
          browserInfo: hello.browserInfo,
          missingApis,
          missingCommands,
          commands,
          events,
          content,
          injectImmediately,
          dataCollectionPermissions: dataCollection,
          hostPermissionAtInstall: hostPermission,
        },
      ),
    ];
  },
};

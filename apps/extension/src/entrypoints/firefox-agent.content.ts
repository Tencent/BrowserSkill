import { startContentScript } from "@/browser-driver/firefox-cdp-shim/content-script";
import {
  createProductionPageCodeRegistry,
  matchParameterizedPageCode,
} from "@/browser-driver/firefox-cdp-shim/function-registry";

// D10 (Plan B): Never statically matched on user tabs; injected on demand via
// `chrome.scripting.executeScript` into BrowserSkill-controlled tabs only.
export default defineContentScript({
  include: ["firefox"],
  matches: [],
  registration: "runtime",
  main() {
    startContentScript(createProductionPageCodeRegistry(), matchParameterizedPageCode);
  },
});

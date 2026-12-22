import { isFirefoxRuntime } from "./browser-runtime";

const ONBOARDING_PROMPTED_KEY = "bsk_firefox_onboarding_prompted";

/**
 * On Firefox MV3, `<all_urls>` host permissions may not be granted automatically
 * at install time. Check once per browser session and open the onboarding page
 * where the user can click to trigger `permissions.request` with a user gesture.
 */
export async function ensureFirefoxSitePermissionsPrompt(): Promise<boolean> {
  if (!isFirefoxRuntime()) return true;
  if (typeof chrome === "undefined" || typeof chrome.permissions?.contains !== "function") {
    return true;
  }
  try {
    const granted = await chrome.permissions.contains({ origins: ["<all_urls>"] });
    if (granted) return true;
    const saved = await chrome.storage.session?.get?.(ONBOARDING_PROMPTED_KEY).catch(() => ({}));
    if ((saved as Record<string, unknown>)?.[ONBOARDING_PROMPTED_KEY]) return false;
    await chrome.storage.session?.set?.({ [ONBOARDING_PROMPTED_KEY]: true }).catch(() => {});
    await chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
    return false;
  } catch {
    return false;
  }
}

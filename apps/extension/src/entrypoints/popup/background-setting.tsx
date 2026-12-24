import { useTranslation } from "@browser-skill/i18n/react";
import { useEffect, useState } from "react";
import { isFirefoxRuntime } from "@/lib/browser-runtime";
import { SettingInfo } from "./setting-info";
import { Switch } from "./switch";

const BACKGROUND: chrome.permissions.Permissions = { permissions: ["background"] };

/** macOS browsers already outlive their last window; Firefox lacks the permission. */
function isSupported() {
  return (
    !isFirefoxRuntime() &&
    typeof chrome !== "undefined" &&
    Boolean(chrome.permissions) &&
    !navigator.userAgent.includes("Macintosh")
  );
}

/** Opt-in to the `background` permission, which lets Chromium outlive its last window. */
export function BackgroundSetting() {
  const { t } = useTranslation("extension");
  const [supported] = useState(isSupported);
  const [granted, setGranted] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!supported) return undefined;
    let active = true;
    chrome.permissions
      .contains(BACKGROUND)
      .then(
        (value) => active && setGranted(value),
        (err) => console.debug("[browser-skill] background permission read failed", err),
      )
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [supported]);

  if (!supported) return null;

  async function update(enabled: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      // `request` must stay the first await: it requires the click's user gesture.
      const changed = enabled
        ? await chrome.permissions.request(BACKGROUND)
        : await chrome.permissions.remove(BACKGROUND);
      if (changed) setGranted(enabled);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="space-y-2 rounded-xl border border-border/80 bg-card/60 px-3 py-2.5"
      data-slot="popup-background-card"
    >
      <div className="relative flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1">
          <span className="text-sm font-medium">{t("popup.background.title")}</span>
          <SettingInfo label={t("popup.background.infoLabel")}>
            {t("popup.background.hint")}
          </SettingInfo>
        </span>
        <Switch
          checked={granted}
          disabled={busy}
          onCheckedChange={(enabled) => void update(enabled)}
          aria-label={t("popup.background.title")}
          data-slot="popup-background-toggle"
        />
      </div>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t("popup.background.failed")}
        </p>
      )}
    </section>
  );
}

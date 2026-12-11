import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type StorageItems = Record<string, unknown>;
type StorageChanges = Record<string, { newValue?: unknown }>;

async function loadI18n(browserLanguage: string | null = "ko", navigatorLanguage = "en-US") {
  const get = vi.fn<(key: string, callback: (items: StorageItems) => void) => void>();
  const set = vi.fn();
  const addListener = vi.fn<(callback: (changes: StorageChanges, area: string) => void) => void>();
  vi.stubGlobal("navigator", { language: navigatorLanguage, languages: [navigatorLanguage] });
  vi.stubGlobal("chrome", {
    i18n: browserLanguage === null ? undefined : { getUILanguage: () => browserLanguage },
    storage: { local: { get, set }, onChanged: { addListener } },
  });
  const { default: i18n } = await import("../src/i18n");
  return { i18n, set, restore: get.mock.calls[0][1], change: addListener.mock.calls[0][0] };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("shipped language detection", () => {
  it.each([
    "ko",
    "ko-KR",
    "KO-kr",
    "ko_KR",
  ])("loads both Korean namespaces for Chrome UI language %s", async (language) => {
    const { i18n } = await loadI18n(language);
    expect(i18n.resolvedLanguage).toBe("ko-KR");
    expect(i18n.t("app.description")).toContain("AI 에이전트");
    expect(i18n.t("popup.stateLabel.connected", { ns: "extension" })).toBe("연결됨");
  });

  it("uses navigator when Chrome UI language is unavailable", async () => {
    const { i18n } = await loadI18n(null, "ko");
    expect(i18n.resolvedLanguage).toBe("ko-KR");
  });

  it.each([
    ["en-GB", "en-US", "Connected"],
    ["zh-Hant", "zh-TW", "已連線"],
    ["fr-FR", "fr-FR", "Connecté"],
    ["ru-RU", "en-US", "Connected"],
  ])("resolves %s to the %s resource", async (language, resolved, label) => {
    const { i18n } = await loadI18n(language);
    expect(i18n.resolvedLanguage).toBe(resolved);
    expect(i18n.t("popup.stateLabel.connected", { ns: "extension" })).toBe(label);
  });
});

describe("stored language synchronization", () => {
  it.each(["ko", "KO-kr", "ko_KR"])("restores %s as Korean", async (language) => {
    const { i18n, restore } = await loadI18n("en-US");
    restore({ i18nextLng: language });
    expect(i18n.language).toBe("ko-KR");
    expect(i18n.resolvedLanguage).toBe("ko-KR");
  });

  it("normalizes cross-context changes and avoids echo writes", async () => {
    const { i18n, change, set } = await loadI18n("en-US");
    change({ i18nextLng: { newValue: "ko" } }, "local");
    expect(i18n.resolvedLanguage).toBe("ko-KR");
    expect(set).toHaveBeenCalledExactlyOnceWith({ i18nextLng: "ko-KR" });

    change({ i18nextLng: { newValue: "ko-KR" } }, "local");
    change({ i18nextLng: { newValue: "ko" } }, "local");
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("keeps Korean when a saved alias matches the detected language", async () => {
    const { i18n, restore, set } = await loadI18n("ko-KR");
    restore({ i18nextLng: "ko" });
    expect(i18n.resolvedLanguage).toBe("ko-KR");
    expect(set).not.toHaveBeenCalled();
  });

  it("preserves a stored preference over the browser language", async () => {
    const { i18n, restore } = await loadI18n();
    restore({ i18nextLng: "en-GB" });
    expect(i18n.resolvedLanguage).toBe("en-US");
  });

  it("ignores missing or invalid values and unrelated storage changes", async () => {
    const { i18n, restore, change, set } = await loadI18n();
    restore({});
    restore({ i18nextLng: 42 });
    change({ i18nextLng: {} }, "local");
    change({ i18nextLng: { newValue: null } }, "local");
    change({ other: { newValue: "en-US" } }, "local");
    change({ i18nextLng: { newValue: "en-US" } }, "sync");
    expect(i18n.resolvedLanguage).toBe("ko-KR");
    expect(set).not.toHaveBeenCalled();
  });
});

function flattenMessages(resource: Record<string, unknown>, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    Object.entries(resource).flatMap(([key, value]) =>
      typeof value === "string"
        ? [[prefix + key, value]]
        : Object.entries(flattenMessages(value as Record<string, unknown>, `${prefix}${key}.`)),
    ),
  );
}

function interpolationVariables(message: string): string[] {
  return [...message.matchAll(/{{\s*([^{}]+?)\s*}}/g)].map((match) => match[1]).sort();
}

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

/** Base key of an i18next plural form whose group exists in English, if any. */
function pluralBase(key: string, english: Record<string, string>): string | undefined {
  const match = PLURAL_SUFFIX.exec(key);
  if (!match) return undefined;
  const base = key.slice(0, match.index);
  return `${base}_other` in english ? base : undefined;
}

describe("shipped translations", () => {
  it.each([
    "common",
    "extension",
  ])("keeps %s keys and interpolation variables aligned", async (ns) => {
    const { i18n } = await loadI18n();
    const english = flattenMessages(i18n.getResourceBundle("en-US", ns));
    const singularKeys = (keys: string[]) =>
      keys.filter((key) => pluralBase(key, english) === undefined).sort();
    for (const language of Object.keys(i18n.options.resources ?? {})) {
      const translated = flattenMessages(i18n.getResourceBundle(language, ns));
      expect(singularKeys(Object.keys(translated)), `${language}/${ns}`).toEqual(
        singularKeys(Object.keys(english)),
      );
      // Plural groups may carry the extra CLDR forms their language needs
      // (Arabic uses all six), but only forms that language actually has.
      const categories = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
      for (const key of Object.keys(translated)) {
        const base = pluralBase(key, english);
        if (base === undefined || key in english) continue;
        const category = key.slice(base.length + 1) as Intl.LDMLPluralRule;
        expect(categories, `${language}/${ns}/${key}`).toContain(category);
      }
      for (const [key, message] of Object.entries(english)) {
        const base = pluralBase(key, english);
        if (base !== undefined) continue;
        expect(translated[key].trim(), `${language}/${ns}/${key}`).not.toBe("");
        expect(interpolationVariables(translated[key]), `${language}/${ns}/${key}`).toEqual(
          interpolationVariables(message),
        );
      }
      for (const [key, message] of Object.entries(translated)) {
        const base = pluralBase(key, english);
        if (base === undefined) continue;
        expect(message.trim(), `${language}/${ns}/${key}`).not.toBe("");
        // Forms such as Arabic "one" and "two" spell the number out, so only
        // `count` may be left out.
        const expected = interpolationVariables(english[`${base}_other`]);
        const actual = interpolationVariables(message);
        expect(
          actual.filter((variable) => variable !== "count"),
          `${language}/${ns}/${key}`,
        ).toEqual(expected.filter((variable) => variable !== "count"));
      }
      // Every plural form English ships must exist in each translation.
      for (const key of Object.keys(english)) {
        if (pluralBase(key, english) !== undefined) {
          expect(translated[key], `${language}/${ns}/${key}`).toBeDefined();
        }
      }
    }
  });

  it("uses every Arabic plural form for counts", async () => {
    const { i18n } = await loadI18n("ar");
    expect(i18n.resolvedLanguage).toBe("ar-EG");
    const requests = (count: number) => i18n.t("debug.requestCount", { ns: "extension", count });
    expect(requests(0)).toBe("لا توجد طلبات");
    expect(requests(1)).toBe("طلب واحد");
    expect(requests(2)).toBe("طلبان");
    expect(requests(3)).toBe("3 طلبات");
    expect(requests(11)).toBe("11 طلبًا");
    expect(requests(100)).toBe("100 طلب");
  });
});

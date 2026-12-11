import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chromeUiLanguageDetector,
  createLanguageNormalizer,
  getLanguageDetectionOptions,
} from "../src/chrome-storage-sync";
import i18n from "../src/i18n";

const SHIPPED_RESOURCE_KEYS = Object.keys(i18n.options.resources ?? {});

afterEach(() => vi.unstubAllGlobals());

/**
 * Locks the locale-resolution table from issue #168: the UI must follow the
 * browser language instead of falling through to Chinese for every locale
 * other than `en-US`.
 */
describe("createLanguageNormalizer", () => {
  const normalize = createLanguageNormalizer(SHIPPED_RESOURCE_KEYS);

  const cases: Array<[detected: string, resource: string]> = [
    // English — every variant maps to the single en-US resource.
    ["en", "en-US"],
    ["en-US", "en-US"],
    ["en-GB", "en-US"],
    ["en-CN", "en-US"],
    ["en-AU", "en-US"],

    ["ko", "ko-KR"],
    ["ko-KR", "ko-KR"],
    ["KO-kr", "ko-KR"],
    ["ko_KR", "ko-KR"],

    // Chinese — Simplified and Traditional both ship, disambiguated by
    // script/region; every other Chinese variant defaults to Simplified.
    ["zh", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh-SG", "zh-CN"],
    ["zh-Hans", "zh-CN"],
    ["zh-Hans-CN", "zh-CN"],
    ["zh-Hans-SG", "zh-CN"],
    ["zh-TW", "zh-TW"],
    ["zh-HK", "zh-TW"],
    ["zh-MO", "zh-TW"],
    ["zh-Hant", "zh-TW"],
    ["zh-Hant-TW", "zh-TW"],
    ["zh-Hant-HK", "zh-TW"],

    // Other shipped languages — a bare primary subtag resolves to the single
    // registered resource; exact tags stay unchanged.
    ["ja", "ja-JP"],
    ["ja-JP", "ja-JP"],
    ["fr", "fr-FR"],
    ["fr-FR", "fr-FR"],
    ["de", "de-DE"],
    ["de-DE", "de-DE"],
    ["it", "it-IT"],
    ["it-IT", "it-IT"],
    ["es", "es-ES"],
    ["es-ES", "es-ES"],
    ["pt", "pt-BR"],
    ["pt-BR", "pt-BR"],
    ["ar", "ar-EG"],
    ["ar-EG", "ar-EG"],
    ["ar-SA", "ar-EG"],
    ["AR-ae", "ar-EG"],

    // No translation shipped — returned unchanged so i18next applies the
    // `default` fallback (en-US) rather than Chinese.
    ["ru", "ru"],
    ["ru-RU", "ru-RU"],
    ["nl-NL", "nl-NL"],
  ];

  it.each(cases)("maps %s to %s", (detected, resource) => {
    expect(normalize(detected)).toBe(resource);
  });

  it("is case-insensitive", () => {
    expect(normalize("EN-us")).toBe("en-US");
    expect(normalize("zh-hant-tw")).toBe("zh-TW");
  });
});

/**
 * The point of the factory: supporting a new language means registering its
 * bundle in `resources` — never touching the normalizer.
 */
describe("createLanguageNormalizer extensibility", () => {
  it("auto-resolves a newly registered language", () => {
    const normalize = createLanguageNormalizer([...SHIPPED_RESOURCE_KEYS, "nl-NL"]);
    expect(normalize("nl")).toBe("nl-NL");
    expect(normalize("nl-NL")).toBe("nl-NL");
  });

  it("disambiguates zh once a Traditional bundle ships", () => {
    const normalize = createLanguageNormalizer(["en-US", "zh-CN", "zh-TW"]);
    expect(normalize("zh-Hant")).toBe("zh-TW");
    expect(normalize("zh-Hant-TW")).toBe("zh-TW");
    expect(normalize("zh-TW")).toBe("zh-TW");
    expect(normalize("zh-HK")).toBe("zh-TW");
    expect(normalize("zh-MO")).toBe("zh-TW");
    expect(normalize("zh-Hans")).toBe("zh-CN");
    expect(normalize("zh-CN")).toBe("zh-CN");
    expect(normalize("zh")).toBe("zh-CN");
  });

  it("leaves unregistered languages to fallbackLng", () => {
    const normalize = createLanguageNormalizer(["en-US", "zh-CN"]);
    expect(normalize("pt-BR")).toBe("pt-BR");
    expect(normalize("ru")).toBe("ru");
  });
});

describe("chromeUiLanguageDetector", () => {
  it("prefers chrome.i18n.getUILanguage() when available", () => {
    vi.stubGlobal("chrome", { i18n: { getUILanguage: () => "en-GB" } });
    expect(chromeUiLanguageDetector.lookup()).toBe("en-GB");
  });

  it("returns undefined outside a Chrome extension context", () => {
    vi.stubGlobal("chrome", undefined);
    expect(chromeUiLanguageDetector.lookup()).toBeUndefined();
  });

  it("returns undefined when the i18n API is unavailable", () => {
    vi.stubGlobal("chrome", {});
    expect(chromeUiLanguageDetector.lookup()).toBeUndefined();
  });
});

describe("getLanguageDetectionOptions", () => {
  it("orders the Chrome UI language ahead of navigator", () => {
    expect(getLanguageDetectionOptions(SHIPPED_RESOURCE_KEYS).order).toEqual([
      "chromeUILanguage",
      "navigator",
    ]);
  });

  it("normalises whatever the detectors report", () => {
    const { convertDetectedLanguage } = getLanguageDetectionOptions(SHIPPED_RESOURCE_KEYS);
    expect(convertDetectedLanguage("en-GB")).toBe("en-US");
    expect(convertDetectedLanguage("zh-TW")).toBe("zh-TW");
    expect(convertDetectedLanguage("ja-JP")).toBe("ja-JP");
  });

  it("does not write to page-origin storage", () => {
    expect(getLanguageDetectionOptions(SHIPPED_RESOURCE_KEYS).caches).toEqual([]);
  });
});

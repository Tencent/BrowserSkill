import { i18n } from "@browser-skill/i18n";
import { afterEach, describe, expect, it } from "vitest";
import { bindDocumentLanguage } from "../document-language";

describe("bindDocumentLanguage", () => {
  const original = i18n.language;

  afterEach(async () => {
    await i18n.changeLanguage(original);
  });

  it("sets rtl for Arabic and follows language changes", async () => {
    const htmlDir = document.documentElement.dir;
    const htmlLang = document.documentElement.lang;
    const element = document.createElement("div");
    const unbind = bindDocumentLanguage(element);

    await i18n.changeLanguage("ar-EG");
    expect(element.lang).toBe("ar-EG");
    expect(element.dir).toBe("rtl");
    // Only the bound element changes; the page's own <html> stays untouched.
    expect(document.documentElement.dir).toBe(htmlDir);
    expect(document.documentElement.lang).toBe(htmlLang);

    await i18n.changeLanguage("en-US");
    expect(element.lang).toBe("en-US");
    expect(element.dir).toBe("ltr");

    unbind();
    await i18n.changeLanguage("ar-EG");
    expect(element.dir).toBe("ltr");
  });
});

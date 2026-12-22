import { i18n } from "@browser-skill/i18n";

/**
 * Keeps `lang` and `dir` on an extension element in step with the active
 * i18n language, so right-to-left locales (Arabic) lay out correctly.
 *
 * Call it from extension pages with their own `<html>` element, or with the
 * overlay root inside the shadow DOM. It is deliberately not done inside the
 * shared i18n module, because content scripts load that module inside the
 * user's web pages, whose `<html>` element must stay untouched.
 */
export function bindDocumentLanguage(element: HTMLElement = document.documentElement): () => void {
  const apply = () => {
    const language = i18n.resolvedLanguage ?? i18n.language;
    if (!language) return;
    element.lang = language;
    element.dir = i18n.dir(language);
  };
  apply();
  i18n.on("languageChanged", apply);
  i18n.on("initialized", apply);
  return () => {
    i18n.off("languageChanged", apply);
    i18n.off("initialized", apply);
  };
}

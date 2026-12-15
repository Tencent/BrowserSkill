const SECRET_FIELDS = new Set(["current-password", "new-password", "one-time-code"]);

/** Marks an input whose type was switched away from "password" during recording. */
export const RECORD_PASSWORD_ATTRIBUTE = "data-bsk-record-password";

/** True when an autocomplete attribute names a credential, code or card field.
 * The attribute is an ASCII-whitespace token list, e.g. "section-login current-password"
 * or "billing cc-number", so match each token rather than the whole value. */
export function sensitiveAutocomplete(value: string | null | undefined): boolean {
  return (value ?? "")
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .some((token) => token.startsWith("cc-") || SECRET_FIELDS.has(token));
}

const PASSWORD_LIKE_TOKENS = ["password", "passwd", "passcode", "pwd"];

/** True for a text input named or id'd like a password: a "show password" toggle
 * switches `type="password"` to `type="text"`, so the type alone stops hiding it.
 * Fill withholds the same fields; only text inputs count, so an email or search
 * field that mentions a password keeps its value. */
export function revealedPasswordInput(
  tag: string,
  attrs: Readonly<Record<string, string | undefined>>,
): boolean {
  if (tag.toLowerCase() !== "input") return false;
  const type = (attrs.type ?? "").trim().toLowerCase();
  if (type !== "" && type !== "text") return false;
  const naming = `${attrs.name ?? ""} ${attrs.id ?? ""}`.toLowerCase();
  return PASSWORD_LIKE_TOKENS.some((token) => naming.includes(token));
}

/** The same match as CSS, for probes that run in the page and cannot import this module.
 * Built from `map` and `join` only: the Firefox page-code registry generator evaluates
 * this at build time and does not understand `flatMap`. */
export const REVEALED_PASSWORD_SELECTOR = [
  "input:not([type])",
  'input[type=""]',
  'input[type="text" i]',
]
  .map((input) =>
    PASSWORD_LIKE_TOKENS.map(
      (token) => `${input}[name*="${token}" i],${input}[id*="${token}" i]`,
    ).join(","),
  )
  .join(",");

/** The same match as CSS, for probes that run in the page and cannot import this module. */
export const SENSITIVE_AUTOCOMPLETE_SELECTOR = [
  ...[...SECRET_FIELDS].map((token) => `[autocomplete~="${token}" i]`),
  '[autocomplete^="cc-" i]',
  '[autocomplete*=" cc-" i]',
].join(",");

import { expect, it } from "vitest";
import { validateToolInput, validToolInput } from "../webmcp-input";

const schema = JSON.stringify({
  type: "object",
  properties: {
    currency: { enum: ["USD", "EUR"] },
    amount: { type: "integer", exclusiveMinimum: 0, maximum: 100 },
    tags: { type: "array", maxItems: 2, items: { type: "string", minLength: 1, maxLength: 1 } },
  },
  required: ["amount"],
  additionalProperties: false,
});

it("checks the data shape before giving untrusted arguments to the browser", () => {
  expect(validToolInput(JSON.stringify({ amount: 2, currency: "EUR", tags: ["🍎"] }), schema)).toBe(
    true,
  );
  for (const bad of [
    [],
    {},
    { amount: 0 },
    { amount: 101 },
    { amount: 1.5 },
    { amount: "3" },
    { amount: 1, currency: "BAD" },
    { amount: 1, tags: ["ab"] },
    { amount: 1, tags: [0] },
    { amount: 1, extra: true },
  ]) {
    expect(validateToolInput(JSON.stringify(bad), schema)).toMatchObject({
      ok: false,
      kind: "invalid_args",
    });
  }
});

it("ignores non-constraining schema annotation keywords", () => {
  const annotated = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://example.com/search.json",
    $comment: "generated",
    type: "object",
    properties: {
      q: {
        type: "string",
        format: "email",
        readOnly: false,
        writeOnly: false,
        deprecated: true,
      },
    },
  });
  expect(validateToolInput(JSON.stringify({ q: "x" }), annotated)).toEqual({ ok: true });
  expect(validateToolInput(JSON.stringify({ q: 1 }), annotated)).toMatchObject({
    ok: false,
    kind: "invalid_args",
  });
});

it("rejects malformed, oversized or unsupported requests with clear error kinds", () => {
  expect(validateToolInput("{", schema)).toMatchObject({ ok: false, kind: "invalid_args" });
  for (const [keyword, raw] of [
    ["$ref", '{"$ref":"https://example.invalid"}'],
    ["pattern", '{"type":"object","properties":{"q":{"type":"string","pattern":"^a"}}}'],
    ["anyOf", '{"anyOf":[{"type":"object"}]}'],
    ["oneOf", '{"oneOf":[{"type":"object"}]}'],
    ["allOf", '{"allOf":[{"type":"object"}]}'],
  ] as const) {
    expect(validateToolInput("{}", raw)).toEqual({
      ok: false,
      kind: "unsupported_schema",
      keyword,
      message: `Unsupported WebMCP input schema keyword: ${keyword}`,
    });
  }
  expect(validToolInput('{"amount":1,"__proto__":true}', schema)).toBe(false);
  expect(validToolInput(JSON.stringify({ input: "🍎".repeat(9000) }), "{}")).toBe(false);
  expect(validToolInput("{}", '{"required":["toString"]}')).toBe(false);
});

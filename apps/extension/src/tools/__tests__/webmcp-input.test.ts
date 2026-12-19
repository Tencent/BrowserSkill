import { expect, it } from "vitest";
import { validToolInput } from "../webmcp-input";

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
    expect(validToolInput(JSON.stringify(bad), schema)).toBe(false);
  }
});
it("rejects malformed, oversized or unsupported requests without loading external schemas", () => {
  expect(validToolInput("{", schema)).toBe(false);
  expect(validToolInput("{}", '{"$ref":"https://example.invalid"}')).toBe(false);
  expect(validToolInput('{"amount":1,"__proto__":true}', schema)).toBe(false);
  expect(validToolInput(JSON.stringify({ input: "🍎".repeat(9000) }), "{}")).toBe(false);
  expect(validToolInput("{}", '{"required":["toString"]}')).toBe(false);
});

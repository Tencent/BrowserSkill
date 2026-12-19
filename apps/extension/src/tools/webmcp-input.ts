// Page schemas are untrusted. Interpret a bounded subset without evaluating
// generated code, loading remote references or running page-supplied regexps.
type Dict = Record<string, unknown>;

function record(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const keywords = new Set([
  "type",
  "title",
  "description",
  "default",
  "examples",
  "enum",
  "const",
  "properties",
  "additionalProperties",
  "required",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
]);

function matches(value: unknown, schema: unknown, depth: number): boolean {
  if (depth > 16) return false;
  if (typeof schema === "boolean") return schema;
  if (!record(schema) || Object.keys(schema).some((k) => !keywords.has(k))) return false;
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.includes(type) && !(types.includes("integer") && Number.isInteger(value)))
      return false;
  }
  if ("enum" in schema && (!Array.isArray(schema.enum) || !schema.enum.includes(value)))
    return false;
  if ("const" in schema && schema.const !== value) return false;
  const bound = (key: string, ok: (n: number) => boolean) =>
    !(key in schema) ||
    (typeof schema[key] === "number" && Number.isFinite(schema[key]) && ok(schema[key]));
  if (typeof value === "number")
    return (
      Number.isFinite(value) &&
      bound("minimum", (n) => value >= n) &&
      bound("maximum", (n) => value <= n) &&
      bound("exclusiveMinimum", (n) => value > n) &&
      bound("exclusiveMaximum", (n) => value < n)
    );
  if (typeof value === "string") {
    const length = Array.from(value).length;
    return bound("minLength", (n) => length >= n) && bound("maxLength", (n) => length <= n);
  }
  if (Array.isArray(value)) {
    return (
      bound("minItems", (n) => value.length >= n) &&
      bound("maxItems", (n) => value.length <= n) &&
      (!("items" in schema) || value.every((v) => matches(v, schema.items, depth + 1)))
    );
  }
  if (record(value)) {
    const fields = schema.properties === undefined ? {} : schema.properties;
    if (!record(fields)) return false;
    if (
      "required" in schema &&
      (!Array.isArray(schema.required) ||
        !schema.required.every((k) => typeof k === "string" && Object.hasOwn(value, k)))
    )
      return false;
    for (const [key, v] of Object.entries(value)) {
      const rule = Object.hasOwn(fields, key)
        ? fields[key]
        : "additionalProperties" in schema
          ? schema.additionalProperties
          : true;
      if (!matches(v, rule, depth + 1)) return false;
    }
  }
  return true;
}

export function validToolInput(input: string, schema: string): boolean {
  if (new TextEncoder().encode(input).length > 32768) return false;
  try {
    const args: unknown = JSON.parse(input);
    return record(args) && matches(args, JSON.parse(schema), 0);
  } catch {
    return false;
  }
}

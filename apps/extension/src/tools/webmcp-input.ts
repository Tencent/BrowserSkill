// Page schemas are untrusted. Interpret a bounded subset without evaluating
// generated code, loading remote references or running page-supplied regexps.
type Dict = Record<string, unknown>;

export type ToolInputValidation =
  | { ok: true }
  | { ok: false; kind: "unsupported_schema" | "invalid_args"; keyword?: string; message: string };

function record(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SUPPORTED_KEYWORDS = new Set([
  "type",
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

const ANNOTATION_KEYWORDS = new Set([
  "$schema",
  "$id",
  "id",
  "$comment",
  "$vocabulary",
  "title",
  "description",
  "default",
  "examples",
  "format",
  "readOnly",
  "writeOnly",
  "deprecated",
  "contentMediaType",
  "contentEncoding",
]);

function sanitizeKeyword(keyword: string): string {
  return keyword
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 64);
}

function checkSchema(schema: unknown, depth: number): ToolInputValidation {
  if (depth > 16) {
    return {
      ok: false,
      kind: "unsupported_schema",
      message: "Invalid or unsupported WebMCP input schema",
    };
  }
  if (typeof schema === "boolean") return { ok: true };
  if (!record(schema)) {
    return {
      ok: false,
      kind: "unsupported_schema",
      message: "Invalid or unsupported WebMCP input schema",
    };
  }
  for (const key of Object.keys(schema)) {
    if (ANNOTATION_KEYWORDS.has(key)) continue;
    if (!SUPPORTED_KEYWORDS.has(key)) {
      const safeKey = sanitizeKeyword(key);
      return {
        ok: false,
        kind: "unsupported_schema",
        keyword: safeKey,
        message: `Unsupported WebMCP input schema keyword: ${safeKey}`,
      };
    }
  }
  if ("properties" in schema) {
    if (!record(schema.properties)) {
      return {
        ok: false,
        kind: "unsupported_schema",
        message: "Invalid or unsupported WebMCP input schema",
      };
    }
    for (const subschema of Object.values(schema.properties)) {
      const check = checkSchema(subschema, depth + 1);
      if (!check.ok) return check;
    }
  }
  if ("items" in schema) {
    const check = checkSchema(schema.items, depth + 1);
    if (!check.ok) return check;
  }
  if ("additionalProperties" in schema) {
    const check = checkSchema(schema.additionalProperties, depth + 1);
    if (!check.ok) return check;
  }
  return { ok: true };
}

function matches(value: unknown, schema: unknown, depth: number): boolean {
  if (depth > 16) return false;
  if (typeof schema === "boolean") return schema;
  if (!record(schema)) return false;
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

export function validateToolInput(input: string, schema: string): ToolInputValidation {
  let parsedSchema: unknown;
  try {
    parsedSchema = JSON.parse(schema);
  } catch {
    return {
      ok: false,
      kind: "unsupported_schema",
      message: "Invalid or unsupported WebMCP input schema",
    };
  }
  const schemaCheck = checkSchema(parsedSchema, 0);
  if (!schemaCheck.ok) return schemaCheck;

  if (new TextEncoder().encode(input).length > 32768) {
    return {
      ok: false,
      kind: "invalid_args",
      message: "Invalid WebMCP arguments for tool input schema",
    };
  }
  try {
    const args: unknown = JSON.parse(input);
    if (!record(args) || !matches(args, parsedSchema, 0)) {
      return {
        ok: false,
        kind: "invalid_args",
        message: "Invalid WebMCP arguments for tool input schema",
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      kind: "invalid_args",
      message: "Invalid WebMCP arguments for tool input schema",
    };
  }
}

export function validToolInput(input: string, schema: string): boolean {
  return validateToolInput(input, schema).ok;
}

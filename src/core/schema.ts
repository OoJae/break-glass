/**
 * Minimal JSON Schema validator shared by every module (moved here from src/partners/anthropic.ts,
 * which re-exports it unchanged for its callers).
 *
 * Supported keywords: type, enum, const, properties, required, additionalProperties (false or a
 * schema), propertyNames, minProperties, maxProperties, pattern, minLength, maxLength, minimum,
 * maximum, exclusiveMinimum, exclusiveMaximum, items, minItems, maxItems, uniqueItems, anyOf, oneOf.
 * Anything else (description, title, x-*) is ignored by validate() but may be read by other tools
 * (src/shared/contracts.ts reads "x-domain").
 *
 * Own-property semantics: `required`, `properties` and `additionalProperties` look only at a value's
 * OWN keys, so `{"constructor": "..."}` or `{"__proto__": ...}` cannot slip past
 * `additionalProperties: false` by matching an inherited Object.prototype name.
 */

export type JsonType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  minProperties?: number;
  maxProperties?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  enum?: readonly unknown[];
  const?: unknown;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  anyOf?: readonly JsonSchema[];
  oneOf?: readonly JsonSchema[];
  description?: string;
  title?: string;
  [keyword: string]: unknown;
}

/** Returns readable issues such as `$.items[0].qty: expected integer, got string`. Empty means valid. */
export function validate(schema: JsonSchema, value: unknown, path = "$"): string[] {
  const issues: string[] = [];
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    issues.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
  }
  if (Object.hasOwn(schema, "const") && schema.const !== value) {
    issues.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  }
  const types = typesOf(schema);
  if (types.length && !types.some((t) => isType(t, value))) {
    issues.push(`${path}: expected ${types.join(" | ")}, got ${typeName(value)}`);
    return issues;
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push(`${path}: shorter than ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push(`${path}: longer than ${schema.maxLength} characters`);
    }
    if (schema.pattern !== undefined && !regex(schema.pattern).test(value)) {
      issues.push(`${path}: does not match ${schema.pattern}`);
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push(`${path}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) issues.push(`${path}: above maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      issues.push(`${path}: must be above ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      issues.push(`${path}: must be below ${schema.exclusiveMaximum}`);
    }
  }

  if (isRecord(value)) {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) issues.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) issues.push(...validate(sub, value[key], `${path}.${key}`));
    }
    const extra = Object.keys(value).filter((k) => !Object.hasOwn(props, k));
    const ap = schema.additionalProperties;
    if (ap === false) {
      for (const key of extra) issues.push(`${path}.${key}: not allowed`);
    } else if (ap !== undefined && ap !== true) {
      for (const key of extra) issues.push(...validate(ap, value[key], `${path}.${key}`));
    }
    if (schema.propertyNames) {
      const names = schema.propertyNames;
      for (const key of Object.keys(value)) {
        if (validate(names, key, path).length) issues.push(`${path}.${key}: property name not allowed`);
      }
    }
    const n = Object.keys(value).length;
    if (schema.minProperties !== undefined && n < schema.minProperties) {
      issues.push(`${path}: fewer than ${schema.minProperties} properties`);
    }
    if (schema.maxProperties !== undefined && n > schema.maxProperties) {
      issues.push(`${path}: more than ${schema.maxProperties} properties`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push(`${path}: fewer than ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push(`${path}: more than ${schema.maxItems} items`);
    }
    const items = schema.items;
    if (items) value.forEach((v, i) => issues.push(...validate(items, v, `${path}[${i}]`)));
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      value.forEach((v, i) => {
        const key = stableStringify(v);
        if (seen.has(key)) issues.push(`${path}[${i}]: duplicate item`);
        seen.add(key);
      });
    }
  }

  if (schema.anyOf && !schema.anyOf.some((s) => validate(s, value, path).length === 0)) {
    issues.push(`${path}: matched none of ${schema.anyOf.length} alternatives`);
  }
  if (schema.oneOf) {
    const matched = schema.oneOf.filter((s) => validate(s, value, path).length === 0).length;
    if (matched !== 1) issues.push(`${path}: matched ${matched} of ${schema.oneOf.length} alternatives (exactly 1 required)`);
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------
// Typed wrappers
// ---------------------------------------------------------------------------------------------

export type Checked<T> = { ok: true; value: T; issues: readonly [] } | { ok: false; issues: string[] };

/** A value failed its schema. `issues` are validate() lines. */
export class SchemaError extends Error {
  // Plain fields, not constructor parameter properties, so Node's type stripping can load this file too.
  readonly what: string;
  readonly issues: readonly string[];
  constructor(what: string, issues: readonly string[]) {
    super(`${what} failed its schema: ${issues.slice(0, 5).join("; ")}${issues.length > 5 ? ` (+${issues.length - 5} more)` : ""}`);
    this.name = "SchemaError";
    this.what = what;
    this.issues = issues;
  }
}

export function check<T>(schema: JsonSchema, value: unknown): Checked<T> {
  const issues = validate(schema, value);
  return issues.length ? { ok: false, issues } : { ok: true, value: value as T, issues: [] };
}

/** Returns the value typed as T, or throws SchemaError. */
export function assertValid<T>(schema: JsonSchema, value: unknown, what = "value"): T {
  const issues = validate(schema, value);
  if (issues.length) throw new SchemaError(what, issues);
  return value as T;
}

export interface Validator<T> {
  readonly name: string;
  readonly schema: JsonSchema;
  check(value: unknown): Checked<T>;
  /** Throws SchemaError. */
  parse(value: unknown): T;
  is(value: unknown): value is T;
}

export function validator<T>(name: string, schema: JsonSchema): Validator<T> {
  return {
    name,
    schema,
    check: (value) => check<T>(schema, value),
    parse: (value) => assertValid<T>(schema, value, name),
    is: (value): value is T => validate(schema, value).length === 0,
  };
}

/** JSON with sorted keys (undefined members dropped), for hashing and equality. */
export function stableStringify(x: unknown): string {
  if (x === null || typeof x !== "object") return JSON.stringify(x ?? null);
  if (Array.isArray(x)) return `[${x.map(stableStringify).join(",")}]`;
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

// ---------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------

export function typesOf(schema: JsonSchema): readonly JsonType[] {
  return schema.type === undefined ? [] : typeof schema.type === "string" ? [schema.type as JsonType] : (schema.type as readonly JsonType[]);
}

const regexCache = new Map<string, RegExp>();
function regex(pattern: string): RegExp {
  let r = regexCache.get(pattern);
  if (!r) {
    r = new RegExp(pattern, "u");
    regexCache.set(pattern, r);
  }
  return r;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isType(t: JsonType, v: unknown): boolean {
  switch (t) {
    case "null":
      return v === null;
    case "array":
      return Array.isArray(v);
    case "object":
      return isRecord(v);
    case "integer":
      return Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    default:
      return typeof v === t;
  }
}

function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

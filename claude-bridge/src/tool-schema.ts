import { z } from "zod";
import { JsonSchema, type Tool } from "./messages.ts";

/** A tool's argument fields, as the SDK registers them. */
export type ToolFields = Record<string, z.ZodType>;

/**
 * The SDK registers a tool from a zod object shape and shows the model the JSON Schema it derives
 * from it. zod's own JSON Schema import keeps what the client sent (unions, enums, bounds), which
 * matters for Dolly's tools: an `operation` that is a union of actions would otherwise reach the
 * model as `any`. Schemas it can't import fall back to Open Session's minimal conversion.
 */
export function toolInputSchema(schema: Tool["input_schema"]): ToolFields {
  if (!schema) return {};

  try {
    const imported = z.fromJSONSchema(schema);

    if (imported instanceof z.ZodObject) {
      unicodePatterns(imported);

      return imported.shape;
    }
  } catch {
    // Fall through to the minimal conversion below.
  }

  const parsed = JsonSchema.safeParse(schema);

  return parsed.success ? minimalFields(parsed.data) : {};
}

/**
 * Recompile every `pattern` zod imported with the `u` flag, as JSON Schema means it.
 *
 * `z.fromJSONSchema` builds a pattern as `new RegExp(pattern)`, with no flags. Without `u`,
 * Unicode-only syntax such as `\p{Cc}` is read as the literal characters `p{Cc}`, so Dolly's
 * repository-path pattern `[^\p{Cc}\\]` refused any path containing `p`, `c`, `C`, `{` or `}`
 * ("proof/fleet-search/FRONTIER.md") and Claude Code never handed the call over. JSON Schema
 * patterns are ECMA-262 with Unicode semantics, which is what Dolly validates with. A pattern
 * that is not valid with `u` keeps zod's flagless compilation.
 *
 * The check reads its `def.pattern` on every parse, so replacing it there is enough. The walk
 * follows every schema reachable from the imported one, so nested and future property patterns
 * are covered. `patternProperties` and `propertyNames` keys keep zod's flagless reading: zod
 * also tests them in guards this walk can't reach, and both readings must agree.
 */
function unicodePatterns(root: z.ZodType) {
  const seen = new Set<unknown>();
  const pending: unknown[] = [root];

  while (pending.length > 0) {
    const value = pending.pop();

    if (seen.has(value)) continue;
    seen.add(value);

    if (value instanceof z.ZodType) {
      for (const check of value._zod.def.checks ?? [])
        if (check instanceof z.core.$ZodCheckRegex) unicodeCheck(check._zod.def);

      // A `$ref` imports as a lazy schema: its target is only reachable through the getter.
      if (value instanceof z.ZodLazy) pending.push(value.unwrap());

      // A `patternProperties` key regex is left as zod compiled it: zod's `additionalProperties:
      // false` guard tests the same pattern again with its own flagless copy, out of reach here,
      // and the two must agree on which keys match.
      if (value instanceof z.ZodRecord) pending.push(value._zod.def.valueType);
      else pending.push(value._zod.def);
    } else if (Array.isArray(value)) {
      pending.push(...value);
    } else if (value instanceof Object && !(value instanceof Function)) {
      // A def, or an object's shape: the schemas inside it.
      pending.push(...Object.values(value));
    }
  }
}

function unicodeCheck(def: z.core.$ZodCheckRegexDef) {
  const { pattern } = def;

  if (pattern.unicode || pattern.unicodeSets) return;

  try {
    def.pattern = new RegExp(pattern.source, `${pattern.flags}u`);
  } catch {
    // Not a valid Unicode pattern: keep zod's reading of it.
  }
}

/**
 * Minimal JSON Schema to zod conversion, after Open Session's bridge. The schema only shapes what
 * the model emits: the client validates the arguments again, so constructs this does not know
 * degrade to `z.any()`.
 */
function minimalFields(schema: JsonSchema) {
  const fields: ToolFields = {};

  if (!schema.properties) return fields;
  const required = new Set(schema.required ?? []);

  for (const [key, property] of Object.entries(schema.properties)) {
    let field = toZod(property);

    if (property.description) field = field.describe(property.description);
    fields[key] = required.has(key) ? field : field.optional();
  }

  return fields;
}

function toZod(schema: JsonSchema): z.ZodType {
  switch (schema.type) {
    case "string":
      return schema.enum?.length ? z.enum(schema.enum) : z.string();
    case "number":
    case "integer":
      return z.number();
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(schema.items ? toZod(schema.items) : z.any());
    case "object":
      return schema.properties ? z.object(minimalFields(schema)) : z.record(z.string(), z.any());
    default:
      return z.any();
  }
}

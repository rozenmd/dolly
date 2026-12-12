import { z } from "zod";
import { JsonSchema, type Tool } from "./messages.ts";

export type ToolFields = Record<string, z.ZodType>;

export function toolInputSchema(schema: Tool["input_schema"]): ToolFields {
  if (!schema) return {};

  try {
    const imported = z.fromJSONSchema(schema);

    if (imported instanceof z.ZodObject) {
      unicodePatterns(imported);

      return imported.shape;
    }
  } catch {
                                                    
  }

  const parsed = JsonSchema.safeParse(schema);

  return parsed.success ? minimalFields(parsed.data) : {};
}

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

      if (value instanceof z.ZodLazy) pending.push(value.unwrap());

      if (value instanceof z.ZodRecord) pending.push(value._zod.def.valueType);
      else pending.push(value._zod.def);
    } else if (Array.isArray(value)) {
      pending.push(...value);
    } else if (value instanceof Object && !(value instanceof Function)) {
                                                            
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
                                                             
  }
}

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

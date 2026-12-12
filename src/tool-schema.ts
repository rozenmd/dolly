import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { Schema as JsonSchema } from "@earendil-works/pi-schema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export function toolParameters<const Fields extends Schema.Struct.Fields>(
  schema: Schema.Struct<Fields>,
) {
  if (Object.keys(schema.fields).length === 0) return emptyParameters();

  const parameters = Schema.toJsonSchemaDocument(schema).schema;

  if (
    !Predicate.isObject(parameters) ||
    parameters.type !== "object" ||
    !Predicate.isObject(parameters.properties)
  )
    throw new Error("Tool parameters must be an object schema");

  return parameters;
}

function emptyParameters() {
  return { type: "object", properties: {}, additionalProperties: false };
}

const LegacyEmptyParameters = Schema.Struct({
  not: Schema.Struct({ type: Schema.Literal("null") }),
});

export function repairToolDeclarations(messages: readonly Message[]) {
  const legacy = Schema.is(LegacyEmptyParameters);

  return messages.map((message) =>
    message.role === "system" && message.toolsAdded?.some((tool) => legacy(tool.parameters))
      ? {
          ...message,
          toolsAdded: message.toolsAdded.map((tool) =>
            legacy(tool.parameters) ? { ...tool, parameters: emptyParameters() } : tool,
          ),
        }
      : message,
  );
}

export function dropUnknownFields<Args>(parameters: JsonSchema<Args>) {
  const { properties } = parameters;

  if (!Predicate.isObject(properties))
    throw new Error("Tool parameters must name their properties");

  const known = Object.keys(properties);

  return (args: ToolCall["arguments"]) =>
    // SAFETY: not validated yet, like the model's own arguments: Pi validates this against the
    // tool's parameters before execute() sees it.
    Object.fromEntries(Object.entries(args).filter(([key]) => known.includes(key))) as Args;
}

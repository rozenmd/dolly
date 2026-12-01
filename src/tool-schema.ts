import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { Schema as JsonSchema } from "@earendil-works/pi-schema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * JSON Schema parameters for a native Pi tool.
 *
 * Only a `Schema.Struct` is accepted, so a root `Schema.Union` fails to compile. Pi's Anthropic
 * adapter keeps only a tool schema's root `properties`/`required` (Anthropic rejects a root
 * anyOf/oneOf), so a root union reached Claude as `{"properties": {}}`: the model saw no arguments
 * and its first call always failed validation. Expose a flat struct to the model and decode the
 * stricter action-specific union inside `execute` instead.
 *
 * Effect exports an empty `Schema.Struct({})` as `{"not": {"type": "null"}}` (any non-null
 * value), not an object. Claude tolerated that, but OpenAI rejects the whole request when any
 * tool's parameters are not `type: "object"`, so a no-argument tool (retitle_session) failed every
 * ChatGPT turn. A struct with no fields is sent as an empty object schema instead, and anything
 * else that is not an object schema with properties fails here, at startup.
 */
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

/** The parameters of a tool that takes no arguments, in a shape every provider accepts. */
function emptyParameters() {
  return { type: "object", properties: {}, additionalProperties: false };
}

/** What an empty `Schema.Struct({})` exported as before `toolParameters` handled it. */
const LegacyEmptyParameters = Schema.Struct({
  not: Schema.Struct({ type: Schema.Literal("null") }),
});

/**
 * Messages with tool declarations saved before `toolParameters` handled empty structs repaired.
 *
 * Pi keeps each declared tool in the transcript's system messages and replays every declaration
 * on each request (OpenAI as `additional_tools` items), so a session that declared
 * retitle_session as `{"not": {"type": "null"}}` kept sending it after the fix and OpenAI kept
 * rejecting the request. Use in `beforeRequest`: it changes only that request, not the history.
 */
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

/**
 * A tool's `prepareArguments` that drops top-level fields its schema does not name.
 *
 * GPT models on the ChatGPT backend (where tools are not strict) regularly append a stray field
 * to an otherwise complete call: `"x": 0`, `"}": "x"`, `"unused": ""`, `"limit": null`, even a
 * duplicate `"parameters": {...}`. The schema rejects unknown fields, so the whole call failed
 * validation and the model had to repeat it. Use this only where ignoring an unknown field can't
 * change what the call does: the named fields are still validated as before.
 */
export function dropUnknownFields<Args>(parameters: JsonSchema<Args>) {
  const { properties } = parameters;

  if (!Predicate.isObject(properties))
    throw new Error("Tool parameters must name their properties");

  // The schema's own property names, so a field added to it is never dropped.
  const known = Object.keys(properties);

  // Pi prepares a tool call's arguments once it has parsed them as a JSON object.
  return (args: ToolCall["arguments"]) =>
    // SAFETY: not validated yet, like the model's own arguments: Pi validates this against the
    // tool's parameters before execute() sees it.
    Object.fromEntries(Object.entries(args).filter(([key]) => known.includes(key))) as Args;
}


import { Option, Schema } from "effect";

export type OutputSection = { kind: "stdout" | "stderr" | "text"; text: string };

export type ToolOutput = {
  sections: OutputSection[];
                                                                       
  exitCode?: number;
                                                                
  failed?: boolean;
};

const JsonText = Schema.fromJsonString(Schema.Json);

const CommandResult = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.optional(Schema.Number),
});

const Failure = Schema.Struct({
  ok: Schema.Literal(false),
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

const Success = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Json });
const FileResult = Schema.Struct({ content: Schema.String });
const Listing = Schema.Struct({ kind: Schema.String, data: Schema.Json });

const isString = Schema.is(Schema.String);
const isObject = Schema.is(Schema.JsonObject);

function decode<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: Schema.Json,
) {
  return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));
}

const HIDDEN = new Set(["workspaceSetup", "sha"]);

export function outline(value: Schema.Json, indent = ""): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}[]`;

    return value
      .map((item: Schema.Json) =>
        Array.isArray(item) || isObject(item)
          ? `${indent}- ${outline(item, `${indent}  `).trimStart()}`
          : `${indent}- ${blockString(item, `${indent}  `)}`,
      )
      .join("\n");
  }

  if (isObject(value)) {
    const entries = Object.entries(value).filter(([key]) => !HIDDEN.has(key));

    if (entries.length === 0) return `${indent}{}`;

    return entries
      .map(([key, item]) =>
        (Array.isArray(item) && item.length) || (isObject(item) && Object.keys(item).length)
          ? `${indent}${key}:\n${outline(item, `${indent}  `)}`
          : `${indent}${key}: ${blockString(item, `${indent}  `)}`,
      )
      .join("\n");
  }

  return `${indent}${blockString(value, indent)}`;
}

function blockString(value: Schema.Json, indent: string): string {
  if (!isString(value)) return JSON.stringify(value);

  if (!value.includes("\n")) return value;

  return `|\n${value
    .replace(/\n+$/, "")
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n")}`;
}

function section(kind: OutputSection["kind"], value: string): OutputSection[] {
  const trimmed = value.replace(/\n+$/, "");

  return trimmed ? [{ kind, text: trimmed }] : [];
}

export function formatToolOutput(raw: string): ToolOutput {
  const trimmed = raw.trim();

  const value =
    trimmed.startsWith("{") || trimmed.startsWith("[") ? decode(JsonText, trimmed) : undefined;

  if (value === undefined) return { sections: section("text", raw) };

  const command = decode(CommandResult, value);

  if (command) {
    const output: ToolOutput = {
      sections: [...section("stdout", command.stdout), ...section("stderr", command.stderr)],
    };

    if (command.exitCode) output.exitCode = command.exitCode;

    return output;
  }

  const failure = decode(Failure, value);

  if (failure) {
    const message = failure.message ?? outline(value);

    return {
      sections: section("stderr", failure.code ? `${failure.code}: ${message}` : message),
      failed: true,
    };
  }

  const success = decode(Success, value);

  if (success) {
                                                    
    const file = decode(FileResult, success.result);

    if (file) return { sections: section("text", file.content) };

    const listing = decode(Listing, success.result);

    return { sections: section("text", outline(listing ? listing.data : success.result)) };
  }

  return { sections: section("text", outline(value)) };
}

export function oneLine(value: string) {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ⏎ ");
}

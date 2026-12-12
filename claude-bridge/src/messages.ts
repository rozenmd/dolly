/**
 * The Anthropic Messages API request the bridge accepts, and how a slice of its conversation
 * becomes one Claude Agent SDK prompt.
 *
 * Ported from Open Session's anthropic-bridge.ts (MIT, see third_party/opensession/LICENSE):
 * history replays as flat text, tool results unwrap to their labelled output so the model reads
 * them as the outcome of the call before them, and only the current user turn's images reach the
 * SDK as real content blocks; earlier ones leave a placeholder and are never re-sent. PDFs in a
 * replay are re-sent too: the Worker bounds which ones a request carries.
 */
import { z } from "zod";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export const ToolArguments: z.ZodType<JsonObject> = z.record(z.string(), z.json());

const Text = z.object({ type: z.literal("text"), text: z.string() });

const Image = z.object({
  type: z.literal("image"),
  source: z.union([
    z.object({
      type: z.literal("base64"),
      media_type: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
      data: z.string(),
    }),
    z.object({ type: z.literal("url"), url: z.string() }),
  ]),
});

const Document = z.object({
  type: z.literal("document"),
  source: z.object({
    type: z.literal("base64"),
    media_type: z.literal("application/pdf"),
    data: z.string(),
  }),
  title: z.string().optional(),
});

const ToolUse = z.object({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: ToolArguments.optional(),
});

const ToolResult = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.union([Text, Image]))]).optional(),
  is_error: z.boolean().optional(),
});

export type ToolResultBlock = z.infer<typeof ToolResult>;

const Other = z.object({ type: z.string() }).transform(() => ({ type: "other" as const }));

export const ContentBlock = z.union([Text, Image, Document, ToolUse, ToolResult, Other]);

export type ContentBlock = z.infer<typeof ContentBlock>;

export type ImageBlock = z.infer<typeof Image>;

export type DocumentBlock = z.infer<typeof Document>;

export const Message = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(ContentBlock)]),
});

export type Message = z.infer<typeof Message>;

export type JsonSchema = {
  type?: string | string[];
  description?: string;
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
};

export const JsonSchema: z.ZodType<JsonSchema> = z.lazy(() =>
  z.looseObject({
    type: z.union([z.string(), z.array(z.string())]).optional(),
    description: z.string().optional(),
    enum: z.array(z.string()).optional().catch(undefined),
    properties: z.record(z.string(), JsonSchema).optional(),
    required: z.array(z.string()).optional(),
    items: JsonSchema.optional().catch(undefined),
  }),
);

export const Tool = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
                                                              
  input_schema: ToolArguments.optional(),
});

export type Tool = z.infer<typeof Tool>;

export const MessagesRequest = z.object({
  model: z.string().default(""),
  messages: z.array(Message).min(1),
  system: z.union([z.string(), z.array(z.looseObject({ text: z.string() }))]).optional(),
  tools: z.array(Tool).default([]),
  max_tokens: z.number().optional(),
  stream: z.boolean().default(false),
  thinking: z
    .union([
      z.object({ type: z.literal("disabled") }),
      z.object({ type: z.literal("adaptive") }),
      z.object({ type: z.literal("enabled"), budget_tokens: z.number() }),
    ])
    .optional()
    .catch(undefined),
  output_config: z
    .object({ effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional() })
    .optional()
    .catch(undefined),
});

export type MessagesRequest = z.infer<typeof MessagesRequest>;

export function systemText(system: MessagesRequest["system"]) {
  if (system === undefined) return "";

  if (Array.isArray(system))
    return system
      .map((block) => block.text)
      .filter(Boolean)
      .join("\n\n");

  return system;
}

export const PRIOR_IMAGE_PLACEHOLDER = "[image previously attached]";

export const priorDocumentPlaceholder = (title = "document") =>
  `[PDF attached earlier: ${title}, included with this message]`;

export const IMAGE_ONLY_PROMPT = "(see the attached image)";

export const ATTACHMENTS_ONLY_PROMPT = "(see the attachments)";

export const TOOL_RESULT_LABEL = "[tool result]";
export const TOOL_ERROR_LABEL = "[tool error]";

export const MAX_TURN_IMAGES = 8;

export function flattenMessageText(content: Message["content"], markImages = false) {
  if (!Array.isArray(content)) return content;
  const parts: string[] = [];

  for (const block of content) {
    if (block.type === "text" && block.text) parts.push(block.text);
    else if (block.type === "image" && markImages) parts.push(PRIOR_IMAGE_PLACEHOLDER);
    else if (block.type === "document" && markImages)
      parts.push(priorDocumentPlaceholder(block.title));
    else if (block.type === "tool_use")
      parts.push(`[called tool ${block.name} with ${JSON.stringify(block.input ?? {})}]`);
    else if (block.type === "tool_result") {
                                                                                                  
      parts.push(block.is_error ? TOOL_ERROR_LABEL : TOOL_RESULT_LABEL);

      if (!Array.isArray(block.content)) {
        if (block.content) parts.push(block.content);
        continue;
      }

      for (const inner of block.content) {
        if (inner.type === "text" && inner.text) parts.push(inner.text);
        else if (inner.type === "image" && markImages) parts.push(PRIOR_IMAGE_PLACEHOLDER);
      }
    }
  }

  return parts.join("\n");
}

export function replayConversation(messages: readonly Message[], markImages = false) {
  const turns: string[] = [];

  for (const message of messages) {
    const text = flattenMessageText(message.content, markImages).trim();

    if (!text) continue;
    turns.push(message.role === "assistant" ? `[Your previous reply]\n${text}` : text);
  }

  return turns.join("\n\n");
}

export function currentTurnStart(messages: readonly Message[]) {
  for (let index = messages.length - 1; index >= 0; index--)
    if (messages[index]?.role === "assistant") return index + 1;

  return 0;
}

export function turnImages(messages: readonly Message[]) {
  const images: ImageBlock[] = [];

  for (const message of messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;

    for (const block of message.content) {
      if (block.type === "image") images.push(block);
      else if (block.type === "tool_result" && Array.isArray(block.content))
        for (const inner of block.content) if (inner.type === "image") images.push(inner);
    }
  }

  return images.slice(-MAX_TURN_IMAGES);
}

export function turnDocuments(messages: readonly Message[]) {
  const documents: DocumentBlock[] = [];

  for (const message of messages)
    if (message.role === "user" && Array.isArray(message.content))
      for (const block of message.content) if (block.type === "document") documents.push(block);

  return documents;
}

export type SdkTurn = {
                                                                          
  history: string;
                                      
  current: string;
                                                                          
  images: ImageBlock[];
                                                                                                   
  documents: DocumentBlock[];
};

export function sdkTurn(messages: readonly Message[], seen = 0): SdkTurn {
  const delivered = messages.slice(seen);
  const from = Math.min(delivered.length, Math.max(0, currentTurnStart(messages) - seen));
  const current = delivered.slice(from);

  return {
    history: replayConversation(delivered.slice(0, from), true),
    current: replayConversation(current),
    images: turnImages(current),
    documents: turnDocuments(delivered),
  };
}

export function sdkTurnText(turn: SdkTurn) {
  return [turn.history, turn.current].filter(Boolean).join("\n\n");
}

export function sdkTurnContent(turn: SdkTurn) {
  if (turn.images.length === 0 && turn.documents.length === 0) return null;
  const content: Array<z.infer<typeof Text> | ImageBlock | DocumentBlock> = [];
  const empty = turn.documents.length ? ATTACHMENTS_ONLY_PROMPT : IMAGE_ONLY_PROMPT;

  if (turn.history) content.push({ type: "text", text: turn.history });
  content.push(...turn.documents, ...turn.images, {
    type: "text",
    text: turn.current.trim() || empty,
  });

  return content;
}

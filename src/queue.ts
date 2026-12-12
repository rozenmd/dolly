import {
  defineDoc,
  type ConversationView,
  type EntryId,
  type InboxItem,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parseFilesNote } from "./attachment-files";
import { parseDocumentBlock } from "./document-block";

export const OWNER_INPUTS_DOC = "app.owner-inputs";

const EditableContent = Schema.Union([
  Schema.String,
  Schema.Array(
    Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }).check(
      Schema.makeFilter((block) =>
        parseDocumentBlock(block.text) || parseFilesNote(block.text)
          ? "An attached file can't be edited"
          : undefined,
      ),
    ),
  ),
]);

const QueuedItems = Schema.Struct({ items: Schema.Array(Schema.Unknown) });

export function editableText(item: Extract<InboxItem, { mode: "followUp" | "steer" }>) {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(EditableContent)(item.content).pipe(
      Option.map((content) =>
        Schema.is(Schema.String)(content)
          ? content
          : content.map((block) => block.text).join("\n\n"),
      ),
    ),
  );
}

export function hasQueued(docs: ConversationView["docs"]) {
  return Option.match(Schema.decodeUnknownOption(QueuedItems)(docs["pi.inbox"]), {
    onNone: () => false,
    onSome: (value) => value.items.length > 0,
  });
}

export function copyInboxItem(item: InboxItem): InboxItem {
  // SAFETY: JSON round-trips keep the shape of the JSON-only values Pi documents hold.
  return JSON.parse(JSON.stringify(item)) as InboxItem;
}

export function submissionId(id: number): SubmissionId {
  // SAFETY: submission IDs are plain positive integers on the wire; routes validate them first.
  return id as SubmissionId;
}

export const InterruptDoc = defineDoc<{
  item?: InboxItem;
                                                                                      
  run?: { task: TaskId; first?: EntryId };
}>({
  kind: "app.interrupt",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (value) => value.item === undefined,
});

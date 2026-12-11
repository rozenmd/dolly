import * as Schema from "effect/Schema";
import {
  MAX_PUSH_PARTS,
  MAX_PUSH_UNITS,
  MAX_SESSION_REPOSITORIES,
  type SearchPart,
  type SearchPush,
} from "./search-shard";
import type { TranscriptRole } from "./transcript-index";

/**
 * The feed from one session object's own transcript index into its search object: the push a local
 * index pass leaves behind, the cursor the object resumes from, and how the shard's answer corrects
 * that cursor.
 *
 * A session object already indexes its own transcript into `app_transcript_text` after every turn
 * (transcript-index.ts, from `entryParts`), and in a session object that index is written and never
 * read. The `TranscriptSearch` object (transcript-search.ts) stores what an object that hosted a
 * session pushes to it, and answers the session's watermark. This module is the pure half of the
 * feed between them: no storage, no clock, no RPC — rows and a cursor in, one push out.
 *
 * WHAT IS PUSHED. Every row of the local index becomes exactly one part, in (entry_id, seq) order,
 * so the k-th row after the cursor is the k-th part of the session's stream after the shard's
 * watermark: `seq` is the cursor's `pushed` + 1, + 2, and so on. The local index is append-only and
 * in that same order — the index pass only ever adds entries above its own watermark — so a part's
 * session-wide number is also its ROW NUMBER in the index, counting from the first row: part 1 is
 * the first row, part 500 the 500th. That is what lets a caller re-find any position an answer names
 * with one offset read, and it is why nothing may ever be skipped: a skipped row would shift every
 * later number. Nothing is filtered out, which is
 * what keeps the stream free of holes — a hole would hold the watermark back or, worse, let a later
 * part be dropped as already stored. The text is the text the local index wrote, which `entryParts`
 * already redacted with `owner`'s secret list as it indexed and then clipped; this module neither
 * redacts nor clips, so it can never leak text the index did not already hold, and it never masks a
 * secret added after the text was indexed (nothing at read time does, either: the shard stores what
 * it was sent).
 *
 * THE LIMITS. A push carries at most MAX_PUSH_PARTS parts and at most MAX_PUSH_UNITS (65,536) UTF-16
 * code units of text (search-shard.ts), so a caller sizes a push here before it makes one. A part is
 * at most 32,000 code units of user, assistant or summary text, or 8,000 of tool text, plus the
 * 11-code-unit clip marker `entryParts` appends: 32,011 at the very most, under half the budget. One
 * maximum part therefore always fits, and the first row of a push is taken whole however large it is
 * — a push never fails for being unable to carry even one row.
 *
 * METADATA. Every push that carries parts also carries what the search object needs to narrow a
 * query by session: the repositories the session's text can come from (its primary first, then those
 * it attached) and whether every one of them is public. It is a snapshot, taken as the batch is
 * built and refreshed with each later batch, never a live claim — the caller re-checks a hit against
 * the visibility it sees now before showing it, and the shard treats an unknown value as not public.
 * A batch built without it (an older caller) sends none, and its session matches no metadata filter.
 *
 * THE CURSOR. A feed's position has two halves and they are stored together (`FEED_CURSOR_KEY`), in
 * the session object's own storage, written only after the shard has answered:
 *
 * - `local` is the last row of the object's own index that has been pushed, keyed the way
 *   `app_transcript_text` is keyed (entry_id, seq). The next read is one range scan after it, so a
 *   resumed feed costs a read, not a recount of everything already sent.
 * - `pushed` is the search object's own sequence: the highest part of this session's stream that the
 *   shard said it holds. It is what the next push sends as `after` and the base its part sequences
 *   count from.
 *
 * The two advance together, one part per row, so the pair is a single position in the stream — but
 * only `local` can be found in this object's storage, and only the shard can say where `pushed`
 * really is. That is why a push's answer settles the cursor ({@link feedSettled}) instead of the
 * count of parts sent: a cursor write lost to an eviction, a replayed push or a shard that was
 * already ahead all leave the object's own count short, and the shard's watermark is the truth.
 *
 * A watermark may also sit BEHIND the cursor, and then the cursor has to go back: a shard whose
 * session row was forgotten (or whose storage was reset) holds nothing while this object's cursor
 * says everything was sent, and a feed that only ever moved forward would retry the same refused
 * push for the object's life. Because the numbering is the row numbering, the caller rewinds by
 * reading the row the watermark names (an OFFSET read, not a scan into memory) and pushing from
 * there, so the shard is refilled part for part.
 *
 * Nothing here calls anything: `Agent` (agent.ts) is the one caller, and only in a session object
 * whose adoption record names a shard. Nothing assigns a shard yet, so this feed pushes nothing in
 * production today.
 */

/**
 * The key in the session object's own storage that holds its feed cursor. One small value, written
 * after every push the shard answered and never rewritten by a turn that pushes nothing.
 */
export const FEED_CURSOR_KEY = "search-feed:cursor";

/**
 * One row of this object's own index: the columns of `app_transcript_text` the feed needs, in the
 * order the feed reads them.
 */
export type FeedRow = {
  /** The entry this part came from, in this object's own transcript numbering. */
  entryId: number;
  /** The part's sequence within that entry: with `entryId` it is the row's key. */
  seq: number;
  /** Who said it, in the index's own vocabulary. */
  role: TranscriptRole;
  /** What part of the entry it is, in the index's own vocabulary. */
  kind: SearchPart["kind"];
  /** The tool a call or result names, when it names one. */
  tool?: string;
  /** When the part was written, in epoch milliseconds, when the index had a time for it. */
  at?: number;
  /** The text the local index already redacted and clipped: pushed as it is. */
  text: string;
};

/** A position in the local index: the key of one `app_transcript_text` row. */
export type FeedPosition = { entryId: number; seq: number };

/**
 * Where the feed stands: the last local row pushed, and the search sequence the shard
 * acknowledged for it. See the module comment for why both halves are kept and why only the shard
 * can settle the second.
 */
export type FeedCursor = {
  /** The last row of this object's index already pushed. */
  local: FeedPosition;
  /** The highest part of this session's stream the shard said it holds; 0 before the first push. */
  pushed: number;
};

/** The cursor before anything has been pushed: no local row, no acknowledged sequence. */
export const FEED_START: FeedCursor = { local: { entryId: 0, seq: 0 }, pushed: 0 };

/**
 * The shape a stored cursor is decoded as. The value is this object's own, but it is read back from
 * storage, which is I/O: the reader decodes it at that boundary (`Schema.decodeUnknownOption`), and
 * a value this build cannot read is treated as no cursor at all rather than trusted — the shard's
 * next answer re-derives where the stream really is.
 */
export const FeedCursorSchema = Schema.Struct({
  local: Schema.Struct({
    entryId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  pushed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/**
 * The key in the session object's own storage that records a feed this object gave up on: the
 * position it stopped before and a reason code, and nothing else. It holds no transcript text and
 * no secret, so it is safe to keep and to log; the next start of the object deletes it and tries
 * once more.
 */
export const FEED_STUCK_KEY = "search-feed:stuck";

/**
 * The reason codes a stuck marker may carry: a CLOSED set, so the record and the line it logs can
 * never hold text from a search object's answer (or anything else a caller puts in `error`). A
 * shard's prose is classified into one of these, and nothing else about it is kept.
 *
 * - `refused`: an answer named this position and refused the push without naming a reason this
 *   object understands.
 * - `invalid_push`: the shard threw its schema refusal for the body.
 * - `too_large`: the shard threw its limit refusal (more parts or code units than a push carries).
 * - `position_missing`: the shard named a part this object's own index has no row for.
 */
export const FEED_STUCK_REASONS = [
  "refused",
  "invalid_push",
  "too_large",
  "position_missing",
] as const;

/** One of {@link FEED_STUCK_REASONS}. */
export type FeedStuckReason = (typeof FEED_STUCK_REASONS)[number];

/** What a feed that gave up recorded: where it stopped, why, and when. */
export type FeedStuck = {
  /**
   * The session-wide part number the shard last acknowledged — the cursor's `pushed` when the feed
   * gave up — so the part after it is where this object stopped. 0 when the shard acknowledged none.
   */
  pushed: number;
  /** One of the closed reason codes, never any of a search object's text. */
  reason: FeedStuckReason;
  /** When it gave up, in epoch milliseconds. */
  at: number;
};

/** The shape a stored stuck marker is decoded as, at the storage boundary. */
export const FeedStuckSchema = Schema.Struct({
  pushed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.Literals(FEED_STUCK_REASONS),
  at: Schema.Int.check(Schema.isGreaterThan(0)),
});

/** One push, the rows it carried, and where they leave the feed. */
export type FeedBatch = {
  /** The push itself: this session, the acknowledged sequence it follows, and its parts. */
  push: SearchPush;
  /** The rows the push carried, in order: the same rows its parts name, so the answer can settle them. */
  sent: readonly FeedRow[];
  /** Where the feed stands if the shard stores every part: the last row sent, one part later. */
  next: FeedCursor;
  /** Whether `rows` held more than this push could carry, so a caller may push again at once. */
  more: boolean;
};

/**
 * What a batch says about the session as a whole, in the push's own fields: its repositories (the
 * primary first, then those it attached) and whether every one of them is public.
 *
 * This is what a search object's `repository` and `publicOnly` filters read, and it is a SNAPSHOT
 * the caller takes as it builds the batch, not a live fact: a repository attached later reaches the
 * shard with the next batch that carries parts, and the caller's own re-check of a hit covers the
 * gap. `public` is sent whenever the caller knows it — including `false`, which is the value that
 * corrects a stale `true` — and omitted when the caller does not, which leaves the shard's stored
 * value alone. Unknown is never public, so the caller should send `false` rather than guess.
 *
 * The list is shaped to what a push can carry: trimmed, empty names and repeats dropped
 * case-insensitively, and cut at MAX_SESSION_REPOSITORIES. A list that had to be cut sends
 * `public: false` whatever the caller said: the flag was computed over names the shard will not
 * hold, and a name it cannot see must never be assumed public. The older singular `repository` rides
 * along with the primary name, so a shard built before `repositories` still filters by it per part.
 */
function sessionMetadata(input: {
  repositories?: readonly string[] | undefined;
  public?: boolean | undefined;
}): Pick<SearchPush, "repository" | "repositories" | "public"> {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const name of input.repositories ?? []) {
    const trimmed = name.trim();
    const key = trimmed.toLowerCase();

    if (!trimmed || seen.has(key)) continue;

    seen.add(key);
    names.push(trimmed);
  }

  const repositories = names.slice(0, MAX_SESSION_REPOSITORIES);
  const cut = repositories.length < names.length;

  return {
    ...(repositories[0] !== undefined && { repository: repositories[0] }),
    ...(repositories.length > 0 && { repositories }),
    ...(input.public !== undefined && {
      public: input.public && repositories.length > 0 && !cut,
    }),
  };
}

/**
 * One push from the rows after `cursor`, or undefined when there is nothing to send.
 *
 * The parts count from `cursor.pushed` + 1 and are contiguous, which is what the shard requires of
 * fresh parts, and their text is the row's text untouched (see the module comment on redaction). At
 * most MAX_PUSH_PARTS parts and MAX_PUSH_UNITS code units of text: the first row is always taken,
 * because one maximum part is far inside the budget (32,011 against 65,536) and a push that could
 * carry nothing would stall the feed for ever.
 *
 * `repositories` and `public` are the session's metadata ({@link sessionMetadata}), taken as this
 * batch is built: every push that carries parts signs them, so a metadata change is corrected no
 * later than the next text the session indexes, and none is ever a part-less push. A caller that
 * passes neither sends the shape an older object sent, and its session matches no metadata filter.
 *
 * `next` assumes the shard stores every part. It is a caller's optimistic position only: a push
 * that is answered with a watermark settles the cursor with {@link feedSettled}, which is the one
 * value to store.
 */
export function feedBatch(input: {
  /** The session's own public id, as the object that hosts it stores it. */
  session: string;
  cursor: FeedCursor;
  rows: readonly FeedRow[];
  /** Every repository the session's text can come from: its primary first, then those it attached. */
  repositories?: readonly string[];
  /** Whether every one of those repositories is public now; omit when the caller does not know. */
  public?: boolean;
}): FeedBatch | undefined {
  const parts: SearchPart[] = [];
  const sent: FeedRow[] = [];
  let units = 0;

  for (const row of input.rows) {
    if (sent.length >= MAX_PUSH_PARTS) break;

    // The first row is taken whatever its size: one maximum part always fits, and a push that
    // carried no part would be a push the shard refuses and this object retries for ever.
    if (sent.length > 0 && units + row.text.length > MAX_PUSH_UNITS) break;

    const part: SearchPart = {
      seq: input.cursor.pushed + sent.length + 1,
      entry: row.entryId,
      role: row.role,
      kind: row.kind,
      text: row.text,
      // A tool name only when the index has one to name. The OpenAI Completions adapter (OpenCode
      // Go's path) defaults a streamed call's name to the empty string when its deltas supply none,
      // and Pi can persist such a call as unavailable; `entryParts` still indexes it, with the
      // arguments as its text. `SearchPushInput` requires `tool` to be absent or nonempty, so
      // forwarding `""` would have the shard refuse the whole push — the same body on every retry
      // and after every restart, stranding this part and every part after it for the session's life.
      ...(row.tool !== undefined && row.tool !== "" && { tool: row.tool }),
      ...(row.at !== undefined && { at: row.at }),
    };

    parts.push(part);
    sent.push(row);
    units += row.text.length;
  }

  const last = sent.at(-1);

  if (last === undefined) return undefined;

  return {
    push: {
      session: input.session,
      after: input.cursor.pushed,
      parts,
      ...sessionMetadata(input),
    },
    sent,
    next: {
      local: { entryId: last.entryId, seq: last.seq },
      pushed: input.cursor.pushed + sent.length,
    },
    more: input.rows.length > sent.length,
  };
}

/**
 * The cursor after the shard answered `watermark` for a push that carried `sent`.
 *
 * The shard's watermark decides, never the number of parts sent: parts at or below the watermark it
 * already holds are not stored again, and its answer is the session's real position. When that
 * watermark is one of the parts this push carried, the cursor lands on that part's row, so the next
 * push starts at the part after it — no duplicate and no gap, whether the push was a first send or a
 * replay after a cursor that was never written.
 *
 * Undefined when the watermark is past every part this push carried: the shard holds parts this
 * object's cursor does not account for, and these rows cannot say which local row they end at. A
 * caller must not advance on a guess — that is the one way to skip text the shard never got — so it
 * reads further rows from its cursor and asks again, or stops.
 */
export function feedSettled(
  cursor: FeedCursor,
  sent: readonly FeedRow[],
  watermark: number,
): FeedCursor | undefined {
  // Nothing new: parts above the watermark are the ones this push had not sent before, so a
  // watermark at or below the acknowledgement leaves the position where it was.
  if (watermark <= cursor.pushed) return cursor;

  const reached = sent[watermark - cursor.pushed - 1];

  if (reached === undefined) return undefined;

  return { local: { entryId: reached.entryId, seq: reached.seq }, pushed: watermark };
}

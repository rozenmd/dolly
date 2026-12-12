import * as Schema from "effect/Schema";
import {
  MAX_PUSH_PARTS,
  MAX_PUSH_UNITS,
  MAX_SESSION_REPOSITORIES,
  type SearchPart,
  type SearchPush,
} from "./search-shard";
import type { TranscriptRole } from "./transcript-index";

export const FEED_CURSOR_KEY = "search-feed:cursor";

export type FeedRow = {
                                                                                  
  entryId: number;
                                                                                   
  seq: number;
                                                    
  role: TranscriptRole;
                                                                     
  kind: SearchPart["kind"];
                                                            
  tool?: string;
                                                                                            
  at?: number;
                                                                                
  text: string;
};

export type FeedPosition = { entryId: number; seq: number };

export type FeedCursor = {
                                                            
  local: FeedPosition;
                                                                                                    
  pushed: number;
};

export const FEED_START: FeedCursor = { local: { entryId: 0, seq: 0 }, pushed: 0 };

export const FeedCursorSchema = Schema.Struct({
  local: Schema.Struct({
    entryId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  pushed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const FEED_STUCK_KEY = "search-feed:stuck";

export const FEED_STUCK_REASONS = [
  "refused",
  "invalid_push",
  "too_large",
  "position_missing",
] as const;

export type FeedStuckReason = (typeof FEED_STUCK_REASONS)[number];

export type FeedStuck = {

  pushed: number;
                                                                             
  reason: FeedStuckReason;
                                                
  at: number;
};

export const FeedStuckSchema = Schema.Struct({
  pushed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.Literals(FEED_STUCK_REASONS),
  at: Schema.Int.check(Schema.isGreaterThan(0)),
});

export type FeedBatch = {
                                                                                            
  push: SearchPush;
                                                                                                          
  sent: readonly FeedRow[];
                                                                                                 
  next: FeedCursor;
                                                                                                 
  more: boolean;
};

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

export function feedBatch(input: {
                                                                            
  session: string;
  cursor: FeedCursor;
  rows: readonly FeedRow[];
                                                                                                      
  repositories?: readonly string[];
                                                                                                   
  public?: boolean;
}): FeedBatch | undefined {
  const parts: SearchPart[] = [];
  const sent: FeedRow[] = [];
  let units = 0;

  for (const row of input.rows) {
    if (sent.length >= MAX_PUSH_PARTS) break;

    if (sent.length > 0 && units + row.text.length > MAX_PUSH_UNITS) break;

    const part: SearchPart = {
      seq: input.cursor.pushed + sent.length + 1,
      entry: row.entryId,
      role: row.role,
      kind: row.kind,
      text: row.text,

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

export function feedSettled(
  cursor: FeedCursor,
  sent: readonly FeedRow[],
  watermark: number,
): FeedCursor | undefined {

  if (watermark <= cursor.pushed) return cursor;

  const reached = sent[watermark - cursor.pushed - 1];

  if (reached === undefined) return undefined;

  return { local: { entryId: reached.entryId, seq: reached.seq }, pushed: watermark };
}

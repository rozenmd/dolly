import * as Schema from "effect/Schema";
import { SEARCH_ROLES, type SearchRole } from "./transcript-index";

export const SEARCH_NAME = /^search-[a-z0-9-]{1,48}$/;

export const SEARCH_NAME_RULE = "search-[a-z0-9-]{1,48} (lower case)";

export function isSearchObjectName(name: string): boolean {
  return SEARCH_NAME.test(name);
}

export const MAX_PUSH_PARTS = 64;

export const MAX_PUSH_UNITS = 64 * 1024;

export const MAX_SESSION_REPOSITORIES = 32;

export const MAX_QUERY_ANSWER_CHARS = 40_000;

export const MAX_QUERY_HITS = 250;

export const MAX_PARTS_LOOKUPS = 64;

export const SEARCH_SCHEMA_VERSION = 1;

export type SearchPart = {

  seq: number;
                                                                                              
  entry: number;
                                                                                                  
  role: "user" | "assistant" | "toolResult" | "compaction";
                                                                          
  kind: "text" | "toolCall" | "toolResult" | "summary";
                                                                                          
  tool?: string;
                                                                                              
  at?: number;
                                                                                 
  text: string;
};

export type SearchPush = {
                                                         
  session: string;

  after: number;

  repository?: string;

  readonly repositories?: readonly string[];

  public?: boolean;

  parts: readonly SearchPart[];
};

export type SearchPushAnswer = {
                                                                                        
  watermark: number;
                                                                                            
  stored: number;

  error?: string;
};

export type SearchQuery = {

  match: string;
                                                               
  session?: string;

  repository?: string;
                                                                               
  roles?: readonly SearchRole[];
                                                          
  since?: number;
                                                           
  until?: number;

  publicOnly?: boolean;
                                                                                         
  limit: number;

  offset: number;
};

export type SearchHit = {
                                                          
  session: string;

  seq: number;
                                                                                      
  entry: number;
                                                                          
  role: "user" | "assistant" | "toolCall" | "toolResult" | "compaction";
                                                            
  tool?: string;
                                                                                           
  time?: number;
                                                                                               
  snippet: string;

  rank: number;
};

export type SearchAppliedFilters = {
                                                                                             
  repository?: string;
                                                                                      
  publicOnly?: true;
};

export type SearchSessionMeta = {

  repositories: readonly string[];
};

export type SearchQueryAnswer = {
  hits: readonly SearchHit[];
  total: number;

  partial?: true;

  quoted?: true;

  applied?: SearchAppliedFilters;

  sessions?: Readonly<Record<string, SearchSessionMeta>>;

  error?: string;
};

export function comparedRepository(repository: string | undefined): string | undefined {
  const trimmed = repository?.trim().toLowerCase();

  return trimmed ? trimmed : undefined;
}

export function filtersApplied(
  query: Pick<SearchQuery, "repository" | "publicOnly">,
  answer: Pick<SearchQueryAnswer, "applied">,
): boolean {
  const wanted = comparedRepository(query.repository);
  const applied = answer.applied;

  if (wanted !== undefined || query.publicOnly === true) {
    if (applied === undefined) return false;

    if (wanted !== undefined && applied.repository !== wanted) return false;

    if (query.publicOnly === true && applied.publicOnly !== true) return false;
  }

  return true;
}

export type SearchParts = {
                                                                      
  session: string;

  seqs: readonly number[];
};

export type SearchPartText = {
                                                                                               
  seq: number;
                                                                    
  text: string;
};

export type SearchPartsAnswer = {
                                                                                                 
  parts: readonly SearchPartText[];

  partial?: true;

  error?: string;
};

export type SearchForget = {
                                                 
  session: string;
};

export type SearchForgetAnswer = {
                                                                       
  removed: number;
};

export type SearchStatsAnswer = {
                                                                                         
  schemaVersion: number;
                                                
  sessions: number;
                      
  rows: number;
                                           
  textBytes: number;
};

const PartRole = Schema.Literals(["user", "assistant", "toolResult", "compaction"]);

const PartKind = Schema.Literals(["text", "toolCall", "toolResult", "summary"]);

export const SearchPushInput = Schema.Struct({
  session: Schema.String,
  after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  repository: Schema.optional(Schema.String.check(Schema.isMinLength(1))),

  repositories: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
      Schema.isMaxLength(MAX_SESSION_REPOSITORIES),
    ),
  ),
  public: Schema.optional(Schema.Boolean),
  parts: Schema.Array(
    Schema.Struct({
      seq: Schema.Int.check(Schema.isGreaterThan(0)),
      entry: Schema.Int.check(Schema.isGreaterThan(0)),
      role: PartRole,
      kind: PartKind,
      tool: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
      at: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      text: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),
});

export const SearchQueryInput = Schema.Struct({
  match: Schema.String,
  session: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  roles: Schema.optional(Schema.Array(Schema.Literals(SEARCH_ROLES))),
  since: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  publicOnly: Schema.optional(Schema.Boolean),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_QUERY_HITS })),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
});

export const SearchForgetInput = Schema.Struct({ session: Schema.String });

export const SearchPartsInput = Schema.Struct({
  session: Schema.String,
  seqs: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(
    Schema.isMaxLength(MAX_PARTS_LOOKUPS),
  ),
});

export const SearchPushAnswerSchema = Schema.Struct({
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stored: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  error: Schema.optional(Schema.String),
});

export const SearchHitSchema = Schema.Struct({
  session: Schema.String,
  seq: Schema.Int.check(Schema.isGreaterThan(0)),
  entry: Schema.Int,
  role: Schema.Literals(["user", "assistant", "toolCall", "toolResult", "compaction"]),
  tool: Schema.optional(Schema.String),
  time: Schema.optional(Schema.Number),
  snippet: Schema.String,
  rank: Schema.Number,
});

export const SearchQueryAnswerSchema = Schema.Struct({
  hits: Schema.Array(SearchHitSchema),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  partial: Schema.optional(Schema.Literal(true)),
  quoted: Schema.optional(Schema.Literal(true)),

  applied: Schema.optional(
    Schema.Struct({
      repository: Schema.optional(Schema.String),
      publicOnly: Schema.optional(Schema.Literal(true)),
    }),
  ),
                                                                                                 
  sessions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ repositories: Schema.Array(Schema.String.check(Schema.isMinLength(1))) }),
    ),
  ),
  error: Schema.optional(Schema.String),
});

export const SearchPartTextSchema = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  text: Schema.String.check(Schema.isMinLength(1)),
});

export const SearchPartsAnswerSchema = Schema.Struct({
  parts: Schema.Array(SearchPartTextSchema),
  partial: Schema.optional(Schema.Literal(true)),
  error: Schema.optional(Schema.String),
});

export const SearchForgetAnswerSchema = Schema.Struct({
  removed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const SearchStatsAnswerSchema = Schema.Struct({
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  sessions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  textBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

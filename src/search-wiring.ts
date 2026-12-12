import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { redact } from "./diagnostics";
import { searchShardName } from "./search-assignment";
import {
  MAX_PARTS_LOOKUPS,
  MAX_QUERY_HITS,
  SearchPartsAnswerSchema,
  SearchQueryAnswerSchema,
  comparedRepository,
  filtersApplied,
  type SearchAppliedFilters,
  type SearchHit,
  type SearchParts,
  type SearchPartsAnswer,
  type SearchQuery,
  type SearchQueryAnswer,
  type SearchSessionMeta,
} from "./search-shard";
import type { Visibility } from "./repository-privacy";
import { canonicalSessionId } from "./session-id";
import type { SavedSession } from "./session-contracts";
import type { HomedSearchFilter, HomedSearchHit, HomedSearchSource } from "./self-query";
import { SNIPPET_WITHHELD } from "./transcript-index";

export const SEARCH_RPC_DEADLINE_MS = 4_000;

export const PARTS_READS_PER_QUERY = 8;

export type SearchObjectAnswer = SearchQueryAnswer | SearchPartsAnswer;

export type SearchObject = {
  query?: ((value: SearchQuery) => Promise<SearchObjectAnswer>) | undefined;
  parts?: ((value: SearchParts) => Promise<SearchObjectAnswer>) | undefined;
};

export type HomedSearchObjects = {
                                                                                           
  count: number;
                                                                                         
  object: (name: string) => SearchObject | undefined;
                                                                                               
  row: (id: string) => SavedSession | undefined;
                                                                         
  secrets: () => Promise<readonly string[]>;

  visibilities: (names: readonly string[]) => Promise<Readonly<Record<string, Visibility>>>;
};

type Candidate = {
                                                                             
  shard: string;
                                                                         
  session: string;
  hit: SearchHit;
};

type Page = {
  hits: readonly SearchHit[];
  total: number;
  partial: boolean;
  applied?: SearchAppliedFilters;
  sessions?: Readonly<Record<string, SearchSessionMeta>>;
};

export async function searchHomed(
  objects: HomedSearchObjects,
  filter: HomedSearchFilter,
): Promise<readonly HomedSearchSource[]> {
  const repository = comparedRepository(filter.repository);
  const publicOnly = filter.publicOnly === true;
  const count = Number.isSafeInteger(objects.count) ? Math.max(0, objects.count) : 0;
  const names = Array.from({ length: count }, (_, index) => searchShardName(index + 1));

  const pages = await Promise.all(names.map((name) => ask(objects, name, filter)));

  const publicSessions = publicOnly ? await publicNow(objects, pages) : undefined;

  const dropped = pages.map(() => 0);

  const lists: Candidate[][] = pages.map((page, index) => {
    const shard = names[index]!;

    if (page === undefined) return [];

    if (publicOnly && !filtersApplied({ publicOnly: true }, page)) return [];

    return page.hits.flatMap((hit) => {
      const session = canonicalSessionId(hit.session);
      const row = objects.row(session);

      const keep =
        row !== undefined &&
        (publicSessions === undefined || publicSessions.has(session)) &&

        (repository === undefined || comparedRepository(row.repository) === repository);

      if (!keep) {
        dropped[index] = (dropped[index] ?? 0) + 1;

        return [];
      }

      return [{ shard, session, hit }];
    });
  });

  const snippets = await checkedSnippets(objects, lists);

  return pages.map((page, index) => {
    if (page === undefined) return { hits: [], total: 0, partial: true as const };

    if (publicOnly && !filtersApplied({ publicOnly: true }, page))
      return { hits: [], total: 0, partial: true as const };

    const shard = names[index]!;

    const hits = lists[index]!.map(({ session, hit }): HomedSearchHit => {
      const key = partKey(shard, session, hit.seq);

      return {
        session,
        seq: hit.seq,
        entry: hit.entry,
        role: hit.role,
        ...(hit.tool !== undefined && { tool: hit.tool }),
        ...(hit.time !== undefined && { time: hit.time }),
        snippet: snippets.get(key) ?? SNIPPET_WITHHELD,
      };
    });

    const applied = {
      ...(publicOnly &&
        filtersApplied({ publicOnly: true }, page) && { publicOnly: true as const }),
    };

    const trimmed = (dropped[index] ?? 0) > 0;

    return {
      hits,
      total: page.total,
      ...((page.partial || trimmed) && { partial: true as const }),
      ...(Object.keys(applied).length > 0 && { applied }),
    };
  });
}

async function ask(
  objects: HomedSearchObjects,
  name: string,
  filter: HomedSearchFilter,
): Promise<Page | undefined> {
  const request: SearchQuery = {
    match: filter.query,
    ...(filter.session !== undefined && { session: filter.session }),

    ...(filter.publicOnly === true && { publicOnly: true }),
    ...(filter.since !== undefined && { since: filter.since }),
    ...(filter.until !== undefined && { until: filter.until }),
    roles: [...filter.roles],

    limit: Math.max(1, Math.min(filter.depth, MAX_QUERY_HITS)),
    offset: 0,
  };

  let raw: SearchObjectAnswer | undefined;

  try {
    raw = await within(
      objects.object(name)?.query?.(request) ?? Promise.resolve(undefined),
      SEARCH_RPC_DEADLINE_MS,
    );
  } catch {
    return undefined;
  }

  if (raw === undefined) return undefined;

  const answer = Option.getOrUndefined(Schema.decodeUnknownOption(SearchQueryAnswerSchema)(raw));

  if (answer === undefined) return undefined;

  if (answer.error !== undefined) return { hits: [], total: 0, partial: true };

  return {
    hits: answer.hits,
    total: answer.total,
    partial: answer.partial === true,
    ...(answer.applied !== undefined && { applied: answer.applied }),
    ...(answer.sessions !== undefined && { sessions: answer.sessions }),
  };
}

async function publicNow(
  objects: HomedSearchObjects,
  pages: readonly (Page | undefined)[],
): Promise<Set<string>> {
                                                                   
  const echoed = new Map<string, readonly string[]>();

  for (const page of pages)
    for (const [id, meta] of Object.entries(page?.sessions ?? {}))
      echoed.set(canonicalSessionId(id), meta.repositories);

  const wanted = new Set<string>();

  for (const [session, names] of echoed) {
    for (const name of names) wanted.add(name);

    const own = objects.row(session)?.repository;

    if (own) wanted.add(own);
  }

  const visibility = await objects.visibilities([...wanted]).catch(() => ({}));
  const allowed = new Set<string>();

  for (const [session, names] of echoed) {
    const own = objects.row(session)?.repository;

    if (own === undefined || own.trim() === "") continue;

    if (!names.length) continue;

    if (!everyNamePublic(visibility, [own, ...names])) continue;

    allowed.add(session);
  }

  return allowed;
}

function everyNamePublic(
  visibility: Readonly<Record<string, Visibility>>,
  names: readonly string[],
): boolean {
  return names.every((name) => visibility[name] === "public");
}

async function checkedSnippets(
  objects: HomedSearchObjects,
  lists: readonly (readonly Candidate[])[],
): Promise<Map<string, string>> {
  const snippet = new Map<string, string>();
  const priority = roundRobin(lists);

  if (!priority.length) return snippet;

  const wanted = new Map<string, { shard: string; session: string; seqs: number[] }>();

  for (const { shard, session, hit } of priority) {
    const group = `${shard}\u0000${session}`;
    const entry = wanted.get(group) ?? { shard, session, seqs: [] };

    if (!entry.seqs.includes(hit.seq)) entry.seqs.push(hit.seq);
    wanted.set(group, entry);
  }

  const calls = [...wanted.values()].flatMap(({ shard, session, seqs }) => {
    const chunks: { shard: string; session: string; seqs: number[] }[] = [];

    for (let start = 0; start < seqs.length; start += MAX_PARTS_LOOKUPS)
      chunks.push({ shard, session, seqs: seqs.slice(start, start + MAX_PARTS_LOOKUPS) });

    return chunks;
  });

  const reads = calls.slice(0, PARTS_READS_PER_QUERY);

  const [secrets, answers] = await Promise.all([
    objects.secrets().catch(() => undefined),
    Promise.all(reads.map((read) => readParts(objects, read.shard, read.session, read.seqs))),
  ]);

  if (secrets === undefined) return snippet;

  const text = new Map<string, string>();

  answers.forEach((parts, index) => {
    const { shard, session } = reads[index]!;

    for (const part of parts) text.set(partKey(shard, session, part.seq), part.text);
  });

  for (const { shard, session, hit } of priority) {
    const whole = text.get(partKey(shard, session, hit.seq));

    if (whole === undefined) continue;

    if (redact(whole, secrets) !== whole) continue;

    snippet.set(partKey(shard, session, hit.seq), hit.snippet);
  }

  return snippet;
}

function partKey(shard: string, session: string, seq: number): string {
  return `${shard}\u0000${session}\u0000${seq}`;
}

async function readParts(
  objects: HomedSearchObjects,
  shard: string,
  session: string,
  seqs: readonly number[],
): Promise<readonly { seq: number; text: string }[]> {

  let raw: SearchObjectAnswer | undefined;

  try {
    raw = await within(
      objects.object(shard)?.parts?.({ session, seqs: [...seqs] }) ?? Promise.resolve(undefined),
      SEARCH_RPC_DEADLINE_MS,
    );
  } catch {
    return [];
  }

  if (raw === undefined) return [];

  const answer = Option.getOrUndefined(Schema.decodeUnknownOption(SearchPartsAnswerSchema)(raw));

  if (answer === undefined || answer.error !== undefined) return [];

  return answer.parts;
}

function roundRobin(lists: readonly (readonly Candidate[])[]): Candidate[] {
  const ordered: Candidate[] = [];
  const deepest = lists.reduce((most, list) => Math.max(most, list.length), 0);

  for (let position = 0; position < deepest; position += 1)
    for (const list of lists) {
      const candidate = list[position];

      if (candidate !== undefined) ordered.push(candidate);
    }

  return ordered;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`a search object did not answer within ${ms} ms`)),
      ms,
    );
  });

  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

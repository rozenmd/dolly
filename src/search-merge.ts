import { MAX_QUERY_HITS } from "./search-shard";

/**
 * Merging one query's ranked pages, one per index, into a single ranked list: the fusion policy
 * `search_sessions` (self-query.ts) applies when it answers from the control-plane `owner` object's
 * transcript index and from the numbered transcript-search objects that hold sessions living in
 * their own object (search-shard.ts).
 *
 * Why by RANK POSITION, never by score: each index scores with its own statistics. bm25 counts a
 * corpus's document frequencies and average document length, so the same rows split over two
 * objects score differently from the same rows in one, and the numbers are not comparable at all —
 * one source's worst hit can carry a better (more negative) bm25 than another's best. Reciprocal
 * rank fusion throws the scores away and uses only the place each index put a hit in its own page:
 *
 *   score(hit) = Σ over the lists holding it of 1 / (RRF_K + rank)
 *
 * with rank 1 for a list's first hit. Two lists' first hits therefore score the same and interleave,
 * instead of one index's absolute scores taking every place. 60 is the constant the fusion this is
 * copied from uses (Cormack, Clarke and Büttcher, 2009): large enough that a single list's ordering
 * matters less than a hit appearing in several lists, small enough that it still counts.
 *
 * Ties are broken so the order is total and stable: the control-plane index first (it is always
 * list 0), then the sources in the order they were asked, then the newer hit. A hit has one
 * position in one list, so two hits tie on score only by holding the same rank in different lists,
 * and the last comparison is there to make the order total rather than to decide anything real.
 *
 * Nothing here reads storage, redacts anything or knows what a hit is about: the lists arrive
 * already authorised, masked and filtered, and this only decides their order.
 */

/** The rank-fusion constant: see the note above. */
export const RRF_K = 60;

/**
 * The deepest merged page, in ranked hits: the cap one transcript-search object's `query` puts on
 * `limit + offset` (MAX_QUERY_HITS). Every source is asked for at most this many ranked hits, so a
 * page past it would rank hits no source ever returned; `search_sessions` answers from this
 * object's own index there instead, and says so.
 */
export const MERGE_DEPTH = MAX_QUERY_HITS;

/**
 * Fuse ranked lists into one, best first, by reciprocal rank fusion over their positions.
 *
 * `lists[0]` is the control-plane index and the rest are search objects in the order they were
 * asked. `timeOf` is what the last tie-break sorts by: newest first, and a hit with no time as the
 * oldest.
 */
export function fuseByRank<T>(
  lists: readonly (readonly T[])[],
  timeOf: (hit: T) => number | undefined,
): T[] {
  const ranked = lists.flatMap((hits, list) =>
    hits.map((hit, position) => ({
      hit,
      list,
      position,
      score: 1 / (RRF_K + position + 1),
    })),
  );

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.list - b.list ||
      (timeOf(b.hit) ?? 0) - (timeOf(a.hit) ?? 0) ||
      // Only to make the order total: a list holds one hit per position.
      a.position - b.position,
  );

  return ranked.map((entry) => entry.hit);
}

import { MAX_QUERY_HITS } from "./search-shard";

export const RRF_K = 60;

export const MERGE_DEPTH = MAX_QUERY_HITS;

export function fuseByRank<T>(lists: readonly (readonly T[])[]): T[] {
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
                                                                         
      a.position - b.position,
  );

  return ranked.map((entry) => entry.hit);
}

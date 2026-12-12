
import * as Schema from "effect/Schema";
import { isSearchObjectName } from "./search-shard";

export const SEARCH_SHARD_PREFIX = "search-shard:";

export const SEARCH_SHARD_CURRENT_KEY = `${SEARCH_SHARD_PREFIX}current`;

export const SearchShardCurrent = Schema.Struct({
  n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export const SEARCH_SHARD_FIRST = 1;

export function searchShardName(n: number): string {
  return `search-${n}`;
}

export function searchShardNumber(name: string): number | undefined {
  const match = /^search-([1-9][0-9]{0,8})$/.exec(name);

  if (match === null) return undefined;

  // SAFETY: the pattern above matches one group of one or more digits, and `searchShardName` gives
  // back exactly the name it came from, so this is that number.
  const n = Number(match[1]);

  return searchShardName(n) === name ? n : undefined;
}

export function storedSearchShard(value: string | undefined): string | undefined {
  return value !== undefined && isSearchObjectName(value) ? value : undefined;
}

export const SEARCH_SHARD_FULL_BYTES = 1024 * 1024 * 1024;

export const SEARCH_SHARD_CHECK_MS = 10 * 60_000;

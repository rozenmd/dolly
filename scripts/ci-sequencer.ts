import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { URL } from "node:url";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import * as Schema from "effect/Schema";

const timings = new Map(
  Object.entries(
    Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Number))(
      JSON.parse(readFileSync(new URL("../tools/ci/timings.json", import.meta.url), "utf8")),
    ),
  ),
);

/**
 * What a byte of test file costs, in ms, measured across the root suite: a file's own size is the
 * only current evidence about a file the table has no entry for, and `timings.json` is refreshed by
 * hand, so an entry can be far below what a file costs today.
 */
const MS_PER_BYTE = 0.25;

/** Sizes already read, so a file is stat'ed once per run. */
const sizes = new Map<string, number>();

function sizeOf(moduleId: string) {
  const known = sizes.get(moduleId);

  if (known !== undefined) return known;

  let size = 0;

  try {
    size = statSync(moduleId).size;
  } catch {
    size = 0;
  }

  sizes.set(moduleId, size);

  return size;
}

/** Longest recorded test files first, greedily assigned to the lightest shard. */
export class TimingSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard;

    if (!shard) return files;

    const bins: { files: TestSpecification[]; duration: number }[] = Array.from(
      { length: shard.count },
      () => ({
        files: [],
        duration: 0,
      }),
    );

    const path = (file: TestSpecification) =>
      relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");

    // Cold workerd startup/imports dominate tiny files, and a file's byte size is the floor under
    // its recorded duration: an unknown file is sized, and a stale entry cannot make it look free.
    const duration = (file: TestSpecification) =>
      Math.max(timings.get(path(file)) ?? 0, sizeOf(file.moduleId) * MS_PER_BYTE) + 3_000;

    const ordered = [...files].sort(
      (a, b) => duration(b) - duration(a) || path(a).localeCompare(path(b), "en"),
    );

    for (const file of ordered) {
      const bin = bins.toSorted((a, b) => a.duration - b.duration)[0];
      bin.files.push(file);
      bin.duration += duration(file);
    }

    const selected = bins[shard.index - 1];

    console.log(
      `Timing shard ${shard.index}/${shard.count}: ${selected.files.length} files, estimated ${selected.duration}ms`,
    );

    return selected.files;
  }
}

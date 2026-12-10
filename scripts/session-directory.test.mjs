import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * A source guard for the rule the session directory record is written under: `src/session-directory.ts`
 * writes one record per session with a public id, the puts that already make a session exist carry
 * it, and no production code reads it back. test/session-directory.test.ts proves the behaviour
 * (including that corrupting or deleting a record changes nothing); this proves the shape of the
 * code, so a later change that starts reading the record has to change this test and say so.
 *
 * It reads `src/` as text: the record is written by Worker code, which cannot run under `node --test`.
 */

const MODULE = "src/session-directory.ts";

/** The two files allowed to touch the record, and what each is allowed to do with it. */
const WRITERS = {
  // The three writes: a session `owner` starts, the dev seed, and the first facts push.
  "src/agent.ts": { keys: 2, records: 3 },
  // The one put that stores a push, which carries the record on the session's first.
  "src/session-facts.ts": { keys: 1, records: 0 },
};

const sources = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && file !== MODULE);

const read = (file) => readFileSync(file, "utf8");

test("no module but the write paths names the session directory", () => {
  // Nothing outside the write paths may import the module, and nobody may spell the key out: a
  // reader would have to do one of the two.
  assert.deepEqual(
    sources.filter((file) => read(file).includes('"./session-directory"')).sort(),
    Object.keys(WRITERS).sort(),
    "only the write paths use the record; a reader is a change of its own",
  );
  assert.deepEqual(
    sources.filter((file) => read(file).includes("session-dir:")),
    [],
    "the key is built only by sessionDirKey, in src/session-directory.ts",
  );

  // The facts path hands the record to the put, so it imports the type only: it cannot decide what a
  // record says, and it never builds the key itself.
  assert.match(
    read("src/session-facts.ts"),
    /import \{ sessionDirKey, type SessionDirRecord \} from "\.\/session-directory";/,
    "session-facts.ts imports the key helper and the record's type, nothing else",
  );
});

test("every use of the key is inside the put that already happens", () => {
  // A session `owner` starts and the dev seed build the key in agent.ts; the first facts push builds
  // it inside `RemoteFacts.save`. A use anywhere else means a new write path (or a reader).
  for (const [file, uses] of Object.entries(WRITERS)) {
    const source = read(file);

    assert.equal(
      source.match(/sessionDirKey\(/g)?.length ?? 0,
      uses.keys,
      `${file} builds the key at its write sites only`,
    );
    assert.equal(
      source.match(/sessionDirRecord\(/g)?.length ?? 0,
      uses.records,
      `${file} encodes the records its write sites write`,
    );

    // And every use of the key is inside a `storage.put(...)` batch: the storage call that most
    // recently started before it is a put, never a get, a list or a delete. This is what tells a
    // write from a read, which a count alone cannot. It is a textual heuristic, not a proof: it
    // reads the nearest preceding call name, so a read hidden inside a put's own argument, or one
    // built through another helper, would need a person to notice it.
    for (const match of source.matchAll(/sessionDirKey\(/g)) {
      const before = source.slice(0, match.index);
      const put = before.lastIndexOf("storage.put(");

      const read = Math.max(
        before.lastIndexOf("storage.get("),
        before.lastIndexOf("storage.list("),
        before.lastIndexOf("storage.delete("),
      );

      assert.ok(
        put > read,
        `every sessionDirKey use in ${file} is inside a storage.put batch, never a read`,
      );
    }
  }
});

test("the module can only encode: it reads no storage and exports no reader", () => {
  const module = read(MODULE);

  // Its only dependency is the one definition of a session's names. A reader would need the agent's
  // storage or env, and would show up here.
  assert.deepEqual(
    [...module.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]),
    ["./session-id"],
    "the module imports session-id and nothing else",
  );

  // The whole export list: the key prefix, the key helper, the record and its input types, and the
  // encoder. A function that reads the record would have to appear here and fail this assertion.
  assert.deepEqual(
    [...module.matchAll(/^export (?:const|function|type) (\w+)/gm)].map((match) => match[1]).sort(),
    [
      "SESSION_DIR_PREFIX",
      "SessionDirEntry",
      "SessionDirRecord",
      "SessionObjectHome",
      "sessionDirKey",
      "sessionDirRecord",
    ],
    "the module exports a key helper and an encoder, and no way to read a record",
  );
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const MODULE = "src/session-directory.ts";

const WRITERS = {
                                                                                        
  "src/agent.ts": { keys: 2, records: 3 },
                                                                                     
  "src/session-facts.ts": { keys: 1, records: 0 },
};

const sources = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && file !== MODULE);

const read = (file) => readFileSync(file, "utf8");

test("no module but the write paths names the session directory", () => {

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

  assert.match(
    read("src/session-facts.ts"),
    /import \{ sessionDirKey, type SessionDirRecord \} from "\.\/session-directory";/,
    "session-facts.ts imports the key helper and the record's type, nothing else",
  );
});

test("every use of the key is inside the put that already happens", () => {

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

  assert.deepEqual(
    [...module.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]),
    ["./session-id"],
    "the module imports session-id and nothing else",
  );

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

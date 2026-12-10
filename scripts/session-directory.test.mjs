import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * A source guard for the rule the session directory record is written under: `src/session-directory.ts`
 * writes one record per session with a public id, the three puts that already make a session exist
 * carry it, and no production code reads it back. test/session-directory.test.ts proves the
 * behaviour (including that corrupting or deleting a record changes nothing); this proves the shape
 * of the code, so a later change that starts reading the record has to change this test and say so.
 *
 * It reads `src/` as text: the record is written by Worker code, which cannot run under `node --test`.
 */

const MODULE = "src/session-directory.ts";

const source = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && file !== MODULE);

const read = (file) => readFileSync(file, "utf8");

test("no module but the write sites names the session directory", () => {
  // Nothing outside the write sites may import the module, and nobody may spell the key out: a
  // reader would have to do one of the two.
  assert.deepEqual(
    source.filter((file) => read(file).includes('"./session-directory"')),
    ["src/agent.ts"],
    "only src/agent.ts writes a session directory record; a reader is a change of its own",
  );
  assert.deepEqual(
    source.filter((file) => read(file).includes("session-dir:")),
    [],
    "the key is built only by sessionDirKey, in src/session-directory.ts",
  );
});

test("owner writes one record at each of the three creates, and flags the chief once", () => {
  const agent = read("src/agent.ts");

  assert.deepEqual(
    agent
      .match(/import \{([^}]+)\} from "\.\/session-directory";/)?.[1]
      .split(",")
      .map((name) => name.trim())
      .sort(),
    ["sessionDirKey", "sessionDirRecord", "type SessionDirRecord"],
    "the only import is the key helper, the encoder and the record's type, never a reader",
  );

  // startSession (a web-app session, including an orchestrator), devSeed and createRemoteChild: the
  // three puts that already make a session exist. The fourth site is `ensureChief`, which adds the
  // chief of staff's flag in the put that appoints it. A fifth means a new write path (or a
  // reader), which this change does not have.
  assert.equal(
    agent.match(/sessionDirKey\(/g)?.length,
    4,
    "four write sites build the key, each for a put that already happens",
  );
  assert.equal(
    agent.match(/sessionDirRecord\(/g)?.length,
    4,
    "four write sites encode a record: three creates and the chief's appointment",
  );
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

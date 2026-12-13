import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSync } from "vite";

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

    const { program, errors } = parseSync(file, source);
    assert.deepEqual(errors, []);
    const parents = new Map();
    const keys = [];

    function visit(node, parent) {
      if (!node?.type) return;
      parents.set(node, parent);

      if (node.type === "CallExpression" && node.callee.name === "sessionDirKey") keys.push(node);

      for (const child of Object.values(node)) {
        if (Array.isArray(child)) for (const element of child) visit(element, node);
        else visit(child, node);
      }
    }

    visit(program);
    assert.equal(keys.length, uses.keys);

    for (const key of keys) {
      const property = parents.get(key);
      let batch = parents.get(property);

      while (batch?.type === "ObjectExpression") {
        let value = batch;
        let parent = parents.get(value);

        while (
          parent?.type === "ParenthesizedExpression" ||
          (parent?.type === "LogicalExpression" &&
            parent.operator === "&&" &&
            parent.right === value)
        ) {
          value = parent;
          parent = parents.get(value);
        }

        if (parent?.type !== "SpreadElement") break;
        batch = parents.get(parent);
      }

      const put = parents.get(batch);
      assert.ok(
        property?.type === "Property" &&
          property.computed &&
          property.key === key &&
          batch?.type === "ObjectExpression" &&
          put?.type === "CallExpression" &&
          put.callee.type === "MemberExpression" &&
          put.callee.property.name === "put" &&
          put.callee.object.type === "MemberExpression" &&
          put.callee.object.property.name === "storage" &&
          put.arguments[0] === batch,
        `every sessionDirKey use in ${file} is a key in a storage.put batch, never a read`,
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

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

function sources(dir = "src") {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

test("a session's workspace name and its address are asked for separately", () => {
  const agent = readFileSync("src/agent.ts", "utf8");

  assert.match(agent, /private workspaceNameOf\(/);
  assert.match(agent, /private addressOf\(/);

  const callers = sources().filter((file) => readFileSync(file, "utf8").includes("publicIdFor"));

  assert.deepEqual(
    callers,
    [],
    "`publicIdFor` answered a name and an address at once: ask `workspaceNameOf` for a sandbox, a branch or a shared checkout, and `addressOf` for what another session or `owner` reaches it by",
  );
});

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** Every TypeScript source under `dir`, as paths relative to the repository root. */
function sources(dir = "src") {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * A session has two names outside its own object, and `agent.ts` asks for them separately: the
 * workspace name its sandboxes, branches and shared checkouts are named by (`workspaceNameOf`), and
 * the address another session or `owner` reaches it by (`addressOf`). One function used to answer
 * both, so giving a session hosted in `owner` an address of its own would have renamed every sandbox
 * and branch; this guard keeps a new caller from taking one name for both questions again.
 */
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

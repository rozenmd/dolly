import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";

/**
 * The owner-reply entry points' caller rule, checked as source text.
 *
 * Durable Object RPC carries no caller identity, so a project object cannot tell the signed-in
 * HTTP handler from a session object that calls it directly. The rule of this codebase is then
 * that NO path a model can drive reaches those methods: `ownerReply`, `ownerUpdateIssue` and
 * `ownerReplyRetry` are the signed-in tracker routes' own writes (`src/projects-routes.ts`, behind
 * the app's sign-in and same-origin checks), which set the author themselves and never take one
 * from a request body. This file is the cheap static complement of the real-path test that the
 * `issues` tool writes no outbox row (`test/project-reply.test.ts`).
 *
 * This is a REVIEW TRIPWIRE, not a guarantee of provenance. The project object cannot tell its
 * callers apart (a direct RPC spelling `author: "owner"` is indistinguishable from the route; that
 * residual is pinned truthfully in `test/project-reply.test.ts`). What the real-path test proves is
 * narrower and exact: the `issues` tool cannot create a deliverable reply.
 *
 * Its known gaps, stated so nobody reads more into a pass than it is: `src/projects.ts` is exempt
 * as a whole (it DEFINES the writers, and other methods there legitimately name them); dynamic
 * property access is only partly caught — a bracket form with a string literal is (the bare-string
 * test below), a variable method name is not; and a helper that a non-`/api` route reuses is not
 * distinguished from the route itself. The bare-string test also catches the three names quoted
 * anywhere outside the two allowed files, which is the bracket-call form.
 *
 * It also classifies the ONE cross-object call this feature adds, `trackerReply`: it is made by a
 * PROJECT object (`src/projects.ts`'s alarm), not by a session object, so it belongs in neither
 * list of `scripts/session-identity.test.mjs` (which inventories session-object → `owner` calls).
 * Its argument is identifiers only — the project object's name, an issue number and a comment id —
 * and `owner` trusts none of them: the recipient comes from the tracker directory and the text from
 * the project object's pending outbox row.
 */

const SRC = new URL("../src/", import.meta.url);

/** Every `.ts` file under src/, relative to it. */
async function sourceFiles(directory = SRC, prefix = "") {
  const files = [];

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      files.push(
        ...(await sourceFiles(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`)),
      );
      continue;
    }

    if (entry.name.endsWith(".ts")) files.push(`${prefix}${entry.name}`);
  }

  return files;
}

const sources = new Map(
  await Promise.all(
    (await sourceFiles()).map(async (path) => [path, await readFile(new URL(path, SRC), "utf8")]),
  ),
);

const count = (text, pattern) => [...text.matchAll(pattern)].length;

test("the three outbox writers are called only from the signed-in tracker routes", () => {
  const writers = [/\bownerReply\s*\(/g, /\bownerUpdateIssue\s*\(/g, /\bownerReplyRetry\s*\(/g];

  for (const [path, text] of sources) {
    for (const pattern of writers) {
      const calls = count(text, pattern);

      if (path === "projects-routes.ts") {
        assert.equal(calls, 1, `${path} calls each outbox writer exactly once (${pattern})`);
        continue;
      }

      // src/projects.ts DEFINES them (`async ownerReply(`); a definition is not a call.
      if (path === "projects.ts") continue;

      assert.equal(calls, 0, `${path} must not call ${pattern}`);
    }
  }
});

test("the agent and the issues tool never reference the outbox writers", () => {
  for (const path of ["agent.ts", "issues-tool.ts"]) {
    const text = sources.get(path);

    assert.ok(text, `${path} exists`);

    for (const name of ["ownerReply", "ownerUpdateIssue", "ownerReplyRetry"])
      assert.equal(
        new RegExp(`\\b${name}\\b`).test(text),
        false,
        `${path} must not reference ${name}`,
      );
  }

  // The claim/settle RPCs `owner` does need are different names entirely.
  assert.equal(/\bownerReplyClaim\b/.test(sources.get("agent.ts") ?? ""), true);
});

test("trackerReply is a project object's identifiers-only call", () => {
  for (const [path, text] of sources) {
    const calls = count(text, /\.trackerReply\s*\(/g);

    if (path === "projects.ts") {
      // One call; a doc comment also spells `.trackerReply(` so count the alarm's exact call.
      assert.equal(
        count(text, /await this\.env\.AGENT\.getByName\("owner"\)\.trackerReply\(/g),
        1,
        "only the project object's alarm asks owner to deliver",
      );

      const at = text.indexOf('getByName("owner").trackerReply(');
      const argument = text.slice(at, text.indexOf("})", at) + 2);

      for (const field of ["project", "issue", "comment"])
        assert.match(argument, new RegExp(`\\b${field}:`), `trackerReply passes ${field}`);

      for (const forbidden of ["content:", "body:", "session:", "title:", "text:"])
        assert.equal(
          argument.includes(forbidden),
          false,
          `trackerReply must not pass ${forbidden} (the tracker supplies it)`,
        );

      continue;
    }

    assert.equal(calls, 0, `${path} must not call trackerReply`);
  }

  // The method is declared once, owner-only, and its input schema has no recipient or text field.
  const agent = sources.get("agent.ts");

  assert.ok(agent);
  assert.equal(count(agent, /async trackerReply\s*\(/g), 1);
  assert.match(agent, /this\.ownerOnly\(\);/);

  const schema = agent.slice(
    agent.indexOf("const TrackerReplyInput = Schema.Struct({"),
    agent.indexOf("});", agent.indexOf("const TrackerReplyInput = Schema.Struct({")) + 3,
  );

  assert.match(schema, /project: Schema\.String/);
  assert.match(schema, /issue: Schema\.Int/);
  assert.match(schema, /comment: Schema\.Int/);

  for (const forbidden of ["content", "body", "title", "session", "recipient", "text"])
    assert.equal(
      new RegExp(`\\b${forbidden}\\b`).test(schema),
      false,
      `TrackerReplyInput must not accept ${forbidden}`,
    );
});

test("the outbox writers' names are not quoted outside the routes and their definition", () => {
  // The bracket-call form (`object["ownerReply"](...)`) names no call site the regexes above see,
  // so the bare strings themselves are flagged wherever they appear outside the two allowed files.
  const names = ["ownerReply", "ownerUpdateIssue", "ownerReplyRetry"];

  for (const [path, text] of sources) {
    if (path === "projects-routes.ts" || path === "projects.ts") continue;

    for (const name of names)
      assert.equal(
        text.includes(`"${name}"`) || text.includes(`'${name}'`) || text.includes(`\`${name}\``),
        false,
        `${path} must not quote the outbox writer \`${name}\``,
      );
  }
});

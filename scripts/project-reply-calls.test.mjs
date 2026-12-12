import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";

const SRC = new URL("../src/", import.meta.url);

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

  assert.equal(/\bownerReplyClaim\b/.test(sources.get("agent.ts") ?? ""), true);
});

test("trackerReply is a project object's identifiers-only call", () => {
  for (const [path, text] of sources) {
    const calls = count(text, /\.trackerReply\s*\(/g);

    if (path === "projects.ts") {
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

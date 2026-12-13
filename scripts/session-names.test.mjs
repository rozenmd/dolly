import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseSync, transformWithOxc } from "vite";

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

test("an adopted conversation routes by its public address and others by local ID", async () => {
  const path = "src/agent.ts";
  const source = readFileSync(path, "utf8");
  const { program, errors } = parseSync(path, source);
  assert.deepEqual(errors, []);
  const agent = program.body.find((node) => node.declaration?.id?.name === "Agent")?.declaration;
  assert.equal(agent?.type, "ClassDeclaration");

  const methods = ["workspaceNameOf", "addressOf"].map((name) => {
    const method = agent.body.body.find(
      (node) => node.type === "MethodDefinition" && node.key.name === name,
    );

    assert.ok(method, name);

    return source.slice(method.start, method.end);
  });

  const { code } = await transformWithOxc(`const Routing = class { ${methods.join("\n")} };`, path);
  const routing = runInNewContext(`${code}\nnew Routing()`);
  routing.adopted = { conversation: "local-42", publicId: "public-42" };

  assert.equal(routing.addressOf("local-42"), "public-42");
  assert.equal(routing.addressOf("local-99"), "local-99");
});

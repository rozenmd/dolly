import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";
import { exportAccessSettings, readAccessSettings } from "./access-settings.ts";

const directories = [];

const settings = {
  ACCESS_AUD: "a".repeat(64),
  ACCESS_TEAM_DOMAIN: "dolly.cloudflareaccess.com",
  hostname: "dolly.example.workers.dev",
  PR_SCREENSHOTS_URL: "https://public-example.r2.dev",
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "dolly-access-"));
  directories.push(directory);

  return {
    output: pathToFileURL(join(directory, "output.json")),
    target: pathToFileURL(join(directory, "access.generated.json")),
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

test("missing settings keep an unconfigured deployment fail-closed", () => {
  assert.deepEqual(readAccessSettings(fixture().target, {}), {
    ACCESS_AUD: "",
    ACCESS_TEAM_DOMAIN: "",
    PR_SCREENSHOTS_URL: "",
  });
});

test("exports resolved Alchemy output for the Worker without unrelated fields", () => {
  const { output, target } = fixture();
  writeFileSync(output, JSON.stringify({ ...settings, clientSecret: "never-export-me" }));
  assert.deepEqual(exportAccessSettings(output, target), settings);
  assert.deepEqual(readAccessSettings(target), settings);
  assert.equal(readFileSync(target, "utf8").includes("never-export-me"), false);
});

test("missing or invalid stack output never replaces existing settings", () => {
  const { output, target } = fixture();
  writeFileSync(target, JSON.stringify(settings));
  assert.throws(() => exportAccessSettings(output, target));

  for (const invalid of [
    "not JSON",
    JSON.stringify({ ...settings, ACCESS_AUD: "" }),
    JSON.stringify({ ...settings, ACCESS_TEAM_DOMAIN: "https://dolly.cloudflareaccess.com" }),
    JSON.stringify({ ...settings, hostname: "*.workers.dev" }),
    JSON.stringify({ ...settings, PR_SCREENSHOTS_URL: "http://public-example.r2.dev" }),
    JSON.stringify({ ACCESS_AUD: { expression: "unresolved" } }),
  ]) {
    writeFileSync(output, invalid);
    assert.throws(() => exportAccessSettings(output, target));
    assert.deepEqual(readAccessSettings(target), settings);
  }
});

test("malformed generated configuration fails rather than silently disabling Access", () => {
  const { target } = fixture();
  writeFileSync(target, "{}");
  assert.throws(() => readAccessSettings(target));
});

test("build variables configure Access when the generated file is absent", () => {
  const { ACCESS_AUD, ACCESS_TEAM_DOMAIN, PR_SCREENSHOTS_URL } = settings;
  const env = { ACCESS_AUD, ACCESS_TEAM_DOMAIN, PR_SCREENSHOTS_URL, WORKERS_CI: "1" };
  assert.deepEqual(readAccessSettings(fixture().target, env), {
    ACCESS_AUD,
    ACCESS_TEAM_DOMAIN,
    PR_SCREENSHOTS_URL,
  });
});

test("a Workers Builds deploy without Access variables fails", () => {
  assert.throws(() => readAccessSettings(fixture().target, { WORKERS_CI: "1" }));
  assert.throws(() =>
    readAccessSettings(fixture().target, { ACCESS_AUD: "a".repeat(64), ACCESS_TEAM_DOMAIN: "" }),
  );
});

test("the generated file wins over build variables", () => {
  const { target } = fixture();
  writeFileSync(target, JSON.stringify(settings));
  assert.deepEqual(readAccessSettings(target, { WORKERS_CI: "1" }), settings);
});

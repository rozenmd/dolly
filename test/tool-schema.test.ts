import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { Harness } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { GitHubRequest } from "../src/github-contracts";
import { toolParameters } from "../src/tool-schema";

const json = Schema.decodeUnknownSync(Schema.Json);

function* patterns(value: Schema.Json, path = "$"): Generator<{ path: string; pattern: string }> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* patterns(item, `${path}[${index}]`);
  } else if (Schema.is(Schema.JsonObject)(value)) {
    for (const [key, item] of Object.entries(value)) {
      const next = `${path}[${JSON.stringify(key)}]`;

      if (key === "pattern" && Schema.is(Schema.String)(item)) yield { path: next, pattern: item };
      else yield* patterns(item, next);
    }
  }
}

function compilesWithUnicodeSets(pattern: string) {
  try {
    new RegExp(pattern, "v");

    return true;
  } catch {
    return false;
  }
}

function unicodeSyntax(pattern: string): string | undefined {
  let inClass = false;

  for (const [token] of pattern.matchAll(/\\(?:[pPuq]\{|.)|\[|\]|&&|--/gs)) {
    if (token === "\\p{" || token === "\\P{" || token === "\\u{" || token === "\\q{") return token;

    if (inClass && (token === "[" || token === "&&" || token === "--")) {
      if (compilesWithUnicodeSets(pattern)) return token;
    }

    if (token === "[") inClass = true;
    else if (token === "]") inClass = false;
  }
}

it("registers only portable JSON Schema patterns in every Dolly model tool", async () => {
  await abortAllDurableObjects();
  const open = vi.spyOn(Harness, "open");

  try {
    await runInDurableObject(env.AGENT.getByName("owner"), () => {});
    const tools = open.mock.lastCall?.[1].registry.snapshot().tools() ?? [];
    expect(tools.map(({ tool }) => tool.name)).toContain("github");

    for (const { tool } of tools) {
      for (const { path, pattern } of patterns(json(tool.parameters))) {
        const location = `${tool.name} parameters ${path}: ${JSON.stringify(pattern)}`;
        expect.soft(() => new RegExp(pattern), location).not.toThrow();
        expect.soft(unicodeSyntax(pattern), location).toBeUndefined();
      }
    }
  } finally {
    open.mockRestore();
    await abortAllDurableObjects();
  }
});

it.each([
  { mode: "Unicode", flags: "u" },
  { mode: "flagless", flags: "" },
])("preserves the old GitHub path behavior in $mode mode", ({ flags }) => {
  const old = /^(?!\/)(?!.*\/\/)(?!.*(?:^|\/)\.\.?($|\/))(?!.*\/$)[^\p{Cc}\\]+$/u;

  const paths = [...patterns(json(toolParameters(GitHubRequest)))].filter(({ path }) =>
    path.includes('["properties"]["path"]'),
  );

  expect(paths.length).toBeGreaterThan(0);

  const cases = [
    "",
    "/src/a.ts",
    "src//a.ts",
    "src/",
    ".",
    "..",
    "./a",
    "../a",
    "a/./b",
    "a/../b",
    "a/.",
    "a/..",
    "src\\a.ts",
    "src/a.ts",
    ".github/workflows/x.yml",
    "a/.hidden",
  ];

  for (const codePoint of [...Array.from({ length: 256 }, (_, i) => i), 0x2028, 0xfeff, 0x1f600]) {
    const char = String.fromCodePoint(codePoint);
    cases.push(char, `src/a${char}b.ts`, `src/a.ts${char}`);
  }

  for (const { path, pattern } of paths) {
    const current = new RegExp(pattern, flags);

    for (const input of cases) {
      const codePoints = Array.from(input, (char) => char.codePointAt(0)!.toString(16));
      expect(
        current.test(input),
        `${path}: ${JSON.stringify(input)} [${codePoints.join(" ")}]`,
      ).toBe(old.test(input));
    }
  }
});

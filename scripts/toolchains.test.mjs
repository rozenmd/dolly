import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const container = fileURLToPath(new URL("../container", import.meta.url));

/** What container/toolchains.py detects in a checkout holding `files`. */
const detect = (t, files) => {
  const root = mkdtempSync(join(tmpdir(), "dolly-toolchains-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);

  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      `import json, sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
import toolchains
found, unsupported = toolchains.declared(Path(sys.argv[2]))
print(json.dumps({"found": [[d.tool, d.spec, d.source] for d in found], "unsupported": unsupported}))`,
      container,
      root,
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);

  return JSON.parse(result.stdout);
};

test("declares nothing for a repository without toolchain files", (t) => {
  assert.deepEqual(detect(t, { "README.md": "# fixture\n" }), { found: [], unsupported: [] });
});

test("reads Go from go.mod, preferring its toolchain line", (t) => {
  assert.deepEqual(detect(t, { "go.mod": "module x\n\ngo 1.22\n\ntoolchain go1.23.4\n" }).found, [
    ["go", "1.23.4", "go.mod toolchain"],
  ]);
  assert.deepEqual(detect(t, { "go.mod": "module x\n\ngo 1.22.0\n" }).found, [
    ["go", "1.22.0", "go.mod go"],
  ]);
});

test("reads required_version only from top-level terraform blocks", (t) => {
  const main = `# required_version = "0.1"
locals {
  required_version = "1.5.7"
}

terraform {
  /* required_version = "0.2" */
  required_version = "~> 1.9.0" # pinned
  backend "s3" {
    required_version = "9"
  }
}

variable "required_version" {
  default = "8"
}
`;

  assert.deepEqual(detect(t, { "main.tf": main }).found, [
    ["terraform", "~> 1.9.0", "required_version in main.tf"],
  ]);
});

test("prefers mise.toml, then .tool-versions, then each tool's own file, and reports the rest", (t) => {
  assert.deepEqual(
    detect(t, {
      "mise.toml": '[tools]\nterraform = "1.9.8"\npython = "3.12"\n',
      ".tool-versions": "golang 1.22.5\nterraform 1.5.7\nnodejs 20.0.0\n",
      ".terraform-version": "1.4.0\n",
      "go.mod": "module x\n\ngo 1.23.4\n",
    }),
    {
      found: [
        ["go", "1.22.5", ".tool-versions"],
        ["terraform", "1.9.8", "mise.toml"],
      ],
      // Node is node_runtime.py's; it is neither installed here nor reported as unsupported.
      unsupported: ["python"],
    },
  );
});

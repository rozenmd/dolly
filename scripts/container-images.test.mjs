import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  containerImageReference,
  containerImageSource,
  containerImageTag,
  containerImages,
  registryTags,
} from "./container-images.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function copySources() {
  const copy = mkdtempSync(join(tmpdir(), "dolly-images-"));

  for (const image of Object.values(containerImages))
    for (const input of image.inputs)
      cpSync(join(root, input), join(copy, input), { recursive: true });

  return copy;
}

function copyInstructions(dockerfile) {
  return readFileSync(dockerfile, "utf8")
    .replaceAll(/\\\n/g, " ")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([instruction]) => /^(COPY|ADD)$/i.test(instruction ?? ""));
}

test("each image's hash covers every file its Dockerfile copies", () => {
  for (const image of Object.values(containerImages)) {
    const dockerfile = join(image.context, "Dockerfile");
    assert.equal(`./${dockerfile}`, image.dockerfile);
    assert.ok(image.inputs.includes(dockerfile), `${dockerfile} is an input`);

    for (const [instruction, ...args] of copyInstructions(join(root, dockerfile))) {
      // Stages copied from other images are pinned by the Dockerfile's FROM lines, already hashed.
      if (args.some((arg) => arg.startsWith("--from="))) continue;

      const sources = args.filter((arg) => !arg.startsWith("--")).slice(0, -1);
      assert.ok(sources.length > 0, `${instruction} ${args.join(" ")}`);

      for (const source of sources) {
        const path = join(image.context, source).replace(/\/$/, "");

        assert.ok(
          image.inputs.some((input) => path === input || path.startsWith(`${input}/`)),
          `${dockerfile} copies ${source}, which ${image.repository}'s inputs do not cover`,
        );
      }
    }
  }
});

test("an image's tag changes only with its own inputs", () => {
  const copy = copySources();

  try {
    const tags = () => ({
      sandbox: containerImageTag(containerImages.sandbox, copy),
      claude: containerImageTag(containerImages.claude, copy),
    });

    const original = tags();
    assert.deepEqual(original, tags());
    assert.equal(original.sandbox, containerImageTag(containerImages.sandbox));
    assert.match(original.sandbox, /^[a-f0-9]{24}$/);

    // Worker code and files outside the inputs never feed an image.
    writeFileSync(join(copy, "README.md"), "unrelated\n");
    mkdirSync(join(copy, "container", "__pycache__"), { recursive: true });
    writeFileSync(join(copy, "container", "__pycache__", "exec.pyc"), "bytecode\n");
    assert.deepEqual(tags(), original);

    writeFileSync(join(copy, "container", "exec.py"), "# changed\n", { flag: "a" });
    const sandboxChanged = tags();
    assert.notEqual(sandboxChanged.sandbox, original.sandbox);
    assert.equal(sandboxChanged.claude, original.claude);

    // Docker keeps the modes it copies and the images run as a non-root user, so the hash keeps them too.
    chmodSync(join(copy, "container", "exec.py"), 0o755);
    const executable = tags();
    assert.notEqual(executable.sandbox, sandboxChanged.sandbox);

    chmodSync(join(copy, "claude-bridge", "src", "server.ts"), 0o600);
    assert.notEqual(tags().claude, executable.claude);
    chmodSync(join(copy, "claude-bridge", "src", "server.ts"), 0o644);
    assert.equal(tags().claude, executable.claude);

    chmodSync(join(copy, "claude-bridge", "src"), 0o700);
    assert.notEqual(tags().claude, executable.claude);
    chmodSync(join(copy, "claude-bridge", "src"), 0o755);

    writeFileSync(join(copy, "claude-bridge", "Dockerfile"), "# changed\n", { flag: "a" });
    assert.notEqual(tags().claude, original.claude);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("only a prebuilt-images build references the registry", () => {
  const image = containerImages.claude;
  assert.deepEqual(containerImageSource(image, {}), { dockerfile: "./claude-bridge/Dockerfile" });
  assert.deepEqual(containerImageSource(image, { DOLLY_PREBUILT_IMAGES: "1" }), {
    reference: `dolly-claude-code:${containerImageTag(image)}`,
  });
  // A bare name:tag, which deploy resolves to the account's own registry namespace.
  assert.match(containerImageReference(image), /^dolly-claude-code:[a-f0-9]{24}$/);
});

test("reads an image's tags from cf's registry listing", () => {
  const listing = [
    "\u001b[33m▲ [WARNING]\u001b[0m a notice",
    JSON.stringify(
      [
        { name: "dolly-sandbox", tags: ["aaa", "bbb"] },
        { name: "other/dolly-sandbox", tags: ["ccc"] },
      ],
      null,
      2,
    ),
  ].join("\n");

  assert.deepEqual(registryTags(listing, "dolly-sandbox"), new Set(["aaa", "bbb"]));
  assert.deepEqual(registryTags("[]\n", "dolly-sandbox"), new Set());
  assert.throws(
    () => registryTags("Not logged in", "dolly-sandbox"),
    /Unexpected registry listing/,
  );
});

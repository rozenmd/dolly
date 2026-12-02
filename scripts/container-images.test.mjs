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
import { createServer } from "node:http";
import {
  containerImageReference,
  containerImageSource,
  containerImageTag,
  containerImages,
  ensurePushed,
  manifestDigest,
  prebuiltImageReference,
  recordPrebuiltImages,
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

const account = "a".repeat(32);
const digest = `sha256:${"b".repeat(64)}`;

test("builds from the Dockerfile unless deploying prebuilt images", () => {
  const image = containerImages.claude;
  assert.deepEqual(containerImageSource(image, {}), { dockerfile: "./claude-bridge/Dockerfile" });
  assert.match(containerImageReference(image), /^dolly-claude-code:[a-f0-9]{24}$/);
});

test("deploys only a digest-pinned reference recorded for the current inputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "dolly-prebuilt-"));
  const path = join(dir, "prebuilt-images.json");
  const image = containerImages.claude;
  const pinned = `registry.cloudflare.com/${account}/dolly-claude-code@${digest}`;

  try {
    assert.throws(() => prebuiltImageReference(image, path), /push-container-images/);

    const tag = containerImageTag(image);
    recordPrebuiltImages(new Map([[image, { tag, reference: pinned }]]), path);
    assert.equal(prebuiltImageReference(image, path), pinned);

    // The regression: deploy was handed a tag, and image preparation rejects anything not
    // digest-pinned ("image must be digest-pinned"), even when the tag exists.
    for (const reference of [
      `dolly-claude-code:${containerImageTag(image)}`,
      `registry.cloudflare.com/${account}/dolly-claude-code:${containerImageTag(image)}`,
      `dolly-claude-code@${digest}`,
      `registry.cloudflare.com/${account}/dolly-sandbox@${digest}`,
    ]) {
      recordPrebuiltImages(new Map([[image, { tag, reference }]]), path);
      assert.throws(() => prebuiltImageReference(image, path), /digest-pinned/, reference);
    }

    // The file keeps the tag the digest was resolved for, not the tree hashed again when writing,
    // so a digest resolved for other inputs (the tree changed mid-deploy) is stale, never relabelled.
    recordPrebuiltImages(new Map([[image, { tag: "0".repeat(24), reference: pinned }]]), path);
    assert.equal(JSON.parse(readFileSync(path, "utf8"))["dolly-claude-code"].tag, "0".repeat(24));
    assert.throws(() => prebuiltImageReference(image, path), /digest-pinned/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A registry that holds exactly the given `<account>/<repository>:<tag>` manifests. */
async function fakeRegistry(manifests, status = new Map()) {
  const requests = [];

  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    const path = request.url ?? "";

    if (status.has(path)) {
      response.writeHead(status.get(path)).end();

      return;
    }

    const found = manifests.get(path);
    response.writeHead(found ? 200 : 404, found ? { "Docker-Content-Digest": found } : {}).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    requests,
    registry: { origin: `http://127.0.0.1:${port}`, accountId: account, authorization: "Basic x" },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("finds a digest only for the exact repository and tag", async () => {
  const tag = "c".repeat(24);

  const fake = await fakeRegistry(
    new Map([
      [`/v2/${account}/dolly-claude-code/manifests/${tag}`, digest],
      [`/v2/${account}/cloudflare-build/x/dolly-claude-code-claude/manifests/${tag}`, digest],
      [`/v2/${"f".repeat(32)}/dolly-sandbox/manifests/${tag}`, digest],
    ]),
    new Map([[`/v2/${account}/broken/manifests/${tag}`, 500]]),
  );

  try {
    assert.equal(await manifestDigest(fake.registry, "dolly-claude-code", tag), digest);
    assert.equal(
      fake.requests[0],
      `HEAD /v2/${account}/dolly-claude-code/manifests/${tag} Basic x`,
    );

    // Another repository path, another account or another tag is not a hit.
    assert.equal(await manifestDigest(fake.registry, "dolly-sandbox", tag), undefined);
    assert.equal(
      await manifestDigest(fake.registry, "dolly-claude-code", "d".repeat(24)),
      undefined,
    );

    // Anything but a found manifest or a 404 fails the deploy instead of skipping a build.
    await assert.rejects(manifestDigest(fake.registry, "broken", tag), /answered 500/);
  } finally {
    await fake.close();
  }
});

test("builds only a missing image and always returns its digest-pinned reference", async () => {
  const image = containerImages.sandbox;
  const tag = containerImageTag(image);
  const path = `/v2/${account}/dolly-sandbox/manifests/${tag}`;
  const manifests = new Map();
  const fake = await fakeRegistry(manifests);
  const host = new URL(fake.registry.origin).host;
  const builds = [];
  let credentials = 0;

  // Each call mints new credentials, as registryFromCf does.
  const registry = () => ({ ...fake.registry, authorization: `Basic ${++credentials}` });

  try {
    const pushed = await ensurePushed(image, registry, (reference) => {
      builds.push(reference);
      manifests.set(path, digest);
    });

    assert.deepEqual(builds, [`dolly-sandbox:${tag}`]);
    assert.deepEqual(pushed, { tag, reference: `${host}/${account}/dolly-sandbox@${digest}` });

    // The lookup after a build uses credentials minted after it: a cold build can outlast them.
    assert.deepEqual(fake.requests, [`HEAD ${path} Basic 1`, `HEAD ${path} Basic 2`]);

    const reused = await ensurePushed(image, registry, (reference) => builds.push(reference));
    assert.equal(builds.length, 1);
    assert.deepEqual(reused, pushed);

    manifests.clear();
    await assert.rejects(
      ensurePushed(image, registry, () => {}),
      /still missing after its push/,
    );
  } finally {
    await fake.close();
  }
});

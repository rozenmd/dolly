import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

/**
 * Dolly's two container images, addressed by a hash of what goes into them.
 *
 * `pnpm run deploy` first runs scripts/push-container-images.ts: it builds and pushes an image only when the registry lacks
 * its hashed tag, then builds the Worker with DOLLY_PREBUILT_IMAGES=1, so the config references those
 * tags instead of Dockerfiles and a deploy that changes neither image skips Docker entirely.
 * Everything else (`pnpm dev`, `pnpm build`, the sandbox suite) still builds from the Dockerfiles.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

// Bump to rebuild both images without a source change: the base images and apt packages float,
// so this is how a deploy picks up their patches.
const revision = "1";

export interface ContainerImage {
  /** Repository in the account's Cloudflare registry. */
  readonly repository: string;
  /** Build context, relative to the repository root. Its Dockerfile is `<context>/Dockerfile`. */
  readonly context: string;
  /** The Dockerfile path cloudflare.config.ts builds from when images aren't prebuilt. */
  readonly dockerfile: string;
  /** Files and directories, relative to the repository root, that the Dockerfile reads. */
  readonly inputs: readonly string[];
}

export const containerImages = {
  sandbox: {
    repository: "dolly-sandbox",
    context: ".",
    dockerfile: "./Dockerfile",
    inputs: ["Dockerfile", "container"],
  },
  claude: {
    repository: "dolly-claude-code",
    context: "claude-bridge",
    dockerfile: "./claude-bridge/Dockerfile",
    inputs: [
      "claude-bridge/Dockerfile",
      "claude-bridge/package.json",
      "claude-bridge/package-lock.json",
      "claude-bridge/src",
    ],
  },
} satisfies Record<string, ContainerImage>;

function inputFiles(root: string, path: string): string[] {
  const absolute = join(root, path);

  if (!statSync(absolute).isDirectory()) return [path];

  // Local test runs leave Python bytecode caches behind; no image copies them.
  return readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.name !== "__pycache__" && entry.name !== "node_modules")
    .flatMap((entry) => inputFiles(root, join(path, entry.name)));
}

/** Content hash of an image's inputs: paths, executable bits and bytes, so a checkout reproduces it. */
export function containerImageTag(image: ContainerImage, root = repositoryRoot) {
  const hash = createHash("sha256").update(`revision ${revision}\n`);

  const files = image.inputs
    .flatMap((input) => inputFiles(root, input))
    .map((path) => path.split(sep).join("/"));

  for (const path of files.toSorted()) {
    const absolute = join(root, path);
    const executable = (statSync(absolute).mode & 0o111) === 0 ? "-" : "x";
    const content = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    hash.update(`${path}\0${executable}\0${content}\n`);
  }

  return hash.digest("hex").slice(0, 24);
}

/** A bare `name:tag`, which deploy resolves to the account's namespace in registry.cloudflare.com. */
export function containerImageReference(image: ContainerImage) {
  return `${image.repository}:${containerImageTag(image)}`;
}

/** What cloudflare.config.ts gives an image: the pushed tag when deploying, else its Dockerfile. */
export function containerImageSource(image: ContainerImage, env = process.env) {
  if (env.DOLLY_PREBUILT_IMAGES === "1") return { reference: containerImageReference(image) };

  return { dockerfile: image.dockerfile };
}

function wrangler(args: string[], capture: boolean) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });

  if (result.error) throw result.error;

  if (result.status !== 0) throw new Error(`wrangler ${args.join(" ")} exited ${result.status}`);

  return result.stdout ?? "";
}

interface RegistryRepository {
  readonly name: string;
  readonly tags: readonly string[];
}

/** Parse `wrangler containers images list --json`: an array of repositories with their tags. */
export function registryTags(output: string, repository: string) {
  // The JSON starts a line; coloured notices before it start with an escape, not a bracket.
  const start = output.search(/^\[/m);

  if (start === -1) throw new Error(`Unexpected registry listing: ${output.slice(0, 200)}`);

  // SAFETY: wrangler prints listContainerImages' result, an array of { name, tags }.
  const repositories = JSON.parse(output.slice(start)) as RegistryRepository[];

  return new Set(
    repositories.filter((entry) => entry.name === repository).flatMap((entry) => entry.tags),
  );
}

/** Build and push an image unless the registry already has its hashed tag. */
export function ensurePushed(image: ContainerImage) {
  const tag = containerImageTag(image);
  const reference = `${image.repository}:${tag}`;

  // The filter is a regex over `<account id>/<repository>`.
  const listing = wrangler(
    ["containers", "images", "list", "--json", "--filter", `(^|/)${image.repository}$`],
    true,
  );

  if (registryTags(listing, image.repository).has(tag)) {
    console.log(`${reference} is already in the registry; skipping its build and push.`);

    return;
  }

  console.log(`${reference} is not in the registry; building and pushing it.`);
  wrangler(["containers", "build", image.context, "--tag", reference, "--push"], false);
}

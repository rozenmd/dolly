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

interface InputEntry {
  readonly path: string;
  readonly directory: boolean;
}

function inputEntries(root: string, path: string): InputEntry[] {
  const absolute = join(root, path);

  if (!statSync(absolute).isDirectory()) return [{ path, directory: false }];

  // Local test runs leave Python bytecode caches behind; no image copies them.
  const children = readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.name !== "__pycache__" && entry.name !== "node_modules")
    .flatMap((entry) => inputEntries(root, join(path, entry.name)));

  return [{ path, directory: true }, ...children];
}

/**
 * Content hash of an image's inputs: paths, permission bits and bytes. Docker keeps the modes it
 * copies, and the containers run as a non-root user, so a checkout with other modes gets its own tag.
 */
export function containerImageTag(image: ContainerImage, root = repositoryRoot) {
  const hash = createHash("sha256").update(`revision ${revision}\n`);

  const entries = image.inputs
    .flatMap((input) => inputEntries(root, input))
    .map((entry) => ({ ...entry, path: entry.path.split(sep).join("/") }))
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const { path, directory } of entries) {
    const absolute = join(root, path);
    const mode = (statSync(absolute).mode & 0o7777).toString(8);

    const content = directory
      ? "directory"
      : createHash("sha256").update(readFileSync(absolute)).digest("hex");

    hash.update(`${path}\0${mode}\0${content}\n`);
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

// The same CLI as `cf deploy`, so the registry checked and pushed to is the account it deploys to:
// CLOUDFLARE_ACCOUNT_ID, else the signed-in account. With no stdin it cannot prompt, so a login with
// several accounts fails here, before anything is pushed, until CLOUDFLARE_ACCOUNT_ID picks one.
function cf(args: string[], capture: boolean) {
  const result = spawnSync("pnpm", ["exec", "cf", ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });

  if (result.error) throw result.error;

  if (result.status !== 0) throw new Error(`cf ${args.join(" ")} exited ${result.status}`);

  return result.stdout ?? "";
}

interface RegistryRepository {
  readonly name: string;
  readonly tags: readonly string[];
}

/** Parse `cf containers images list`: a JSON array of repositories with their tags. */
export function registryTags(output: string, repository: string) {
  // The JSON starts a line; coloured notices before it start with an escape, not a bracket.
  const start = output.search(/^\[/m);

  if (start === -1) throw new Error(`Unexpected registry listing: ${output.slice(0, 200)}`);

  // SAFETY: cf prints listContainerImages' result, an array of { name, tags }.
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
  const listing = cf(
    ["containers", "images", "list", "--filter", `(^|/)${image.repository}$`],
    true,
  );

  if (registryTags(listing, image.repository).has(tag)) {
    console.log(`${reference} is already in the registry; skipping its build and push.`);

    return;
  }

  console.log(`${reference} is not in the registry; building and pushing it.`);
  cf(["containers", "build", image.context, "--tag", reference, "--push"], false);
}

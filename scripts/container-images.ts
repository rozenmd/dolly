import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

/**
 * Dolly's two container images, addressed by a hash of what goes into them.
 *
 * `pnpm run deploy` first runs scripts/push-container-images.ts: it builds and pushes an image only
 * when the registry lacks its hashed tag, and records the digest that tag points to. It then builds
 * the Worker with DOLLY_PREBUILT_IMAGES=1, so the config references those digests instead of
 * Dockerfiles, and a deploy that changes neither image skips Docker entirely. Deploy has to get a
 * digest, not a tag: Cloudflare prepares only digest-pinned images.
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

/** The hashed tag the registry stores an image under. */
export function containerImageReference(image: ContainerImage) {
  return `${image.repository}:${containerImageTag(image)}`;
}

/**
 * Where push-container-images.ts records the digest-pinned reference of each image for the build that
 * follows it. Generated, never committed (.cloudflare/ is ignored).
 */
export const prebuiltImagesPath = join(repositoryRoot, ".cloudflare", "prebuilt-images.json");

export interface PrebuiltImage {
  /** The content tag the digest was resolved from, so a stale file can't be deployed. */
  readonly tag: string;
  /** `registry.cloudflare.com/<account>/<repository>@sha256:<digest>`. */
  readonly reference: string;
}

const digestPattern = /^sha256:[a-f0-9]{64}$/;

/** Image preparation accepts only digest-pinned images in the account's managed registry. */
function isDigestPinned(reference: string, image: ContainerImage) {
  const [repository, digest] = reference.split("@");

  return (
    digest !== undefined &&
    digestPattern.test(digest) &&
    /^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9._/-]+$/.test(repository ?? "") &&
    repository?.endsWith(`/${image.repository}`) === true
  );
}

/** The digest-pinned reference push-container-images.ts recorded for this image's current inputs. */
export function prebuiltImageReference(image: ContainerImage, path = prebuiltImagesPath) {
  const tag = containerImageTag(image);
  let recorded: PrebuiltImage | undefined;

  try {
    // SAFETY: written by recordPrebuiltImages below; every field is checked before use.
    const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, PrebuiltImage>;
    recorded = file[image.repository];
  } catch {
    recorded = undefined;
  }

  if (recorded?.tag !== tag || !isDigestPinned(recorded.reference, image))
    throw new Error(
      `No digest-pinned ${image.repository}:${tag} is recorded in ${path}. ` +
        "Run `node scripts/push-container-images.ts` first, as `pnpm run deploy` does.",
    );

  return recorded.reference;
}

/** What cloudflare.config.ts gives an image: its pushed digest when deploying, else its Dockerfile. */
export function containerImageSource(image: ContainerImage, env = process.env) {
  if (env.DOLLY_PREBUILT_IMAGES === "1") return { reference: prebuiltImageReference(image) };

  return { dockerfile: image.dockerfile };
}

/** Record each image's resolved tag and digest: the tag looked up, never the tree hashed again later. */
export function recordPrebuiltImages(
  images: Map<ContainerImage, PrebuiltImage>,
  path = prebuiltImagesPath,
) {
  const file = Object.fromEntries([...images].map(([image, built]) => [image.repository, built]));

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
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

  // Never echo captured output: registry credentials carry a password.
  if (result.status !== 0)
    throw new Error(`cf ${args.slice(0, 3).join(" ")} exited ${result.status}`);

  return result.stdout ?? "";
}

/** The account's managed registry, as one image's manifests are read from it. */
export interface Registry {
  /** `https://registry.cloudflare.com`. */
  readonly origin: string;
  /** The account namespace, which is also how `cf deploy` resolves images. */
  readonly accountId: string;
  /** An HTTP Basic authorization header value. */
  readonly authorization: string;
}

interface RegistryCredentials {
  readonly account_id: string;
  readonly registry_host: string;
  readonly password: string;
}

/** Short-lived pull credentials for the account's managed registry, from the same CLI as deploy. */
function registryFromCf(): Registry {
  const output = cf(
    [
      "containers",
      "registries",
      "credentials",
      "generate",
      "registry.cloudflare.com",
      "--permissions",
      "pull",
      "--expiration-minutes",
      "10",
    ],
    true,
  );

  const start = output.search(/^\{/m);

  if (start === -1) throw new Error("cf printed no registry credentials");

  // SAFETY: cf prints the credentials result; each field is checked below.
  const credentials = JSON.parse(output.slice(start)) as RegistryCredentials;

  if (
    !/^[a-f0-9]{32}$/.test(credentials.account_id) ||
    credentials.registry_host !== "registry.cloudflare.com" ||
    !credentials.password
  )
    throw new Error("cf returned unexpected registry credentials");

  return {
    origin: `https://${credentials.registry_host}`,
    accountId: credentials.account_id,
    // How cf itself authenticates to the registry API (getCreds in its containers code).
    authorization: `Basic ${Buffer.from(`v1:${credentials.password}`).toString("base64")}`,
  };
}

/**
 * The digest of exactly `<account>/<repository>:<tag>`, or undefined when the registry answers that
 * this tag doesn't exist. Anything else (auth, server errors, a missing digest) throws: a deploy must
 * never skip a build on a guess.
 */
export async function manifestDigest(registry: Registry, repository: string, tag: string) {
  const response = await fetch(
    `${registry.origin}/v2/${registry.accountId}/${repository}/manifests/${tag}`,
    {
      method: "HEAD",
      headers: {
        Authorization: registry.authorization,
        Accept: [
          "application/vnd.oci.image.manifest.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
        ].join(", "),
      },
    },
  );

  if (response.status === 404) return undefined;

  if (!response.ok)
    throw new Error(`Registry answered ${response.status} for ${repository}:${tag}`);

  const digest = response.headers.get("Docker-Content-Digest") ?? "";

  if (!digestPattern.test(digest))
    throw new Error(`Registry returned no digest for ${repository}:${tag}`);

  return digest;
}

/**
 * Build and push an image unless the registry already has its hashed tag, and return the
 * digest-pinned reference deploy needs: image preparation rejects tags ("image must be digest-pinned").
 */
export async function ensurePushed(
  image: ContainerImage,
  // Fresh credentials for each lookup: a cold build and push can outlast the previous ones.
  registry: () => Registry,
  build = (reference: string) =>
    void cf(["containers", "build", image.context, "--tag", reference, "--push"], false),
): Promise<PrebuiltImage> {
  const tag = containerImageTag(image);
  const tagged = `${image.repository}:${tag}`;
  let current = registry();
  let digest = await manifestDigest(current, image.repository, tag);

  if (digest === undefined) {
    console.log(`${tagged} is not in the registry; building and pushing it.`);
    build(tagged);
    current = registry();
    digest = await manifestDigest(current, image.repository, tag);

    if (digest === undefined) throw new Error(`${tagged} is still missing after its push`);
  } else {
    console.log(`${tagged} is already in the registry; skipping its build and push.`);
  }

  const host = new URL(current.origin).host;

  return { tag, reference: `${host}/${current.accountId}/${image.repository}@${digest}` };
}

/** The first step of `pnpm run deploy`. */
export async function pushContainerImages(registry = registryFromCf) {
  const images = new Map<ContainerImage, PrebuiltImage>();

  for (const image of Object.values(containerImages))
    images.set(image, await ensurePushed(image, registry));

  recordPrebuiltImages(images);

  for (const { reference } of images.values()) console.log(`Deploying ${reference}`);
}

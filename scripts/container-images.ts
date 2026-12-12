import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const revision = "1";

export interface ContainerImage {
                                                         
  readonly repository: string;
                                                                                                  
  readonly context: string;
                                                                                          
  readonly dockerfile: string;
                                                                                           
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

  const children = readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.name !== "__pycache__" && entry.name !== "node_modules")
    .flatMap((entry) => inputEntries(root, join(path, entry.name)));

  return [{ path, directory: true }, ...children];
}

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

export function containerImageReference(image: ContainerImage) {
  return `${image.repository}:${containerImageTag(image)}`;
}

export const prebuiltImagesPath = join(repositoryRoot, ".cloudflare", "prebuilt-images.json");

export interface PrebuiltImage {
                                                                                         
  readonly tag: string;
                                                                          
  readonly reference: string;
}

const digestPattern = /^sha256:[a-f0-9]{64}$/;

function isDigestPinned(reference: string, image: ContainerImage) {
  const [repository, digest] = reference.split("@");

  return (
    digest !== undefined &&
    digestPattern.test(digest) &&
    /^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9._/-]+$/.test(repository ?? "") &&
    repository?.endsWith(`/${image.repository}`) === true
  );
}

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

export function containerImageSource(image: ContainerImage, env = process.env) {
  if (env.DOLLY_PREBUILT_IMAGES === "1") return { reference: prebuiltImageReference(image) };

  return { dockerfile: image.dockerfile };
}

export function recordPrebuiltImages(
  images: Map<ContainerImage, PrebuiltImage>,
  path = prebuiltImagesPath,
) {
  const file = Object.fromEntries([...images].map(([image, built]) => [image.repository, built]));

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}

function cf(args: string[], capture: boolean) {
  const result = spawnSync("pnpm", ["exec", "cf", ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });

  if (result.error) throw result.error;

  if (result.status !== 0)
    throw new Error(`cf ${args.slice(0, 3).join(" ")} exited ${result.status}`);

  return result.stdout ?? "";
}

export interface Registry {
                                           
  readonly origin: string;
                                                                              
  readonly accountId: string;
                                                  
  readonly authorization: string;
}

interface RegistryCredentials {
  readonly account_id: string;
  readonly registry_host: string;
  readonly password: string;
}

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
                                                                                         
    authorization: `Basic ${Buffer.from(`v1:${credentials.password}`).toString("base64")}`,
  };
}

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

export async function ensurePushed(
  image: ContainerImage,
                                                                                            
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

export async function pushContainerImages(registry = registryFromCf) {
  const images = new Map<ContainerImage, PrebuiltImage>();

  for (const image of Object.values(containerImages))
    images.set(image, await ensurePushed(image, registry));

  recordPrebuiltImages(images);

  for (const { reference } of images.values()) console.log(`Deploying ${reference}`);
}

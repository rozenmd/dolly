import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { READ_ONLY_REFUSAL, pushScanScript, type WorkspaceConfig } from "./workspace";
import { dependencyCache } from "./dependency-cache";
import { BROWSER_HOST, browserRoute, SandboxOutbound } from "./browser-workspace";
import {
  privateMentions,
  privateNames,
  privacyRefusal,
  type KnownRepository,
} from "./repository-privacy";
import { exceptionDetails } from "./diagnostics";

/**
 * Reachable from every sandbox. Besides package registries, raw.githubusercontent.com serves
 * pinned files from public GitHub repositories, such as OpenAPI schemas that code generators
 * download, and Playwright's CDN mirrors serve the browsers `playwright install` downloads.
 * Requests carry no credentials: the outbound strips auth headers.
 */
const defaultNetworkHosts = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "raw.githubusercontent.com",
  "cdn.playwright.dev",
  "playwright.download.prss.microsoft.com",
]);

/**
 * Official toolchain distribution hosts and the package registries those toolchains use,
 * reachable from every sandbox for reads only (GET and HEAD), so setup can install the
 * toolchains a repository declares (container/toolchains.py) and agents can fetch their
 * modules, providers and packages afterwards. A `path` limits a shared host to one prefix:
 * proxy.golang.org redirects module zips to its own Cloud Storage bucket, and the rest of
 * storage.googleapis.com stays closed. See docs/toolchains.md.
 */
const readOnlyNetworkHosts: { host: string; path?: string }[] = [
  // Go: module proxy (also serves the golang.org/toolchain releases) and checksum database.
  { host: "proxy.golang.org" },
  { host: "sum.golang.org" },
  { host: "storage.googleapis.com", path: "/proxy-golang-org-prod/" },
  // Terraform: releases (Terraform itself and HashiCorp's providers) and the public registry.
  { host: "releases.hashicorp.com" },
  { host: "registry.terraform.io" },
  // Python: the package index and the files it serves.
  { host: "pypi.org" },
  { host: "files.pythonhosted.org" },
];

/** Whether a sandbox may send `request` to `url` without the owner adding the host. */
function readOnlyDestination(method: string, url: URL) {
  if (method !== "GET" && method !== "HEAD") return false;
  const host = url.hostname.toLowerCase();

  return readOnlyNetworkHosts.some(
    (entry) => entry.host === host && (!entry.path || url.pathname.startsWith(entry.path)),
  );
}

/** What a git request asks the session's object for: one repository, read or write. */
export type GitGrantRequest = { repository: string; write: boolean };

/** What a guard asks for: the checkout's own repository, which the sandbox pins. */
export type GitFactsRequest = { repository: string };

/**
 * The one thing a burst of git requests reuses: the installation token for this checkout's
 * repository, scoped to whether the burst may write. Nothing else is cached, because every guard
 * fact (the default branch, the destination's visibility, the inventory) is read where it is used.
 */
export type GitGrant = { token: string };

/** The default branch the ref rule refuses, read for every receive-pack POST. */
export type GitFacts = { defaultBranch: string };

/**
 * The public-write guard's policy, as `GitHub.publicWriteContext` answers it: whether the
 * repository is public, and when it is, every repository the App can reach with its visibility.
 * Read only for a POST that carries ref updates: nothing else is published.
 */
export type GitPolicy = { public: false } | { public: true; repositories: KnownRepository[] };

/**
 * A guard fact the object asked could not answer. `not_connected` means it holds no GitHub App
 * state: a session object holds none of its own, and borrows the owner's. Either way the sandbox
 * asks `owner` next, which holds the App (see Sandbox.gitGrant).
 */
export type GitRefusal = { ok: false; code: "not_connected" | "failed" };

export type GitGrantResult = { ok: true; grant: GitGrant } | GitRefusal;

export type GitFactsResult = { ok: true; facts: GitFacts } | GitRefusal;

export type GitPolicyResult = { ok: true; policy: GitPolicy } | GitRefusal;

/** The Worker code beside the sandbox that a git request borrows: neither is the control plane. */
export type GitDeps = {
  /** A token from the checkout's own sandbox, which holds it for one git operation. */
  grant(request: GitGrantRequest): Promise<GitGrantResult>;
  /** The default branch as it is now, for the POST whose refs are validated against it. */
  facts(request: GitFactsRequest): Promise<GitFactsResult>;
  /** The destination's visibility and the inventory, for a POST with ref updates to scan. */
  policy(request: GitFactsRequest): Promise<GitPolicyResult>;
  /** Run the push scan in the sandbox that pushes (see pushScanScript). */
  scanPush(script: string): Promise<{ exitCode: number; stdout: string }>;
};

/**
 * How long one token serves consecutive git requests from one sandbox: a clone, fetch or push is a
 * burst of two or three HTTP requests, and the sandbox reuses the token for the rest of the burst.
 * Fifteen seconds of silence ends the operation, so a revoked account stops git within that window
 * of the sandbox's last git request and a new operation always asks again.
 */
export const GIT_GRANT_IDLE_MS = 15_000;

/**
 * The longest one token is reused, however busy git is: a session that pushes continuously still
 * re-reads the App's allowlist every two minutes. Both the object that mints a grant and the one
 * that borrows its App state read that state fresh when they answer (Sandbox.gitGrant,
 * Agent.gitGrant), so the windows never stack: a revocation is seen within fifteen seconds of the
 * sandbox's last git request, and never later than two minutes.
 */
export const GIT_GRANT_MAX_MS = 2 * 60_000;

/** A checked receive-pack request: forward `body`, or refuse it with `pushRefusal`. */
export type CheckedPush =
  | {
      accepted: true;
      body: ReadableStream<Uint8Array>;
      /** The commits the push points branches at, for the public-write guard. */
      updates: string[];
      sideband: boolean;
    }
  | { accepted: false; sideband: boolean };

/** Capabilities that make git demultiplex the receive-pack response into sideband channels. */
const SIDEBAND = new Set(["side-band", "side-band-64k"]);

/**
 * Every receive-pack command must update a branch other than `defaultBranch` and never delete
 * one. Force pushes are allowed: to the server they are ordinary updates.
 *
 * A body that is exactly one flush packet is git's probe: before streaming a pack larger than
 * http.postBuffer (1 MiB by default) it posts `0000` to check that the endpoint answers. It
 * carries no commands, so it changes nothing, and refusing it fails the push with a bare
 * `RPC failed; HTTP 403`. Pushing a new branch from a shallow checkout hits this whenever the
 * default branch has moved on: without a shared commit git sends the whole tree.
 */
export async function checkedPush(
  body: ReadableStream<Uint8Array> | null,
  defaultBranch: string,
): Promise<CheckedPush> {
  if (!body) return { accepted: false, sideband: false };
  const reader = body.getReader();
  let prefix = new Uint8Array(0);
  let offset = 0;
  const updates: string[] = [];
  let sideband = false;

  const forward = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
      },
      async pull(controller) {
        try {
          const value = await reader.read();

          if (value.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(value.value);
        } catch (error) {
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    });

  try {
    read: while (true) {
      while (prefix.length >= offset + 4) {
        const header = new TextDecoder().decode(prefix.subarray(offset, offset + 4));

        if (!/^[0-9a-f]{4}$/.test(header)) break read;
        const length = Number.parseInt(header, 16);

        // A flush ends the command list, which must hold at least one update.
        if (length === 0) {
          if (updates.length > 0) return { accepted: true, body: forward(), updates, sideband };

          // Only a lone flush, with nothing before or after it, is the probe.
          if (offset !== 0 || prefix.length !== 4) break read;

          while (true) {
            const next = await reader.read();

            if (next.done) {
              reader.releaseLock();

              return {
                accepted: true,
                body: new Blob([prefix]).stream(),
                updates: [],
                sideband: false,
              };
            }

            if (next.value.length > 0) break read;
          }
        }

        if (length < 5) break read;

        if (prefix.length < offset + length) break;

        const packet = new TextDecoder()
          .decode(prefix.subarray(offset + 4, offset + length))
          .trimEnd();

        offset += length;

        if (offset > 65_536) break read;

        // Shallow clones announce their boundary commits before ref updates.
        if (/^shallow [0-9a-f]{40}$/.test(packet)) {
          if (updates.length > 0) break read;
          continue;
        }

        const [command, capabilities] = packet.split("\0");

        // The first command lists the capabilities, which say how the refusal can be shown.
        if (updates.length === 0 && capabilities !== undefined)
          sideband = capabilities.split(" ").some((capability) => SIDEBAND.has(capability));

        const match = /^[0-9a-f]{40} ([0-9a-f]{40}) refs\/heads\/(\S+)$/.exec(command);

        if (!match || /^0+$/.test(match[1]) || match[2] === defaultBranch) break read;
        updates.push(match[1]);
      }

      const next = await reader.read();

      if (next.done) break;
      const joined = new Uint8Array(prefix.length + next.value.length);
      joined.set(prefix);
      joined.set(next.value, prefix.length);
      prefix = joined;
    }

    await reader.cancel();
    reader.releaseLock();

    return { accepted: false, sideband };
  } catch (error) {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }

    throw error;
  }
}

/**
 * Refuse a receive-pack request so git shows why. Git prints no body for a failed RPC, only
 * `RPC failed; HTTP 403`, but it prints sideband channel 3 as `remote: <reason>` and then fails
 * the push, so a client that asked for a sideband gets the reason there.
 */
export function pushRefusal(reason: string, sideband: boolean) {
  if (!sideband) return new Response(reason, { status: 403 });
  const payload = new TextEncoder().encode(`\x03${reason}\n`);
  const packet = new Uint8Array(payload.length + 4);
  packet.set(new TextEncoder().encode((payload.length + 4).toString(16).padStart(4, "0")));
  packet.set(payload, 4);

  return new Response(packet, {
    status: 200,
    headers: {
      "Content-Type": "application/x-git-receive-pack-result",
      "Cache-Control": "no-cache",
    },
  });
}

/**
 * Why a push to a public repository is refused (see repository-privacy.ts): the commits it points
 * branches at name a repository the App can reach that isn't public, in their messages or the lines
 * they add. The pushing sandbox scans its own repository, so every push is checked, from workspace
 * push or git in the shell, in any worktree. It fails closed: a push that can't be scanned is
 * refused.
 */
export async function publicPushRefusal(
  policy: GitPolicy,
  repository: string,
  scanPush: GitDeps["scanPush"],
  updates: readonly string[],
) {
  if (!policy.public || !updates.length) return undefined;

  const names = privateNames(repository, policy.repositories).flatMap((item) => item.names);

  if (!names.length) return undefined;

  const scan = await scanPush(pushScanScript(names, updates));

  if (scan.exitCode !== 0)
    return `Nothing was pushed: ${repository} is public, and Dolly couldn't check this push's commits for names of repositories that aren't public. Push fewer commits at a time, or try again.`;

  const found = privateMentions(scan.stdout, repository, policy.repositories);

  return found.length
    ? privacyRefusal(
        repository,
        "push's commit messages or added lines",
        found,
        "then amend or rebase those commits (or remove the lines) and try again",
      )
    : undefined;
}

/**
 * One git HTTP request: the route and the push guards run here, in Worker code beside the sandbox,
 * and the request then goes to github.com directly — no Durable Object is on the byte path.
 *
 * Only the installation token is reused across a git operation (the sandbox holds it for the
 * burst). Every guard fact is read where the guard uses it: the default branch for each
 * receive-pack POST, and the destination's visibility with the inventory for the POST that carries
 * ref updates — so a repository that became public, or a branch that became the default, since the
 * token was minted is judged on what it is now, exactly as when the request went through `owner`.
 */
export async function gitTransport(
  request: Request,
  workspace: WorkspaceConfig,
  deps: GitDeps,
): Promise<Response> {
  const route = gitRoute(request, workspace.repository);

  if (!route) return new Response("Git route denied", { status: 403 });

  if (route.write && workspace.readOnly) return new Response(READ_ONLY_REFUSAL, { status: 403 });

  let body: ReadableStream<Uint8Array> | null = null;
  let secrets: string[] = [];

  const failure = (cause?: unknown) => {
    const details = cause === undefined ? {} : exceptionDetails(cause, secrets);

    console.error("git_transport_failed", details, {
      repository: workspace.repository,
      write: route.write,
    });

    return new Response("Git transport failed; check Worker logs", { status: 502 });
  };

  try {
    const granted = await deps
      .grant({ repository: workspace.repository, write: route.write })
      .catch((error) => {
        console.error("git_grant_unavailable", exceptionDetails(error));

        return { ok: false, code: "failed" } as const;
      });

    if (!granted.ok) return failure();

    if (request.method === "POST" && route.write) {
      // The refs a POST carries are judged against the default branch as it is now, not one a
      // cached grant named: a branch that became the default since must still be refused.
      const read = await deps.facts({ repository: workspace.repository });

      if (!read.ok) return failure();
      const checked = await checkedPush(request.body, read.facts.defaultBranch);

      if (!checked.accepted)
        return pushRefusal(
          `Pushes may update any branch except the default branch (${read.facts.defaultBranch}), and may not delete branches or push tags`,
          checked.sideband,
        );

      body = checked.body;

      // The publication check runs only for a POST with ref updates, on the destination's
      // visibility as it is now: discovery and git's `0000` probe publish nothing and load no
      // inventory. A policy that cannot be read refuses the push (fail closed).
      if (checked.updates.length) {
        const policy = await deps.policy({ repository: workspace.repository });

        if (!policy.ok) return failure();

        const refusal = await publicPushRefusal(
          policy.policy,
          workspace.repository,
          deps.scanPush,
          checked.updates,
        );

        if (refusal) {
          await body.cancel().catch(() => {});
          body = null;

          return pushRefusal(refusal, checked.sideband);
        }
      }
    } else body = request.body;

    const headers = new Headers();

    for (const name of ["Content-Type", "Accept", "Git-Protocol", "Content-Encoding"]) {
      const value = request.headers.get(name);

      if (value) headers.set(name, value);
    }

    const authorization = `Basic ${btoa(`x-access-token:${granted.grant.token}`)}`;

    headers.set("Authorization", authorization);
    secrets = [granted.grant.token, authorization];

    const response = await fetch(`https://github.com${route.path}`, {
      method: request.method,
      body,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});

      return new Response("Git redirects are forbidden", { status: 502 });
    }

    return response;
  } catch (error) {
    return failure(error);
  } finally {
    // The response owns the body once github.com accepted it; a request that never got there, or
    // that was refused here, leaves the container's stream unread, so release it.
    if (body && !body.locked) await body.cancel().catch(() => {});
  }
}

/** Only a Sandbox can mint this per-conversation capability through ctx.exports. */
export class WorkspaceOutbound extends WorkerEntrypoint<
  Env,
  WorkspaceConfig & { dependencyCacheToken?: string; sandbox?: string }
> {
  /**
   * The Durable Object that owns this checkout: it holds the git grant cache and runs the push
   * scan, and it is the sandbox that minted this entrypoint. Undefined only for props no Sandbox
   * writes, which then answer as a failed grant rather than reaching another checkout's object.
   */
  private checkout() {
    const id = this.ctx.props.sandbox;

    if (!id) return undefined;

    try {
      return this.env.SANDBOX.get(this.env.SANDBOX.idFromString(id));
    } catch {
      return undefined;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.hostname === "dependencies.workspace")
      return dependencyCache(
        request,
        this.env.DEPENDENCY_CACHE,
        this.ctx.props,
        this.ctx.props.dependencyCacheToken,
      );

    if (url.hostname === "github.workspace" && url.protocol === "http:")
      return gitTransport(request, this.ctx.props, {
        grant: (input) =>
          this.checkout()?.gitGrant(input) ??
          Promise.resolve({ ok: false as const, code: "failed" as const }),
        facts: (input) =>
          this.checkout()?.gitFacts(input) ??
          Promise.resolve({ ok: false as const, code: "failed" as const }),
        policy: (input) =>
          this.checkout()?.gitPolicy(input) ??
          Promise.resolve({ ok: false as const, code: "failed" as const }),
        scanPush: (script) =>
          this.checkout()?.scanPush(script) ?? Promise.resolve({ exitCode: -1, stdout: "" }),
      });

    if (url.hostname === BROWSER_HOST)
      return browserRoute(
        request,
        this.env.BROWSER,
        this.ctx.props.networkHosts ?? [],
        this.env.AGENT.getByName("owner"),
        (port) => {
          const sandbox = this.ctx.props.sandbox;

          if (!sandbox) return undefined;

          // SAFETY: src/index.ts exports SandboxOutbound alongside this entrypoint.
          const exports = this.ctx.exports as Cloudflare.Exports & {
            SandboxOutbound: LoopbackForExport<typeof SandboxOutbound>;
          };

          return exports.SandboxOutbound({ props: { sandbox, port } });
        },
        (promise) => this.ctx.waitUntil(promise),
      );

    if (
      url.protocol !== "https:" ||
      url.port ||
      (!defaultNetworkHosts.has(url.hostname) &&
        !readOnlyDestination(request.method, url) &&
        !this.ctx.props.networkHosts?.some(
          (host) => host.toLowerCase() === url.hostname.toLowerCase(),
        ))
    )
      return new Response("Network destination not enabled for this session", { status: 403 });
    const headers = new Headers(request.headers);
    headers.delete("Authorization");
    headers.delete("Cookie");
    headers.delete("Proxy-Authorization");

    return fetch(new Request(request, { headers, redirect: "manual" }));
  }
}

export function gitRoute(request: Request, repository: string) {
  const url = new URL(request.url);

  if (
    url.hostname !== "github.workspace" ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.port
  )
    return null;
  const root = `/${repository}.git`;

  if (
    request.method === "GET" &&
    url.pathname === `${root}/info/refs` &&
    [...url.searchParams.keys()].length === 1
  ) {
    const service = url.searchParams.get("service");

    if (service === "git-upload-pack" || service === "git-receive-pack")
      return { write: service === "git-receive-pack", path: url.pathname + url.search };
  }

  if (
    request.method === "POST" &&
    !url.search &&
    (url.pathname === `${root}/git-upload-pack` || url.pathname === `${root}/git-receive-pack`)
  )
    return { write: url.pathname.endsWith("git-receive-pack"), path: url.pathname };

  return null;
}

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

const defaultNetworkHosts = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "raw.githubusercontent.com",
  "cdn.playwright.dev",
  "playwright.download.prss.microsoft.com",
]);

const readOnlyNetworkHosts: { host: string; path?: string }[] = [
  { host: "proxy.golang.org" },
  { host: "sum.golang.org" },
  { host: "storage.googleapis.com", path: "/proxy-golang-org-prod/" },

  { host: "releases.hashicorp.com" },
  { host: "registry.terraform.io" },

  { host: "pypi.org" },
  { host: "files.pythonhosted.org" },
];

function readOnlyDestination(method: string, url: URL) {
  if (method !== "GET" && method !== "HEAD") return false;
  const host = url.hostname.toLowerCase();

  return readOnlyNetworkHosts.some(
    (entry) => entry.host === host && (!entry.path || url.pathname.startsWith(entry.path)),
  );
}

export type GitGrantRequest = { repository: string; write: boolean; workflowRepositoryId?: number };

export type GitFactsRequest = { repository: string };

export type GitGrant = { token: string };

export type GitFacts = { defaultBranch: string; workflowRepositoryId?: number };

export type GitPolicy = { public: false } | { public: true; repositories: KnownRepository[] };

export type GitRefusal =
  | { ok: false; code: "not_connected" | "failed" }
  | { ok: false; code: "workflows_refused"; message: string };

export type GitGrantResult = { ok: true; grant: GitGrant } | GitRefusal;

export type GitFactsResult = { ok: true; facts: GitFacts } | GitRefusal;

export type GitPolicyResult = { ok: true; policy: GitPolicy } | GitRefusal;

export type GitDeps = {
  grant(request: GitGrantRequest): Promise<GitGrantResult>;

  facts(request: GitFactsRequest): Promise<GitFactsResult>;

  policy(request: GitFactsRequest): Promise<GitPolicyResult>;

  scanPush(script: string): Promise<{ exitCode: number; stdout: string }>;
};

export const GIT_GRANT_IDLE_MS = 15_000;

export const GIT_GRANT_MAX_MS = 2 * 60_000;

export type CheckedPush =
  | {
      accepted: true;
      body: ReadableStream<Uint8Array>;

      updates: string[];
      sideband: boolean;
    }
  | { accepted: false; sideband: boolean };

const SIDEBAND = new Set(["side-band", "side-band-64k"]);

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

        if (length === 0) {
          if (updates.length > 0) return { accepted: true, body: forward(), updates, sideband };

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

        if (/^shallow [0-9a-f]{40}$/.test(packet)) {
          if (updates.length > 0) break read;
          continue;
        }

        const [command, capabilities] = packet.split("\0");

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
    let token = granted.grant.token;

    if (request.method === "POST" && route.write) {
      const read = await deps.facts({ repository: workspace.repository });

      if (!read.ok) return failure();
      const checked = await checkedPush(request.body, read.facts.defaultBranch);

      if (!checked.accepted)
        return pushRefusal(
          `Pushes may update any branch except the default branch (${read.facts.defaultBranch}), and may not delete branches or push tags`,
          checked.sideband,
        );

      body = checked.body;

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

        if (read.facts.workflowRepositoryId !== undefined) {
          const elevated = await deps.grant({
            repository: workspace.repository,
            write: true,
            workflowRepositoryId: read.facts.workflowRepositoryId,
          });

          if (!elevated.ok)
            return elevated.code === "workflows_refused"
              ? pushRefusal(elevated.message, checked.sideband)
              : failure();

          token = elevated.grant.token;
        }
      }
    } else body = request.body;

    const headers = new Headers();

    for (const name of ["Content-Type", "Accept", "Git-Protocol", "Content-Encoding"]) {
      const value = request.headers.get(name);

      if (value) headers.set(name, value);
    }

    const authorization = `Basic ${btoa(`x-access-token:${token}`)}`;

    headers.set("Authorization", authorization);
    secrets = [token, authorization];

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
    if (body && !body.locked) await body.cancel().catch(() => {});
  }
}

export class WorkspaceOutbound extends WorkerEntrypoint<
  Env,
  WorkspaceConfig & {
    dependencyCacheToken?: string;
    dependencyCacheBranch?: string;
    dependencyCacheReadOnly?: true;
    sandbox?: string;
  }
> {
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

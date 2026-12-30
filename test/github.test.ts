import { Buffer } from "node:buffer";
import { ACCESS, Home, answer, toolCall } from "./parity";
import { CI_AUTH_KEY, CI_AUTH_NAME } from "../src/github-ci";
import { createPrivateKey } from "node:crypto";
import api from "../src/index";
import { env, exports as entrypoints } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { GITHUB_APP_READ_PERMISSIONS } from "../src/github-permissions";
import { GitHubReply, GitHubRequest, Repository } from "../src/github-contracts";
import { GitHub } from "../src/github";
import { pruneSnapshots } from "../src/github-comments";
import { extractImages } from "../src/github-images";
import { storeImages } from "../src/images";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { SavedSession } from "../src/session-contracts";
import {
  ConversationWorkspace,
  pinReviewWorkspace,
  workspaceConfig,
  type WorkspaceConfig,
} from "../src/workspace";
import type { WorkspaceOutbound, GitFactsRequest, GitGrantRequest } from "../src/git-transport";
import type { Sandbox } from "../src/sandbox";
import { Anchor } from "../src/coordination";

const repository = "example/project";
const sha = "a".repeat(40);

const setup = {
  owner: "example",
  ownerType: "organization",
  ingress: "https://ingress.example/hooks/github",
  repositories: [repository],
};

const keys = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in keys)) throw new Error("Expected an RSA key pair");

const exported = await crypto.subtle.exportKey("pkcs8", keys.privateKey);

if (!(exported instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const der = new Uint8Array(exported);
const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
const pem = createPrivateKey(pkcs8).export({ type: "pkcs1", format: "pem" }).toString();

const app = {
  id: 42,
  slug: "dolly-test",
  pem,
  client_id: "client-id",
  client_secret: "private-client-secret",
  webhook_secret: "private-webhook-secret-at-least-32-characters",
  owner: { login: "example" },
};

async function post<A>(path: string, body: A) {
  return SELF.fetch(`https://worker${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function callback(query: string) {
  const response = await SELF.fetch(`https://worker/api/setup/github/callback?${query}`, {
    redirect: "manual",
  });

  return response.status === 303
    ? decodeURIComponent(response.headers.get("Location") ?? "")
    : await response.text();
}

async function start() {
  const response = await post("/api/integrations/github/setup", setup);
  const result = await response.json<{ setupUrl: string }>();

  return { url: result.setupUrl, state: result.setupUrl.split("/").at(-1) };
}

async function connect() {
  const started = await start();
  mockFetch(async () => Response.json(app));

  expect(await callback(`state=${started.state}&code=manifest-code`)).toBe("/");
  vi.restoreAllMocks();
  await SELF.fetch("https://worker/api/integrations/github/accounts", {
    method: "PUT",
    headers,
    body: JSON.stringify({ accounts: ["example", "another-owner", "third-owner", "other"] }),
  });

  return started;
}

async function execute(operation: typeof GitHubRequest.Type.operation) {
  return post("/api/integrations/github/execute", { operation });
}

it("persists session PR creation without a transcript and retains it after failure and restart", async () => {
  await connect();
  let fail = false;
  mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (path.endsWith("/pulls"))
      return fail
        ? Response.json({ message: "Unavailable" }, { status: 503 })
        : Response.json({ number: 8, html_url: "https://github.com/example/project/pull/8" });

    if (path === "/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: false,
              title: "Fix",
              additions: 12,
              deletions: 3,
              changedFiles: 2,
              headRefOid: "a".repeat(40),
              mergeable: "UNKNOWN",
              commits: { nodes: [] },
              reviews: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      });

    if (path === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });
    throw new Error(`Unexpected GitHub path ${path}`);
  });

  const id = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const request = {
      operation: {
        action: "open_pull_request" as const,
        repository,
        branch: "dolly/fix",
        base: "main",
        title: "Fix",
        body: "Details",
      },
    };

    fail = true;
    expect(await agent["githubForSession"](conversation.id, request)).toMatchObject({ ok: false });
    expect(await state.storage.get(`session-created-pr:${conversation.id}`)).toBeUndefined();
    fail = false;
    expect(await agent["githubForSession"](conversation.id, request)).toMatchObject({ ok: true });
    fail = true;
    expect(await agent["githubForSession"](conversation.id, request)).toMatchObject({ ok: false });

    return String(conversation.id);
  });

  const expected = {
    repository,
    number: 8,
    url: "https://github.com/example/project/pull/8",
    state: "open",
    title: "Fix",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
  };

  const pull = async () => {
    const response = await SELF.fetch("https://worker/api/sessions", { headers });
    expect(response.status).toBe(200);

    return (await response.json<SavedSession[]>()).find((session) => session.id === id)
      ?.pullRequest;
  };

  expect(await pull()).toEqual({ repository, number: 8, url: expected.url });
  await expect.poll(pull).toEqual(expected);
  await abortAllDurableObjects();
  expect(await pull()).toEqual(expected);
});

const publicFile = {
  type: "file",
  path: "src/main.ts",
  sha,
  encoding: "base64",
  content: btoa("public code"),
  size: 11,
};

const readPublic = async (target = "tellahq/opensession") =>
  (
    await execute({
      action: "read_file",
      repository: target,
      path: "src/main.ts",
      ref: "feature/read",
    })
  ).json();

function publicGitHub(options: {
  visibility?: Record<string, boolean>;
  contents?: number;
  installations?: { id: number }[];
}) {
  const minted: unknown[] = [];

  const fetch = mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("Authorization");

    if (url.pathname === "/app/installations")
      return Response.json(options.installations ?? [{ id: 7 }]);

    if (url.pathname === "/app/installations/7/access_tokens") {
      minted.push(JSON.parse(String(init?.body)));

      return Response.json({ token: "public-token", expires_at: "2099-01-01T00:00:00Z" });
    }

    const repo = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1];

    if (repo) {
      expect(auth).toBe("Bearer public-token");
      const isPrivate = options.visibility?.[repo];

      return isPrivate === undefined
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json({ private: isPrivate });
    }

    if (url.pathname.includes("/contents/")) {
      if (options.contents) return Response.json({ message: "x" }, { status: options.contents });

      return Response.json(publicFile);
    }

    throw new Error(`Unexpected ${url}`);
  });

  return { fetch, minted };
}

it("reads public files anonymously when no App is connected", async () => {
  const fetch = mockFetch(async (input, init) => {
    expect(String(input)).toBe(
      "https://api.github.com/repos/tellahq/opensession/contents/src/main.ts?ref=feature%2Fread",
    );
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);

    return Response.json(publicFile);
  });

  expect(await readPublic()).toEqual({
    ok: true,
    result: { kind: "file", path: "src/main.ts", sha, content: "public code" },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["unapproved owner", "empty policy"])(
  "reads public files through a metadata-only App token with %s",
  async (mode) => {
    await connect();

    if (mode === "empty policy") await setAccounts([]);
    const { fetch, minted } = publicGitHub({ visibility: { "tellahq/opensession": false } });

    expect(await readPublic()).toEqual({
      ok: true,
      result: { kind: "file", path: "src/main.ts", sha, content: "public code" },
    });
    expect(minted).toEqual([{ permissions: { metadata: "read" } }]);
    const contents = fetch.mock.calls.find(([input]) => String(input).includes("/contents/"));

    expect(new Headers(contents?.[1]?.headers).get("Authorization")).toBe("Bearer public-token");

    fetch.mockClear();
    expect(await readPublic()).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("refuses private repositories for unapproved owners even when the App can see them", async () => {
  await connect();
  const { fetch } = publicGitHub({ visibility: { "tellahq/opensession": true } });

  expect(await readPublic()).toMatchObject({ ok: false, message: "Provider returned HTTP 404" });
  expect(fetch.mock.calls.some(([input]) => String(input).includes("/contents/"))).toBe(false);
});

it("falls back to anonymous reads when the App has no installations", async () => {
  await connect();
  const { fetch } = publicGitHub({ installations: [] });

  expect(await readPublic()).toMatchObject({ ok: true });
  const contents = fetch.mock.calls.find(([input]) => String(input).includes("/contents/"));

  expect(new Headers(contents?.[1]?.headers).has("Authorization")).toBe(false);
});

it("reads a renamed public repository anonymously when the App token meets its redirect", async () => {
  await connect();
  const requests: { path: string; auth: string | null }[] = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("Authorization");

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname === "/app/installations/7/access_tokens")
      return Response.json({ token: "public-token", expires_at: "2099-01-01T00:00:00Z" });
    requests.push({ path: url.pathname, auth });

    if (url.pathname.startsWith("/repos/tellahq/opensession"))
      return Response.json(
        { message: "Moved Permanently" },
        {
          status: 301,
          headers: { Location: url.href.replace("/repos/tellahq/opensession", "/repositories/9") },
        },
      );

    if (url.pathname === "/repositories/9/contents/src/main.ts") return Response.json(publicFile);
    throw new Error(`Unexpected ${url}`);
  });

  expect(await readPublic()).toEqual({
    ok: true,
    result: { kind: "file", path: "src/main.ts", sha, content: "public code" },
  });
  expect(requests).toEqual([
    { path: "/repos/tellahq/opensession", auth: "Bearer public-token" },
    { path: "/repos/tellahq/opensession/contents/src/main.ts", auth: null },
    { path: "/repositories/9/contents/src/main.ts", auth: null },
  ]);
});

it.each([403, 429, 500])(
  "preserves public-read HTTP %i even for approved owners",
  async (status) => {
    await connect();
    const { fetch } = publicGitHub({ visibility: { [repository]: false }, contents: status });

    expect(await readPublic(repository)).toMatchObject({
      ok: false,
      message: `Provider returned HTTP ${status}: x`,
    });
    expect(
      fetch.mock.calls.some(([input]) =>
        String(input).includes(`/repos/${repository}/installation`),
      ),
    ).toBe(false);
  },
);

it("reads large public files a window at a time", async () => {
  const text = Array.from({ length: 5000 }, (_, index) => `line ${index + 1}\n`).join("");

  mockFetch(async () =>
    Response.json({
      type: "file",
      path: "README.md",
      sha,
      encoding: "base64",
      content: btoa(text),
      size: text.length,
    }),
  );

  const read = async (range: { offset?: number; limit?: number } = {}) =>
    (
      await execute({ action: "read_file", repository, path: "README.md", ref: "main", ...range })
    ).json<{ ok: boolean; result: { content: string; nextOffset?: number } }>();

  const first = await read();

  expect(first).toMatchObject({
    ok: true,
    result: {
      kind: "file",
      lines: "1-2000",
      nextOffset: 2001,
      note: "[Showing lines 1-2000. Use offset=2001 to continue.]",
    },
  });
  expect(first.result.content).toBe(text.split("\n").slice(0, 2000).join("\n") + "\n");
  expect(await read({ offset: 4999 })).toMatchObject({
    ok: true,
    result: { content: "line 4999\nline 5000\n", lines: "4999-5000" },
  });
  expect((await read({ offset: 4999 })).result).not.toHaveProperty("nextOffset");
  expect(await read({ offset: 10, limit: 2 })).toMatchObject({
    result: { content: "line 10\nline 11\n", nextOffset: 12 },
  });
});

async function githubModelHome() {
  const home = new Home("owner");

  await runInDurableObject(home.owner, (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    }),
  );

  return home;
}

it.each([
  { source: "inline", line: '\u0001"\\'.repeat(100) },
  { source: "blob", line: "é😀漢".repeat(40) },
])(
  "pages $source GitHub files through the model tool without clipping JSON or skipping lines",
  async ({ source, line }) => {
    const text = Array.from({ length: 333 }, (_, i) => `${i} ${line}`).join("\n");
    const path = "fixture.txt";
    const home = await githubModelHome();
    const decode = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubReply));
    const results: string[] = [];
    const offsets: number[] = [];

    home.script(async (input) => {
      const url = new URL(String(input));

      if (url.pathname === `/repos/${repository}/contents/${path}`)
        return Response.json({
          type: "file",
          path,
          sha,
          encoding: source === "inline" ? "base64" : "none",
          content: source === "inline" ? Buffer.from(text).toString("base64") : "",
          size: Buffer.byteLength(text),
        });

      if (url.pathname === `/repos/${repository}/git/blobs/${sha}`)
        return new Response(streamed(text).body);

      if (url.hostname !== "api.openai.com") throw new Error(`Unexpected request to ${url}`);
      const last = home.modelRequests.at(-1)?.outputs.at(-1);
      let offset = 1;

      if (last !== undefined) {
        results.push(last);
        const decoded = decode(last);

        if (Option.isNone(decoded) || !decoded.value.ok || decoded.value.result.kind !== "file")
          return answer("Finished paging");
        const next = decoded.value.result.nextOffset;

        if (next === undefined || next <= offsets.at(-1)! || offsets.length >= 20)
          return answer("Finished paging");
        offset = next;
      }

      offsets.push(offset);

      return toolCall(
        "github",
        {
          operation: { action: "read_file", repository, path, ref: "main", offset },
        },
        `file_${offset}`,
      );
    });

    await home.startWeb("Read every line of the fixture", {
      body: { model: "gpt-5.5" },
      answer: "Finished paging",
    });

    const pages = results.map((page) => {
      const reply = decode(page);
      expect(reply._tag, `JSON tail: ${JSON.stringify(page.slice(-180))}`).toBe("Some");
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(50 * 1024);

      if (Option.isNone(reply) || !reply.value.ok || reply.value.result.kind !== "file")
        throw new Error("Expected a file page");

      return reply.value.result;
    });

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.slice(0, -1).map((page) => page.nextOffset)).toEqual(offsets.slice(1));
    expect(pages.at(-1)?.nextOffset).toBeUndefined();
    expect(pages.map((page) => page.content).join("")).toBe(text);
  },
  45_000,
);

it.each([
  { label: "raw line exceeds 50 KiB", line: "x".repeat(55_000), note: "exceeds 50 KiB" },
  {
    label: "JSON-escaped line exceeds the reply cap",
    line: "\u0001😀".repeat(8_000),
    note: "does not fit in a 50 KiB JSON reply",
  },
])("keeps the line-cut note and continuation when a single $label", async ({ line, note }) => {
  const text = `${line}\ntail`;
  const path = "fixture.txt";
  mockFetch(async () =>
    Response.json({
      type: "file",
      path,
      sha,
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
      size: Buffer.byteLength(text),
    }),
  );

  const read = async (offset: number) =>
    (await execute({ action: "read_file", repository, path, ref: "main", offset })).text();

  const first = await read(1);

  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(50 * 1024);
  expect(JSON.parse(first)).toMatchObject({
    ok: true,
    result: { kind: "file", lines: "1-1", nextOffset: 2, note: expect.stringContaining(note) },
  });
  expect(JSON.parse(await read(2))).toMatchObject({ result: { content: "tail", lines: "2-2" } });
});

it("preserves a fitting line and nextOffset when only the optional note is too large", async () => {
  const line = `${"x".repeat(51_020)}\n`;
  const text = `${line}tail`;
  const path = "fixture.txt";

  mockFetch(async () =>
    Response.json({
      type: "file",
      path,
      sha,
      encoding: "base64",
      content: btoa(text),
      size: text.length,
    }),
  );

  const read = async (offset: number) =>
    (
      await execute({ action: "read_file", repository, path, ref: "main", offset, limit: 1 })
    ).text();

  const first = await read(1);
  const page = JSON.parse(first);

  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(50 * 1024);
  expect(page.result).toMatchObject({ content: line, lines: "1-1", nextOffset: 2 });
  expect(page.result).not.toHaveProperty("note");
  expect(page.result.content + JSON.parse(await read(page.result.nextOffset)).result.content).toBe(
    text,
  );
});

function streamed(text: string) {
  const bytes = new TextEncoder().encode(text);
  const served = { chunks: 0, total: Math.ceil(bytes.byteLength / 65_536) };

  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const start = served.chunks * 65_536;

      if (start >= bytes.byteLength) return controller.close();
      served.chunks++;
      controller.enqueue(bytes.subarray(start, start + 65_536));
    },
  });

  return { body, served };
}

it("reads files GitHub will not inline from their blob's raw bytes, a window at a time", async () => {
  const text = Array.from(
    { length: 250_000 },
    (_, index) => `line ${index + 1} ${"x".repeat(12)}\n`,
  ).join("");

  const requests: { path: string; accept: string | null }[] = [];
  const streams: { chunks: number; total: number }[] = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));
    requests.push({ path: url.pathname, accept: new Headers(init?.headers).get("Accept") });

    if (url.pathname === `/repos/${repository}/contents/data/huge.txt`)
      return Response.json({
        type: "file",
        path: "data/huge.txt",
        sha,
        encoding: "none",
        content: "",
        size: text.length,
      });

    if (url.pathname === `/repos/${repository}/git/blobs/${sha}`) {
      const { body, served } = streamed(text);
      streams.push(served);

      return new Response(body);
    }

    throw new Error(`Unexpected ${url}`);
  });

  const read = async (range: { offset?: number; limit?: number } = {}) =>
    (
      await execute({
        action: "read_file",
        repository,
        path: "data/huge.txt",
        ref: "main",
        ...range,
      })
    ).json<{ ok: boolean; result: { content: string; nextOffset?: number } }>();

  const first = await read();

  expect(first).toMatchObject({
    ok: true,
    result: {
      kind: "file",
      path: "data/huge.txt",
      sha,
      lines: "1-2000",
      nextOffset: 2001,
      note: "[Showing lines 1-2000. Use offset=2001 to continue.]",
    },
  });
  expect(first.result.content).toBe(text.split("\n").slice(0, 2000).join("\n") + "\n");
  expect(requests.slice(0, 2)).toEqual([
    { path: `/repos/${repository}/contents/data/huge.txt`, accept: "application/vnd.github+json" },
    { path: `/repos/${repository}/git/blobs/${sha}`, accept: "application/vnd.github.raw+json" },
  ]);

  expect(streams[0]!.chunks).toBeLessThan(streams[0]!.total / 10);

  const last = await read({ offset: 249_999 });
  expect(last).toMatchObject({
    ok: true,
    result: {
      content: `line 249999 ${"x".repeat(12)}\nline 250000 ${"x".repeat(12)}\n`,
      lines: "249999-250000",
    },
  });
  expect(last.result).not.toHaveProperty("nextOffset");
  expect(await read({ offset: 300_000 })).toMatchObject({
    ok: true,
    result: { content: "", note: "[offset 300000 is past the end of the file (250000 lines).]" },
  });
});

it("reads a file whose contents JSON outgrows the 1 MiB response bound through its blob", async () => {
  const text = Array.from(
    { length: 30_000 },
    (_, index) => `row ${index + 1} ${"y".repeat(20)}\n`,
  ).join("");

  const blob = "b".repeat(40);
  const requests: string[] = [];

  mockFetch(async (input) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);

    if (url.pathname === `/repos/${repository}/contents/src/big.json`)
      return Response.json({
        type: "file",
        path: "src/big.json",
        sha: blob,
        encoding: "base64",
        content: btoa(text),
        size: text.length,
      });

    if (url.pathname === `/repos/${repository}/contents/src`)
      return Response.json([
        { path: "src/a.ts", type: "file", sha },
        { path: "src/big.json", type: "file", sha: blob },
      ]);

    if (url.pathname === `/repos/${repository}/git/blobs/${blob}`) return new Response(text);

    throw new Error(`Unexpected ${url}`);
  });

  expect(
    await (
      await execute({
        action: "read_file",
        repository,
        path: "src/big.json",
        ref: "main",
        offset: 3,
        limit: 2,
      })
    ).json(),
  ).toEqual({
    ok: true,
    result: {
      kind: "file",
      path: "src/big.json",
      sha: blob,
      content: `row 3 ${"y".repeat(20)}\nrow 4 ${"y".repeat(20)}\n`,
      lines: "3-4",
      nextOffset: 5,
      note: "[Showing lines 3-4. Use offset=5 to continue.]",
    },
  });
  expect(requests).toEqual([
    `/repos/${repository}/contents/src/big.json?ref=main`,
    `/repos/${repository}/contents/src?ref=main`,
    `/repos/${repository}/git/blobs/${blob}`,
  ]);

  mockFetch(async () => Response.json([{ path: "x".repeat(2_000_000), type: "file" }]));
  expect(
    await (await execute({ action: "list_files", repository, ref: "main" })).json(),
  ).toMatchObject({ ok: false, message: "Provider response exceeds 1 MiB" });
});

it("explains an unset account policy without contacting GitHub or granting any accounts", async () => {
  await connect();
  await setAccounts([]);

  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("GitHub must not be contacted"));

  const response = await (await execute({ action: "repositories" })).json();
  expect(response).toMatchObject({ ok: false, code: "accounts_unconfigured" });
  expect(JSON.stringify(response)).toContain("Accounts dolly can work in");
  expect(fetch).not.toHaveBeenCalled();
  expect(
    await (await SELF.fetch("https://worker/api/integrations/github/accounts", { headers })).json(),
  ).toEqual({ accounts: [] });
});

it("does not treat empty installation discovery as an access denial for a known repository", async () => {
  await connect();
  mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;

    if (path === "/app/installations") return Response.json([]);

    if (path === `/repos/${repository}/installation`) return Response.json({ id: 7 });

    if (path === "/app/installations/7/access_tokens")
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path === `/repos/${repository}/contents/README.md`)
      return Response.json({
        type: "file",
        path: "README.md",
        sha,
        encoding: "base64",
        content: btoa("Repository is readable"),
        size: 22,
      });
    throw new Error(`Unexpected GitHub request: ${path}`);
  });
  const discovered = await (await execute({ action: "repositories" })).json();
  expect(discovered).toMatchObject({ ok: false, code: "no_repositories_discovered" });
  expect(JSON.stringify(discovered)).toContain("workspace checkout");
  expect(
    await (
      await execute({ action: "read_file", repository, path: "README.md", ref: "main" })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "file", content: "Repository is readable" } });
});

beforeEach(async () => {
  await reset();
  const published = await env.PR_SCREENSHOTS.list();

  if (published.objects.length)
    await env.PR_SCREENSHOTS.delete(published.objects.map((object) => object.key));
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("github:connected");
    await state.storage.delete("github:pending");
    await state.storage.delete("github:webhook");
    await state.storage.delete("github:accounts");
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("discovers App repositories and durably enrolls them without changing GitHub grants", async () => {
  await connect();

  const info = {
    fullName: repository,
    defaultBranch: "develop",
    private: true,
    description: "Example project",
  };

  let repoId = 101;

  const fetch = mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path === "/app/installations")
      return Response.json([
        { id: 7, account: { login: "example" } },
        { id: 8, account: { login: "denied" } },
      ]);

    if (path === "/app/installations/7/access_tokens") {
      expect(JSON.parse(String(init?.body))).toEqual({
        ...(String(init?.body).includes('"repositories"') && { repositories: ["project"] }),
        permissions: GITHUB_APP_READ_PERMISSIONS,
      });

      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }

    if (path === `/repos/${repository}/installation`) return Response.json({ id: 7 });

    if (path.toLowerCase() === `/repos/${repository}`)
      return Response.json({ id: repoId, default_branch: info.defaultBranch });

    if (path === "/installation/repositories")
      return Response.json({
        repositories: [
          {
            full_name: repository,
            id: repoId,
            default_branch: info.defaultBranch,
            private: true,
            description: info.description,
          },
          { full_name: "denied/project" },
        ],
      });
    throw new Error(`Unexpected GitHub request: ${path}`);
  });

  const list = async (available = false) =>
    (
      await SELF.fetch(
        `https://worker/api/integrations/github/repositories${available ? "?available=true" : ""}`,
        { headers },
      )
    ).json();

  expect(await list()).toEqual({ repositories: [] });
  expect(fetch).not.toHaveBeenCalled();
  expect(await list(true)).toEqual({ repositories: [{ ...info, registered: false }] });
  expect(
    await (
      await post("/api/integrations/github/repositories", { repository: "EXAMPLE/PROJECT" })
    ).json(),
  ).toEqual({ repository: info });
  expect((await post("/api/integrations/github/repositories", { repository })).status).toBe(200);
  await abortAllDurableObjects();
  expect(await list()).toEqual({ repositories: [info] });
  expect(await list(true)).toEqual({ repositories: [{ ...info, registered: true }] });
  expect((await setWorkflowPush(repository, true)).status).toBe(200);
  expect(await list(true)).toEqual({
    repositories: [{ ...info, registered: true, allowWorkflowPush: true }],
  });
  repoId = 202;
  expect(await list(true)).toEqual({ repositories: [{ ...info, registered: true }] });
  repoId = 101;
  expect((await post("/api/integrations/github/repositories", { repository })).status).toBe(200);
  expect(await list()).toEqual({ repositories: [{ ...info, workflowPushRepositoryId: 101 }] });
  expect(
    (await post("/api/integrations/github/repositories", { repository: "denied/project" })).status,
  ).toBe(409);
  expect(
    (await post("/api/integrations/github/repositories", { repository: "../invalid" })).status,
  ).toBe(400);
  expect((await SELF.fetch("https://worker/api/integrations/github/repositories")).status).toBe(
    401,
  );

  await SELF.fetch("https://worker/api/integrations/github/accounts", {
    method: "PUT",
    headers,
    body: JSON.stringify({ accounts: [] }),
  });
  expect(await list()).toEqual({ repositories: [] });

  const removed = await SELF.fetch("https://worker/api/integrations/github/repositories", {
    method: "DELETE",
    headers,
    body: JSON.stringify({ repository }),
  });

  expect(removed.status).toBe(200);
  await SELF.fetch("https://worker/api/integrations/github/accounts", {
    method: "PUT",
    headers,
    body: JSON.stringify({ accounts: ["example"] }),
  });
  expect(await list()).toEqual({ repositories: [] });
  expect(
    (await post("/api/integrations/github/repositories", { repository, allowWorkflowPush: true }))
      .status,
  ).toBe(200);
  expect(await list()).toEqual({ repositories: [info] });
});

it("resolves enrolled short names case-insensitively and asks instead of guessing on ambiguity", async () => {
  await connect();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const entry = { defaultBranch: "main", private: true, description: null };
    await state.storage.put("github:repositories", [
      { ...entry, fullName: repository },
      { ...entry, fullName: "another-owner/project" },
      { ...entry, fullName: "example/unique" },
      { ...entry, fullName: "denied/hidden" },
    ]);

    const resolve = (name: string) =>
      Effect.runPromise(
        Effect.flatMap(GitHub, (github) => github.resolveRepository(name)).pipe(
          Effect.provide(GitHub.layer(state.storage, env)),
          Effect.catchTag("OperationError", (error) => Effect.succeed(error.message)),
        ),
      );

    expect(await resolve("UNIQUE")).toBe("example/unique");
    expect(await resolve("project")).toContain("ambiguous: example/project, another-owner/project");
    expect(await resolve("hidden")).toContain("No enrolled repository matches");
    expect(await resolve("example/project")).toBe(repository);
  });
});

it("attaches a repository by full name, short name or other casing while another repo is primary", async () => {
  await connect();
  mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (path.startsWith("/repos/")) return Response.json({ default_branch: "main" });
    throw new Error(`Unexpected GitHub path ${path}`);
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const entry = { defaultBranch: "main", private: true, description: null };
    await state.storage.put("github:repositories", [
      { ...entry, fullName: "other/primary" },
      { ...entry, fullName: "example/unique" },
    ]);

    const prepared: string[] = [];
    // SAFETY: runWorkspace calls only prepareSettled() on the sandbox stub for checkout and attach.
    vi.spyOn(agent["env"].SANDBOX, "getByName").mockImplementation(
      (name: string) =>
        ({
          prepareSettled: async () => {
            prepared.push(name);

            return { prepared: { setup: { state: "ready", updatedAt: 0 } } };
          },
        }) as never,
    );

    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const id = conversation.id;

    const run = (action: "checkout" | "attach", name: string) =>
      agent["runWorkspace"](id, { action, repository: name });

    expect(await run("checkout", "other/primary")).toMatchObject({
      repository: "other/primary",
      sandboxId: String(id),
    });

    const attached = { repository: "example/unique", sandboxId: `${id}:repo:example/unique` };

    for (const name of [
      "example/unique",
      "other/primary",
      "unique",
      "other/primary",
      "EXAMPLE/Unique",
    ]) {
      expect(await run("attach", name)).toMatchObject(
        name === "other/primary"
          ? { repository: "other/primary", sandboxId: String(id) }
          : attached,
      );
    }

    expect(prepared.at(-1)).toBe(attached.sandboxId);
    const doc = await agent["harness"].snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT);
    expect(doc?.config?.repository).toBe("other/primary");
    expect(doc?.attached?.map((item) => item.repository)).toEqual(["example/unique"]);
  });
});

it("keeps every checkout of a running turn alive until the turn ends", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const touched: string[] = [];
    // SAFETY: the turn keep-alive calls only keepAlive() on the sandbox stub.
    vi.spyOn(agent["env"].SANDBOX, "getByName").mockImplementation(
      (name: string) =>
        ({
          keepAlive: async () => {
            touched.push(name);

            return true;
          },
        }) as never,
    );

    const { id } = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(ConversationWorkspace, id);
      state.config = workspaceConfig({ repository: "other/primary" }, String(id));
      state.attached = [workspaceConfig({ repository: "example/unique" }, String(id))];
      state.activeRepository = "example/unique";
    }, BACKGROUND_CONTEXT);

    const running = (on: boolean) =>
      agent["harness"].commit(async (tx) => {
        const live = await tx.doc(LiveDoc, id);
        // SAFETY: only the presence of a run is read by the keep-alive; the ids are never used.
        live.run = on ? ({ taskId: "turn", inputs: [], turns: 0 } as never) : undefined;
      }, BACKGROUND_CONTEXT);

    await running(true);

    const both = [String(id), `${id}:repo:example/unique`];
    agent["keepTurnAlive"](id);

    await vi.waitFor(() => expect(new Set(touched)).toEqual(new Set(both)));
    touched.length = 0;
    await agent["touchTurnWorkspaces"](id);
    expect(new Set(touched)).toEqual(new Set(both));
    expect(agent["turnKeepAlives"].has(String(id))).toBe(true);

    agent["stopTurnKeepAlive"](id);
    touched.length = 0;
    await agent["touchTurnWorkspaces"](id);
    expect(touched).toEqual([]);

    agent["keepTurnAlive"](id);
    await vi.waitFor(() => expect(touched).toHaveLength(2));
    const entry = agent["turnKeepAlives"].get(String(id));

    if (entry) entry.renewed = Date.now() - 71 * 60_000;
    touched.length = 0;
    await agent["touchTurnWorkspaces"](id);
    expect(touched).toEqual([]);
    expect(agent["turnKeepAlives"].has(String(id))).toBe(false);

    agent["keepTurnAlive"](id);
    await vi.waitFor(() => expect(touched).toHaveLength(2));
    await running(false);
    touched.length = 0;
    await agent["touchTurnWorkspaces"](id);
    expect(touched).toEqual([]);
    expect(agent["turnKeepAlives"].has(String(id))).toBe(false);
  });
});

it("requires both existing API authentication gates and validates operation contracts", async () => {
  for (const path of ["/api/setup/github/callback", `/api/setup/github/${"a".repeat(43)}`])
    expect(
      (await api.request(`https://worker${path}`, {}, { ...env, ACCESS_LOCAL_DEV: "false" }))
        .status,
    ).toBe(503);

  for (const path of [
    "/api/integrations/github",
    "/api/integrations/github/setup",
    "/api/integrations/github/execute",
  ])
    expect(
      (
        await SELF.fetch(`https://worker${path}`, {
          method: path.endsWith("github") ? "GET" : "POST",
        })
      ).status,
    ).toBe(401);

  for (const operation of [
    { action: "merge_pull_request", repository },
    {
      action: "write_file",
      repository,
      branch: "refs/heads/main",
      path: "src/a.ts",
      message: "change",
      content: "x",
    },
    { action: "read_file", repository, path: "../secret", ref: "main" },
  ])
    expect((await post("/api/integrations/github/execute", { operation })).status).toBe(400);
});

it("keeps setup state through eviction, consumes it once and never returns credentials", async () => {
  const started = await start();
  expect(await start()).toEqual(started);
  await abortAllDurableObjects();
  const form = await SELF.fetch(started.url);
  expect(form.headers.get("Content-Security-Policy")).toContain("form-action https://github.com");
  const html = await form.text();
  expect(html).toContain("Create GitHub App");
  expect(html).toContain("/organizations/example/settings/apps/new");
  expect(html).not.toContain("private-client-secret");

  const fetch = mockFetch(async (url, init) => {
    expect(String(url)).toBe("https://api.github.com/app-manifests/manifest-code/conversions");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);

    return Response.json(app);
  });

  const query = `state=${started.state}&code=manifest-code`;
  expect(await callback(query)).toBe("/");

  const status = await (
    await SELF.fetch("https://worker/api/integrations/github", { headers })
  ).text();

  expect(status).toContain('"connected":true');

  for (const secret of [pem, app.client_secret, app.webhook_secret])
    expect(status).not.toContain(secret);
  expect(await callback(query)).not.toBe("/");
  expect(fetch).toHaveBeenCalledTimes(1);
  await abortAllDurableObjects();
  expect(await (await post("/api/integrations/github/setup", setup)).json()).toMatchObject({
    connected: true,
    setupUrl: null,
  });
});

it("does not consume a setup code if CI auth cannot be invalidated", async () => {
  const started = await start();
  const query = `state=${started.state}&code=manifest-code`;
  const fetch = mockFetch(async () => Response.json(app));

  const write = await runInDurableObject(env.GITHUB_INBOX.getByName(CI_AUTH_NAME), (_, state) =>
    vi.spyOn(state.storage, "put").mockRejectedValue(new Error("CI auth unavailable")),
  );

  try {
    expect(await callback(query)).toContain("CI auth unavailable");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }

  expect(await callback(query)).toBe("/");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects redirected manifest exchanges without connecting or following the redirect", async () => {
  const started = await start();

  const fetch = mockFetch(async (url, init) => {
    expect(String(url)).toBe("https://api.github.com/app-manifests/manifest-code/conversions");
    expect(init?.redirect).toBe("manual");

    return Response.json(app, {
      status: 302,
      headers: { Location: "https://attacker.example/conversions" },
    });
  });

  const result = await callback(`state=${started.state}&code=manifest-code`);
  expect(result).toContain("Provider returned HTTP 302");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(
    await (await SELF.fetch("https://worker/api/integrations/github", { headers })).json(),
  ).toEqual({ connected: false });
});

it("rejects forged, expired, and wrong-owner setup callbacks without connecting", async () => {
  const started = await start();

  const fetch = mockFetch(async () => Response.json({ ...app, owner: { login: "other" } }));

  expect(await callback(`state=${"x".repeat(43)}&code=bad`)).toContain("already used");
  expect(fetch).not.toHaveBeenCalled();
  expect(await callback(`state=${started.state}&code=wrong-owner`)).toContain("does not match");
  expect(
    await (await SELF.fetch("https://worker/api/integrations/github", { headers })).json(),
  ).toEqual({ connected: false });
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const pending = await state.storage.get<{ expires: number }>("github:pending");
    await state.storage.put("github:pending", { ...pending, expires: 0, phase: "pending" });
  });
  expect(await callback(`state=${started.state}&code=expired`)).toContain("expired");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("mints repository-scoped tokens with a valid App signature and reads UTF-8 files", async () => {
  await connect();

  const fetch = mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) {
      const jwt = new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
      const parts = jwt.split(".");

      const signature = Uint8Array.from(
        atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")),
        (char) => char.charCodeAt(0),
      );

      expect(
        await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          keys.publicKey,
          signature,
          new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
        ),
      ).toBe(true);

      return Response.json({ id: 7 });
    }

    if (path.endsWith("/access_tokens")) {
      expect(JSON.parse(String(init?.body))).toEqual({
        repositories: ["project"],
        permissions: GITHUB_APP_READ_PERMISSIONS,
      });

      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }

    expect(path).toBe("/repos/example/project/contents/src/main.ts");

    if (!new Headers(init?.headers).has("Authorization"))
      return Response.json({ message: "Not Found" }, { status: 404 });
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer private-installation-token",
    );

    return Response.json({
      type: "file",
      path: "src/main.ts",
      sha,
      encoding: "base64",
      content: btoa("export const answer = 42;"),
      size: 25,
    });
  });

  const operation = { action: "read_file", repository, path: "src/main.ts", ref: "main" } as const;
  const result = await (await execute(operation)).json();
  expect(result).toEqual({
    ok: true,
    result: { kind: "file", path: "src/main.ts", sha, content: "export const answer = 42;" },
  });
  expect(await (await execute(operation)).json()).toEqual(result);
  expect(fetch).toHaveBeenCalledTimes(7);
  fetch.mockImplementation(async () => Response.json({ message: "Not Found" }, { status: 404 }));
  expect(await (await execute({ ...operation, repository: "other/project" })).text()).toContain(
    "HTTP 404",
  );

  expect(fetch).toHaveBeenCalledTimes(9);
});

it("creates only feature branches, preserves optimistic file writes, and opens but never merges PRs", async () => {
  await connect();
  const writes: string[] = [];
  let defaultBranch = "main";
  mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path === "/repos/example/project")
      return Response.json({ default_branch: defaultBranch, private: true });

    if (init?.method !== "GET") writes.push(`${init?.method} ${path}`);

    if (path.endsWith("/git/ref/heads/main") || path.endsWith("/git/refs"))
      return Response.json({ object: { sha } });

    if (path.includes("/contents/")) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        branch: "dolly/fix",
        sha,
        content: btoa("changed"),
      });

      return Response.json({ commit: { sha } });
    }

    if (path.endsWith("/pulls"))
      return Response.json({ number: 8, html_url: "https://github.com/example/project/pull/8" });
    throw new Error(`Unexpected GitHub path ${path}`);
  });
  expect(
    await (
      await execute({ action: "create_branch", repository, base: "main", branch: "dolly/fix" })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "branch" } });
  expect(
    await (
      await execute({
        action: "write_file",
        repository,
        branch: "dolly/fix",
        path: "src/main.ts",
        sha,
        content: "changed",
        message: "Fix",
      })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "commit" } });
  expect(
    await (
      await execute({
        action: "open_pull_request",
        repository,
        branch: "dolly/fix",
        base: "main",
        title: "Fix",
        body: "Details",
      })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 8 } });
  expect(
    await (
      await execute({
        action: "write_file",
        repository,
        branch: "dolly/fix",
        path: ".github/workflows/check.yml",
        sha,
        content: "changed",
        message: "Fix",
      })
    ).json(),
  ).toMatchObject({ ok: false, code: "workflow_denied" });

  defaultBranch = "dolly/fix";
  expect(
    await (
      await execute({
        action: "write_file",
        repository,
        branch: "dolly/fix",
        path: "a.ts",
        sha,
        content: "change",
        message: "Fix",
      })
    ).json(),
  ).toMatchObject({ ok: false, code: "default_branch" });
  expect(writes).toEqual([
    "POST /repos/example/project/git/refs",
    "PUT /repos/example/project/contents/src/main.ts",
    "POST /repos/example/project/pulls",
  ]);
});

it.each(["x".repeat(32_769), "漢".repeat(16_384), "漢🙂".repeat(65_536), ""])(
  "writes UTF-8 files without a dolly content-size limit (%#)",
  async (content) => {
    await connect();
    const writes: unknown[] = [];
    mockFetch(async (url, init) => {
      const path = new URL(String(url)).pathname;

      if (path.endsWith("/installation")) return Response.json({ id: 7 });

      if (path.endsWith("/access_tokens"))
        return Response.json({
          token: "private-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });

      if (path === "/repos/example/project")
        return Response.json({ default_branch: "main", private: true });

      if (path === "/repos/example/project/contents/large.txt" && init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)));

        return Response.json({ commit: { sha } });
      }

      throw new Error(`Unexpected GitHub path ${path}`);
    });

    expect(
      await (
        await execute({
          action: "write_file",
          repository,
          branch: "dolly/fix",
          path: "large.txt",
          sha,
          content,
          message: "Write file",
        })
      ).json(),
    ).toEqual({ ok: true, result: { kind: "commit", sha } });
    expect(writes).toEqual([
      {
        branch: "dolly/fix",
        sha,
        message: "Write file",
        content: Buffer.from(content).toString("base64"),
      },
    ]);
  },
);

it("rejects expired installation tokens, bounds responses and removes credentials from fetch failures", async () => {
  await connect();
  const operation = { action: "read_file", repository, ref: "main", path: "a.ts" } as const;
  let mode = "expired";

  const fetch = mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.includes("/contents/") && !new Headers(init?.headers).has("Authorization"))
      return Response.json({ message: "Not Found" }, { status: 404 });

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(mode === "expired" ? 0 : Date.now() + 3_600_000).toISOString(),
      });

    if (mode === "large") return new Response("x".repeat(1_048_577));
    throw new Error(
      `Connection failed using ${new Headers(init?.headers).get("authorization")?.slice(7)}`,
    );
  });

  expect(await (await execute(operation)).text()).toContain(
    "expired or invalid installation token",
  );
  expect(fetch).toHaveBeenCalledTimes(4);
  mode = "large";
  expect(await (await execute(operation)).text()).toContain("exceeds 1 MiB");
  mode = "failure";
  const result = await (await execute(operation)).text();
  expect(result).toContain("Connection failed using [redacted]");
  expect(result).not.toContain("private-installation-token");
});

it("runs the registered github tool through Pi and persists its result without App secrets", async () => {
  await connect();
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  let requests = 0;
  mockFetch(async (url) => {
    if (new URL(String(url)).pathname === "/app/installations")
      return Response.json([{ id: 7, account: { login: "example" } }]);

    if (new URL(String(url)).pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (new URL(String(url)).pathname === "/installation/repositories")
      return Response.json({ repositories: [{ full_name: repository }] });
    expect(String(url)).toContain("api.openai.com");

    const item =
      requests++ === 0
        ? {
            type: "function_call",
            id: "fc_github",
            call_id: "call_github",
            name: "github",
            arguments: JSON.stringify({ operation: { action: "repositories" } }),
          }
        : {
            type: "message",
            id: "msg_github",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "Approved repository: example/project",
                annotations: [],
              },
            ],
          };

    const events = [
      {
        type: "response.created",
        response: { id: "resp_github", status: "in_progress", output: [] },
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_github",
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const created = await (await post("/api/sessions", {})).json<{ id: string }>();

  try {
    expect(
      (
        await post(`/api/sessions/${created.id}/messages`, {
          content: "List approved repositories",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(async () =>
        (await SELF.fetch(`https://worker/api/sessions/${created.id}`, { headers })).text(),
      )
      .toContain("Approved repository: example/project");

    const transcript = await (
      await SELF.fetch(`https://worker/api/sessions/${created.id}`, { headers })
    ).text();

    const decoded = JSON.parse(transcript);
    expect(decoded.entries).toContainEqual(
      expect.objectContaining({
        model: [
          expect.objectContaining({
            role: "toolResult",
            toolName: "github",
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  result: { kind: "repositories", repositories: [repository] },
                }),
              },
            ],
          }),
        ],
      }),
    );
    expect(transcript).not.toContain("private-client-secret");
    expect(transcript).not.toContain("PRIVATE KEY");
    expect(requests).toBe(2);
    await abortAllDurableObjects();
    expect(
      await (await SELF.fetch(`https://worker/api/sessions/${created.id}`, { headers })).text(),
    ).toContain("Approved repository: example/project");
  } finally {
    await post(`/api/sessions/${created.id}/abort`, {});
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.delete("credential:openai");
    });
  }
});

it("enables ingress in the manifest and configures allowed senders without replacing App credentials", async () => {
  const started = await start();
  const form = await (await SELF.fetch(started.url)).text();
  expect(form).toContain("https://ingress.example/hooks/github");
  expect(form).toContain("issue_comment");
  mockFetch(async () => Response.json(app));
  expect(await callback(`state=${started.state}&code=manifest-code`)).toBe("/");
  vi.restoreAllMocks();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("github:webhook")).toEqual({
      secret: app.webhook_secret,
      senders: [],
    });
  });

  await runInDurableObject(env.GITHUB_INBOX.getByName(CI_AUTH_NAME), async (_, state) => {
    expect(await state.storage.get(CI_AUTH_KEY)).toMatchObject({
      snapshot: { version: 1, app: { id: app.id, pem }, secret: app.webhook_secret },
    });
  });

  let subscribed = true;

  const fetch = mockFetch(async (url) => {
    expect(String(url)).toBe("https://api.github.com/app");

    return Response.json({
      id: 7,
      permissions: { issues: "read" },
      events: subscribed ? ["issue_comment"] : [],
    });
  });

  const configure = () =>
    SELF.fetch("https://worker/api/integrations/github/webhook", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        senders: ["trusted", ...Array.from({ length: 16 }, (_, i) => `trusted-${i}`)],
      }),
    });

  expect((await configure()).status).toBe(200);
  expect((await configure()).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(2);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const connected = await state.storage.get<{ app: { pem: string; webhook_secret: string } }>(
      "github:connected",
    );

    expect(connected?.app.pem).toBe(pem);

    const profile = await state.storage.get<{
      secret: string;
      senders: string[];
    }>("github:webhook");

    expect(profile?.secret).toBe(app.webhook_secret);
    expect(profile?.senders).toHaveLength(17);
  });

  const cleared = await SELF.fetch("https://worker/api/integrations/github/webhook", {
    method: "PUT",
    headers,
    body: JSON.stringify({ senders: [] }),
  });

  expect(await cleared.json()).toMatchObject({ configured: true, senders: [] });
  expect(
    await (await SELF.fetch("https://worker/api/integrations/github", { headers })).json(),
  ).toMatchObject({ senders: [] });
  expect((await configure()).status).toBe(200);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:connected", {
      app: { id: app.id, slug: app.slug, pem, owner: app.owner },
      repositories: [repository],
    });
    await state.storage.delete("github:webhook");
  });
  expect((await configure()).status).toBe(409);
  expect(
    (
      await SELF.fetch("https://worker/api/integrations/github/webhook", {
        method: "PUT",
        headers,
        body: JSON.stringify({ senders: ["trusted"], secret: app.webhook_secret }),
      })
    ).status,
  ).toBe(200);
  expect((await configure()).status).toBe(200);

  subscribed = false;
  expect((await configure()).status).toBe(409);
  expect(
    (
      await SELF.fetch("https://worker/api/integrations/github/webhook", {
        method: "PUT",
        body: "{}",
      })
    ).status,
  ).toBe(401);
});

it("accepts more than sixteen explicitly approved repositories", async () => {
  const repositories = Array.from({ length: 17 }, (_, i) => `example/project-${i}`);
  const response = await post("/api/integrations/github/setup", { ...setup, repositories });
  expect(response.status).toBe(200);
  const result = await response.json<{ setupUrl: string }>();
  const form = await SELF.fetch(result.setupUrl);
  expect(form.status).toBe(200);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const pending = await state.storage.get<{ setup: { repositories: string[] } }>(
      "github:pending",
    );

    expect(pending?.setup.repositories).toEqual(repositories);
  });
  expect(
    (await post("/api/integrations/github/setup", { ...setup, repositories: [] })).status,
  ).toBe(400);
});

it("discovers repositories across App installations and paginates GitHub's repository list", async () => {
  await connect();

  const first = Array.from({ length: 100 }, (_, i) => ({
    full_name: `another-owner/project-${i}`,
  }));

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname === "/app/installations")
      return Response.json([
        { id: 7, account: { login: "another-owner" } },
        { id: 8, account: { login: "third-owner" } },
      ]);

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: url.pathname.includes("/7/") ? "installation-seven" : "installation-eight",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    expect(url.pathname).toBe("/installation/repositories");

    if (url.searchParams.get("page") === "2")
      return Response.json({ repositories: [{ full_name: "third-owner/newly-granted" }] });

    return Response.json({ repositories: first });
  });

  const result = await (
    await execute({ action: "repositories" })
  ).json<{ ok: boolean; result: { repositories: string[] } }>();

  expect(result.ok).toBe(true);
  expect(result.result.repositories).toContain("another-owner/project-99");
  expect(result.result.repositories).toContain("third-owner/newly-granted");
});

type GuardCall = { guard: "token" | "facts" | "policy"; host: string };

const tokenCalls = (calls: readonly GuardCall[]) =>
  calls.flatMap((call) => (call.guard === "token" ? [call.host] : []));

async function gitSandbox(config: WorkspaceConfig, agent: string | null = "owner") {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const calls: GuardCall[] = [];

  await runInDurableObject(sandbox, async (instance, state) => {
    await state.storage.put("workspace", config);

    if (agent !== null) await state.storage.put("workspace:agent", agent);

    const mint = instance["mintGrant"].bind(instance);
    const facts = instance["mintFacts"].bind(instance);
    const policy = instance["mintPolicy"].bind(instance);

    instance["mintGrant"] = (host: string, input: GitGrantRequest) => {
      calls.push({ guard: "token", host });

      return mint(host, input);
    };

    instance["mintFacts"] = (host: string, input: GitFactsRequest) => {
      calls.push({ guard: "facts", host });

      return facts(host, input);
    };

    instance["mintPolicy"] = (host: string, input: GitFactsRequest) => {
      calls.push({ guard: "policy", host });

      return policy(host, input);
    };
  });

  return { sandbox, calls };
}

async function gitRequest(
  sandbox: DurableObjectStub<Sandbox>,
  config: WorkspaceConfig,
  request: Request,
) {
  // SAFETY: src/index.ts exports WorkspaceOutbound; mint its loopback as the Sandbox does.
  const loopback = entrypoints as Cloudflare.Exports & {
    WorkspaceOutbound: LoopbackForExport<typeof WorkspaceOutbound>;
  };

  const response = await loopback
    .WorkspaceOutbound({ props: { ...config, sandbox: String(sandbox.id) } })
    .fetch(request);

  return {
    status: response.status,
    contentType: response.headers.get("Content-Type"),
    text: await response.text(),
  };
}

it("brokers Git requests through the sandbox's outbound without exposing credentials or allowing default branch updates", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "42");
  const { sandbox, calls } = await gitSandbox(config);
  let upstream = 0;
  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        `Basic ${btoa("x-access-token:private-installation-token")}`,
      );
      expect(init?.redirect).toBe("manual");

      return new Response("Git response without credentials");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const read = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(read.text).toBe("Git response without credentials");

  for (const branch of ["main", "dolly/someone-else", config.branch]) {
    const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${branch}\0report-status\n`;
    const body = (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK";

    const response = await gitRequest(
      sandbox,
      config,
      new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
        method: "POST",
        body,
      }),
    );

    expect(response.status).toBe(branch === "main" ? 403 : 200);
  }

  expect(upstream).toBe(3);

  expect(tokenCalls(calls)).toEqual(["owner", "owner"]);
});

it("lets a session push and force-push any branch but the default one", async () => {
  await connect();

  const config = workspaceConfig({ repository: "another-owner/project" }, "42");

  let upstream = 0;
  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });
  const { sandbox } = await gitSandbox(config);

  const push = async (branch: string, next = "b".repeat(40)) => {
    const command = `${"a".repeat(40)} ${next} refs/heads/${branch}\0report-status\n`;
    const body = (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK";

    const { status, text } = await gitRequest(
      sandbox,
      config,
      new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
        method: "POST",
        body,
      }),
    );

    return { status, text };
  };

  for (const branch of ["investigate-audit-headers-null", "dolly/session-7", "other-feature"])
    expect(await push(branch)).toEqual({ status: 200, text: "Git response" });

  const refused = {
    status: 403,
    text: "Pushes may update any branch except the default branch (main), and may not delete branches or push tags",
  };

  expect(await push("main")).toEqual(refused);
  expect(await push("other-feature", "0".repeat(40))).toEqual(refused);
  expect(upstream).toBe(3);
});

it("lets a shallow checkout push a new branch, and shows git why other pushes are refused", async () => {
  await connect();

  const config = workspaceConfig({ repository: "another-owner/project" }, "42");

  const forwarded: string[] = [];
  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      forwarded.push(await new Response(init?.body).text());

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });
  const { sandbox } = await gitSandbox(config);
  const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
  const shallow = pkt(`shallow ${"c".repeat(40)}\n`);

  const create = (ref: string) =>
    pkt(
      `${"0".repeat(40)} ${"b".repeat(40)} ${ref}\0 report-status-v2 side-band-64k quiet object-format=sha1 agent=git/2.47.3`,
    );

  const send = async (body: string) => {
    const response = await gitRequest(
      sandbox,
      config,
      new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
        method: "POST",
        body,
      }),
    );

    return { status: response.status, type: response.contentType, text: response.text };
  };

  const push = shallow + create("refs/heads/dolly/session-42") + "0000PACK" + "x".repeat(70_000);
  expect(await send("0000")).toMatchObject({ status: 200, text: "Git response" });
  expect(await send(push)).toMatchObject({ status: 200, text: "Git response" });
  expect(forwarded).toEqual(["0000", push]);

  const reason =
    "Pushes may update any branch except the default branch (main), and may not delete branches or push tags";

  const refused = {
    status: 200,
    type: "application/x-git-receive-pack-result",
    text: pkt(`\x03${reason}\n`),
  };

  for (const body of [
    shallow + create("refs/heads/main") + "0000PACK",
    shallow + create("refs/tags/v1") + "0000PACK",
    shallow +
      pkt(`${"a".repeat(40)} ${"0".repeat(40)} refs/heads/feature\0 report-status side-band-64k`) +
      "0000",
  ])
    expect(await send(body)).toEqual(refused);

  expect(await send("0000PACK")).toMatchObject({ status: 403, text: reason });
  expect(forwarded).toHaveLength(2);
});

it("keeps a read-only session from changing repositories", async () => {
  await connect();

  const config = workspaceConfig({ repository: "another-owner/project" }, "43", { readOnly: true });

  const upstream: string[] = [];
  const api: string[] = [];
  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream.push(url.pathname + url.search);

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    api.push(url.pathname);

    return Response.json({ default_branch: "main" });
  });
  const agent = env.AGENT.getByName("owner");
  const { sandbox, calls } = await gitSandbox(config);

  const fetched = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(fetched.text).toBe("Git response");

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  for (const request of [
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    }),
  ]) {
    const response = await gitRequest(sandbox, config, request);

    expect(response.status).toBe(403);
    expect(response.text).toContain("This session is read-only");
  }

  expect(tokenCalls(calls)).toEqual(["owner"]);

  expect(upstream).toEqual(["/another-owner/project.git/info/refs?service=git-upload-pack"]);
  api.length = 0;

  await runInDurableObject(agent, async (instance) => {
    const harness = instance["harness"];

    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await harness.commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, conversation.id)).config = config;
    }, BACKGROUND_CONTEXT);

    const refused = { ok: false, code: "read_only" };

    for (const operation of [
      {
        action: "open_pull_request" as const,
        repository: "another-owner/project",
        branch: config.branch,
        base: "main",
        title: "Change",
        body: "Details",
      },
      {
        action: "update_pull_request" as const,
        repository: "another-owner/project",
        number: 8,
        title: "Renamed",
      },
      {
        action: "close_pull_request" as const,
        repository: "another-owner/project",
        number: 8,
        comment: "Superseded by #9",
      },
      {
        action: "write_file" as const,
        repository: "another-owner/project",
        branch: config.branch,
        path: "README.md",
        content: "changed",
        message: "Change",
      },
    ])
      expect(await instance["githubForSession"](conversation.id, { operation })).toMatchObject(
        refused,
      );

    for (const input of [
      { action: "commit" as const, message: "Change" },
      { action: "push" as const },
      { action: "open_pull_request" as const, title: "Change", body: "Details" },
    ])
      expect(await instance["runWorkspace"](conversation.id, input)).toMatchObject(refused);

    await harness.commit(async (tx) => {
      pinReviewWorkspace(
        await tx.doc(ConversationWorkspace, conversation.id),
        "another-owner/project",
        8,
        sha,
        "43",
      );
    }, BACKGROUND_CONTEXT);

    expect(
      await instance["githubForSession"](conversation.id, {
        operation: { ...closePull, repository: "another-owner/project", comment: closeComment },
      }),
    ).toMatchObject(refused);

    expect(api).toEqual([]);

    expect(
      await instance["githubForSession"](conversation.id, {
        operation: { action: "read_pull_request", repository: "another-owner/project", number: 8 },
      }),
    ).not.toMatchObject(refused);
    expect(api).toContain("/repos/another-owner/project/pulls/8");

    expect(
      await instance["githubForSession"](conversation.id, {
        operation: {
          action: "list_pull_request_images",
          repository: "another-owner/project",
          number: 8,
        },
      }),
    ).not.toMatchObject(refused);
    expect(api).toContain("/repos/another-owner/project/issues/8/comments");
  });
});

async function setAccounts(accounts: string[]) {
  return SELF.fetch("https://worker/api/integrations/github/accounts", {
    method: "PUT",
    headers,
    body: JSON.stringify({ accounts }),
  });
}

it("persists a user-configured account allowlist, validates it, and defaults to deny all", async () => {
  const url = "https://worker/api/integrations/github/accounts";
  expect((await SELF.fetch(url)).status).toBe(401);
  expect((await SELF.fetch(url, { method: "PUT", body: '{"accounts":[]}' })).status).toBe(401);
  expect(await (await SELF.fetch(url, { headers })).json()).toEqual({ accounts: [] });
  expect((await setAccounts(["not/an-account"])).status).toBe(400);
  expect(await (await setAccounts(["Example", "EXAMPLE", "another-owner"])).json()).toEqual({
    accounts: ["example", "another-owner"],
  });
  await abortAllDurableObjects();
  expect(await (await SELF.fetch(url, { headers })).json()).toEqual({
    accounts: ["example", "another-owner"],
  });
  expect(await (await setAccounts([])).json()).toEqual({ accounts: [] });
});

it("skips disallowed installations before minting tokens and continues pagination", async () => {
  await connect();
  await setAccounts(["EXAMPLE"]);

  const blocked = Array.from({ length: 100 }, (_, i) => ({
    id: i + 100,
    account: { login: "stranger" },
  }));

  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname === "/app/installations")
      return Response.json(
        url.searchParams.get("page") === "1" ? blocked : [{ id: 7, account: { login: "Example" } }],
      );

    if (url.pathname.endsWith("/access_tokens")) {
      expect(url.pathname).toBe("/app/installations/7/access_tokens");

      return Response.json({
        token: "allowed-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }

    expect(url.pathname).toBe("/installation/repositories");

    return Response.json({
      repositories: [{ full_name: repository }, { full_name: "stranger/hidden" }],
    });
  });

  expect(await (await execute({ action: "repositories" })).json()).toEqual({
    ok: true,
    result: { kind: "repositories", repositories: [repository] },
  });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("blocks revoked accounts from authenticated reads, writes, and Git transport", async () => {
  await connect();

  const fetch = mockFetch(async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (
      (path.includes("/contents/") || path === `/repos/${repository}`) &&
      !new Headers(init?.headers).has("Authorization")
    )
      return Response.json({ message: "Not Found" }, { status: 404 });

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "cached-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({
      type: "file",
      path: "README.md",
      sha,
      encoding: "base64",
      content: btoa("hello"),
      size: 5,
    });
  });

  const operation = { action: "read_file" as const, repository, path: "README.md", ref: "main" };
  expect(await (await execute(operation)).json()).toMatchObject({ ok: true });
  await setAccounts([]);
  fetch.mockClear();

  expect(await (await execute(operation)).json()).toMatchObject({
    ok: false,
    message: "Provider returned HTTP 404: Not Found",
  });

  expect(fetch).toHaveBeenCalledTimes(2);

  for (const [, init] of fetch.mock.calls)
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  fetch.mockClear();

  for (const op of [
    { action: "create_branch" as const, repository, branch: "dolly/test", base: "main" },
    {
      action: "write_file" as const,
      repository,
      branch: "dolly/test",
      path: "README.md",
      content: "change",
      message: "Update",
    },
    {
      action: "open_pull_request" as const,
      repository,
      branch: "dolly/test",
      base: "main",
      title: "Update",
      body: "Details",
    },
    { action: "update_pull_request" as const, repository, number: 8, body: "Details" },
  ]) {
    expect(await (await execute(op)).json()).toMatchObject({
      ok: false,
      message:
        "GitHub repository owner is not allowed. Add example to Settings → Accounts dolly can work in. Installing the GitHub App alone does not set this allowlist.",
    });
  }

  const config = workspaceConfig({ repository }, "policy");
  const { sandbox, calls } = await gitSandbox(config);

  const response = await gitRequest(
    sandbox,
    config,
    new Request(`http://github.workspace/${repository}.git/info/refs?service=git-upload-pack`),
  );

  expect(response.status).toBe(502);
  expect(fetch).not.toHaveBeenCalled();

  expect(tokenCalls(calls)).toEqual(["owner"]);
});

const head = "b".repeat(40);

const pullDetails = {
  number: 49,
  html_url: "https://github.com/example/project/pull/49",
  title: "Add feature",
  body: "Description",
  state: "open",
  draft: false,
  mergeable: false,
  mergeable_state: "dirty",
  user: { login: "author" },
  base: { ref: "main", sha },
  head: { ref: "feature", sha: head, repo: { full_name: "example/project" } },
  labels: [{ name: "enhancement" }],
  requested_reviewers: [{ login: "reviewer" }],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
};

it("reads public pull requests, files, comment threads and checks anonymously", async () => {
  let checksGone = false;

  const fetch = mockFetch(async (url, init) => {
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    const { pathname, searchParams } = new URL(String(url));

    if (pathname === "/repos/example/project/pulls/49") return Response.json(pullDetails);

    if (pathname === "/repos/example/project") return Response.json({ private: false });

    if (
      pathname === "/repos/example/project/pulls/50" ||
      (checksGone && pathname.endsWith(`/commits/${head}/check-runs`))
    )
      return Response.json({ message: "Not Found" }, { status: 404 });

    if (pathname.endsWith("/pulls/49/files"))
      return Response.json(
        Array.from({ length: 30 }, (_, index) => ({
          filename: `f${index}.ts`,
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: `@@ -1 +1 @@\n+${"x".repeat(index === 0 ? 50_000 : 10)}`,
        })),
      );

    if (pathname.endsWith("/issues/49/comments"))
      return Response.json([{ id: 1, user: { login: "a" }, body: "hi", html_url: "u1" }]);

    if (pathname.endsWith("/pulls/49/comments")) {
      expect(searchParams.get("page")).toBe("1");

      return Response.json([
        {
          id: 10,
          user: { login: "a" },
          body: "nit",
          path: "f.ts",
          line: 3,
          side: "RIGHT",
          html_url: "u10",
        },
        {
          id: 11,
          user: { login: "b" },
          body: "ok",
          path: "f.ts",
          line: null,
          in_reply_to_id: 10,
          html_url: "u11",
        },
      ]);
    }

    if (pathname.endsWith("/pulls/49/reviews"))
      return Response.json([
        { id: 5, user: { login: "r" }, body: "", state: "APPROVED", commit_id: sha },
      ]);

    if (pathname.endsWith(`/commits/${head}/check-runs`))
      return Response.json({
        check_runs: [
          {
            id: 1,
            name: "test",
            status: "completed",
            conclusion: "failure",
            details_url: "d",
            app: { slug: "github-actions", name: "GitHub Actions" },
            output: { title: "Process completed with exit code 1.", summary: null },
          },
          {
            id: 2,
            name: "Workers Builds: secret-app",
            status: "completed",
            conclusion: "failure",
            details_url: "https://dash.example/builds/2",
            app: { slug: "cloudflare-workers-and-pages", name: "Cloudflare Workers and Pages" },
            output: { title: "Build failed", summary: `Build failed\n${"x".repeat(3_000)}` },
          },
          {
            id: 3,
            name: "deploy preview",
            status: "completed",
            conclusion: "success",
            app: { slug: "example-deployer", name: "Example Deployer" },
            output: { title: "Deployed", summary: "ok" },
          },
        ],
      });

    if (pathname.endsWith(`/commits/${head}/status`))
      return Response.json({ state: "success", statuses: [{ context: "ci", state: "success" }] });
    throw new Error(`Unexpected GitHub path ${pathname}`);
  });

  const number = 49;

  expect(
    await (await execute({ action: "read_pull_request", repository, number })).json(),
  ).toMatchObject({
    ok: true,
    result: {
      kind: "pull_request_details",
      data: {
        author: "author",
        head: { ref: "feature", sha: head, repository: "example/project" },
        mergeable: false,
        mergeable_state: "dirty",
        mergeability: "conflicting",
        labels: ["enhancement"],
        requested_reviewers: ["reviewer"],
      },
    },
  });

  const files = await (
    await execute({ action: "list_pull_request_files", repository, number })
  ).json<{ result: { data: { next_page: number; files: Array<{ patch_truncated: boolean }> } } }>();

  expect(files.result.data.next_page).toBe(2);
  expect(files.result.data.files[0].patch_truncated).toBe(true);
  expect(files.result.data.files[1].patch_truncated).toBe(false);

  expect(
    await (await execute({ action: "list_pull_request_comments", repository, number })).json(),
  ).toMatchObject({
    ok: true,
    result: {
      data: {
        next_page: null,
        pages: 1,
        counts: { discussion: 1, reviews: 1, threads: 1, unresolved_threads: null },

        items: [
          {
            type: "thread",
            id: 10,
            path: "f.ts",
            line: 3,
            resolved: null,
            outdated: false,
            comments: [{ id: 10 }, { id: 11 }],
          },
          { type: "review", id: 5, state: "APPROVED" },
          { type: "comment", id: 1, body: "hi" },
        ],
      },
    },
  });
  expect(
    await (await execute({ action: "read_pull_request_checks", repository, number })).json(),
  ).toMatchObject({
    ok: true,
    result: {
      data: {
        head_sha: head,
        combined_state: "success",
        check_runs: [
          {
            id: 2,
            name: "Workers Builds: secret-app",
            conclusion: "failure",
            details_url: "https://dash.example/builds/2",
            app: { slug: "cloudflare-workers-and-pages", name: "Cloudflare Workers and Pages" },
            output: { title: "Build failed", summary: expect.stringMatching(/^Build failed\n/) },
            hint: expect.stringContaining("read_job_log reads only GitHub Actions jobs"),
          },
          {
            id: 1,
            name: "test",
            conclusion: "failure",
            app: { slug: "github-actions", name: "GitHub Actions" },
            output: { title: "Process completed with exit code 1.", summary: null },
          },
          { id: 3, conclusion: "success", output: { summary: "ok" } },
        ],
      },
    },
  });

  const checks = await (
    await execute({ action: "read_pull_request_checks", repository, number })
  ).json<{
    result: { data: { check_runs: Array<{ hint?: string; output: { summary: string | null } }> } };
  }>();

  const [workers, actions, deploy] = checks.result.data.check_runs;

  expect(actions).not.toHaveProperty("hint");
  expect(deploy).not.toHaveProperty("hint");
  expect(workers.hint).toContain("Cloudflare Workers and Pages");
  expect(workers.hint).toContain("connected MCP server");

  expect(
    workers.output.summary?.startsWith(`Build failed\n${"x".repeat(1_487)}\n…[truncated`),
  ).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(11);

  expect(
    await (await execute({ action: "read_pull_request_checks", repository, number: 50 })).json(),
  ).toEqual({ ok: false, code: "not_found", message: "example/project has no pull request #50" });

  checksGone = true;
  expect(
    await (await execute({ action: "read_pull_request_checks", repository, number })).json(),
  ).toMatchObject({ ok: false, code: "provider_error", message: expect.stringContaining("404") });
});

it("keeps failed checks and the whole inventory in a checks reply with many long summaries", async () => {
  const passing = Array.from({ length: 35 }, (_, index) => ({
    id: 100 + index,
    name: `preview ${index}`,
    status: "completed",
    conclusion: "success",
    details_url: `https://deploy.example/${index}`,
    app: { slug: "example-deployer", name: "Example Deployer" },
    output: { title: "Deployed", summary: "y".repeat(5_000) },
  }));

  mockFetch(async (url) => {
    const { pathname } = new URL(String(url));

    if (pathname === "/repos/example/project/pulls/49") return Response.json(pullDetails);

    if (pathname === "/repos/example/project") return Response.json({ private: false });

    if (pathname.endsWith(`/commits/${head}/check-runs`))
      return Response.json({
        check_runs: [
          ...passing,
          {
            id: 7,
            name: "Workers Builds: secret-app",
            status: "completed",
            conclusion: "failure",
            app: { slug: "cloudflare-workers-and-pages", name: "Cloudflare Workers and Pages" },
            output: { title: "t".repeat(1_000), summary: "z".repeat(5_000) },
          },
        ],
      });

    if (pathname.endsWith(`/commits/${head}/status`))
      return Response.json({ state: "success", statuses: [{ context: "ci", state: "success" }] });
    throw new Error(`Unexpected GitHub path ${pathname}`);
  });

  const reply = await (
    await execute({ action: "read_pull_request_checks", repository, number: 49 })
  ).text();

  expect(new TextEncoder().encode(reply).length).toBeLessThan(30_000);

  const checks = JSON.parse(reply).result.data.check_runs;

  expect(checks).toHaveLength(36);
  expect(checks[0]).toMatchObject({
    id: 7,
    output: { summary: expect.stringMatching(/^z{1500}\n…\[truncated/) },
    hint: expect.stringContaining("read_job_log reads only GitHub Actions jobs"),
  });
  expect(checks[0].output.title).toMatch(/^t{200}\n…\[truncated/);

  expect(checks.at(-1)).toMatchObject({
    id: 134,
    output: { title: "Deployed", summary: null, summary_omitted: true },
  });
});

const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();

type Conversation = {
  discussion?: unknown[];
  inline?: Array<{ id: number; in_reply_to_id?: number }>;
  reviews?: unknown[];

  resolved?: Map<number, boolean>;

  failing?: string;
};

async function serveConversation(conversation: Conversation) {
  await connect();
  const calls = { rest: 0, graphql: 0 };

  mockFetch(async (url) => {
    const { pathname, searchParams } = new URL(String(url));
    const page = Number(searchParams.get("page"));
    const size = Number(searchParams.get("per_page"));
    const slice = (list: unknown[] = []) => list.slice((page - 1) * size, page * size);

    if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "read-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (pathname === "/repos/example/project") return Response.json({ private: false });

    if (pathname === "/graphql") {
      calls.graphql++;
      const roots = (conversation.inline ?? []).filter((comment) => !comment.in_reply_to_id);

      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: roots
                  .filter((root) => conversation.resolved?.has(root.id) ?? true)
                  .map((root) => ({
                    isResolved: conversation.resolved?.get(root.id) ?? true,
                    isOutdated: false,
                    comments: { nodes: [{ fullDatabaseId: String(root.id) }] },
                  })),
              },
            },
          },
        },
      });
    }

    calls.rest++;

    if (conversation.failing && pathname.endsWith(conversation.failing) && page === 2)
      return Response.json({ message: "Server Error" }, { status: 500 });

    if (pathname.endsWith("/issues/50/comments"))
      return Response.json(slice(conversation.discussion));

    if (pathname.endsWith("/pulls/50/comments")) return Response.json(slice(conversation.inline));

    if (pathname.endsWith("/pulls/50/reviews")) return Response.json(slice(conversation.reviews));

    throw new Error(`Unexpected GitHub path ${pathname}`);
  });

  return calls;
}

type CommentsPage = {
  ok: boolean;
  message?: string;
  result: {
    data: {
      cursor: string;
      next_page: number | null;
      pages: number;
      counts: Record<string, number | null>;
      note: string;
      items: Array<{
        type: string;
        id: number;
        resolved?: boolean | null;
        part?: number;
        parts?: number;
        body?: string;
        trusted?: boolean;
        comments?: Array<{ id: number; body: string; body_part?: number; trusted?: boolean }>;
      }>;
    };
  };
};

async function readComments(
  options: { page?: number; cursor?: string; filter?: "unresolved"; number?: number } = {},
) {
  const response = await execute({
    action: "list_pull_request_comments",
    repository,
    number: options.number ?? 50,
    ...(options.page && { page: options.page }),
    ...(options.cursor && { cursor: options.cursor }),
    ...(options.filter && { filter: options.filter }),
  });

  const text = await response.text();

  expect(new TextEncoder().encode(text).length).toBeLessThan(48_000);

  // SAFETY: the tool's reply for this action has this shape; the assertions check it.
  return JSON.parse(text) as CommentsPage;
}

async function readAllComments(filter?: "unresolved") {
  const first = await readComments({ filter });
  const items = [...first.result.data.items];
  let next = first.result.data.next_page;

  while (next) {
    const { data }: CommentsPage["result"] = (
      await readComments({ page: next, cursor: first.result.data.cursor })
    ).result;

    items.push(...data.items);
    next = data.next_page;
  }

  return { first: first.result.data, items };
}

it("reads a long PR conversation once, then pages it newest first by cursor", async () => {
  const inline = Array.from({ length: 120 }, (_, index) => ({
    id: index + 1,
    user: { login: "reviewer[bot]" },
    body: `finding ${index + 1} ${"x".repeat(1_000)}`,
    path: "src/a.ts",
    line: index + 1,
    side: "RIGHT",
    pull_request_review_id: 900,
    html_url: `u${index + 1}`,
    created_at: minute(index + 1),
  }));

  const calls = await serveConversation({
    inline,
    resolved: new Map(inline.map((comment) => [comment.id, ![3, 117].includes(comment.id)])),
    discussion: [
      {
        id: 1000,
        user: { login: "deploy[bot]" },
        body: "Deployed",
        html_url: "d",
        created_at: minute(0),
      },
    ],
    reviews: [
      {
        id: 900,
        user: { login: "reviewer[bot]" },
        body: "",
        state: "COMMENTED",
        submitted_at: minute(1),
      },
      {
        id: 901,
        user: { login: "reviewer[bot]" },
        body: "Two P1s left",
        state: "COMMENTED",
        submitted_at: minute(200),
      },
    ],
  });

  const { first, items } = await readAllComments();

  expect(first.pages).toBeGreaterThan(1);
  expect(first.counts).toEqual({
    discussion: 1,
    reviews: 2,
    threads: 120,
    unresolved_threads: 2,
    images: 0,
  });

  expect(items.map((item) => `${item.type}:${item.id}`)).toEqual([
    "review:901",
    ...inline.map((comment) => `thread:${comment.id}`).reverse(),
    "comment:1000",
  ]);

  expect(calls).toEqual({ rest: 4, graphql: 1 });

  const unresolved = await readComments({ filter: "unresolved" });
  expect(unresolved.result.data.next_page).toBeNull();
  expect(unresolved.result.data.items).toMatchObject([
    { type: "thread", id: 117, resolved: false },
    { type: "thread", id: 3, resolved: false },
  ]);

  for (const options of [
    { cursor: first.cursor, number: 51 },
    { cursor: first.cursor, filter: "unresolved" as const },
    { cursor: "expired-or-made-up" },
  ])
    expect(await readComments(options)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Call list_pull_request_comments again without cursor"),
    });

  expect((await readComments({ page: 2, cursor: first.cursor })).ok).toBe(true);
  await setAccounts(["another-owner"]);
  expect(await readComments({ page: 2, cursor: first.cursor })).toMatchObject({
    ok: false,
    message: expect.stringContaining("Call list_pull_request_comments again without cursor"),
  });
});

it("splits a thread and a comment too big for one page into parts without dropping any text", async () => {
  const thread = Array.from({ length: 61 }, (_, index) => ({
    id: index + 1,
    ...(index && { in_reply_to_id: 1 }),
    user: { login: "reviewer" },
    body: `reply ${index} ${"y".repeat(1_100)}`,
    path: "src/a.ts",
    line: 4,
    html_url: `t${index + 1}`,
    created_at: minute(index + 1),
  }));

  const huge = `start ${'😀é\n"'.repeat(30_000)} end`;

  await serveConversation({
    inline: thread,
    discussion: [
      { id: 500, user: { login: "a" }, body: huge, html_url: "h", created_at: minute(0) },
    ],
  });

  const { items } = await readAllComments();
  const threadParts = items.filter((item) => item.type === "thread");
  const hugeParts = items.filter((item) => item.type === "comment");

  expect(threadParts.length).toBeGreaterThan(1);
  expect(threadParts.map((part) => part.part)).toEqual(threadParts.map((_, index) => index + 1));
  expect(threadParts.flatMap((part) => part.comments!.map((comment) => comment.body))).toEqual(
    thread.map((comment) => comment.body),
  );

  expect(hugeParts.length).toBeGreaterThan(1);
  expect(hugeParts.every((part) => part.id === 500 && part.parts === hugeParts.length)).toBe(true);
  expect(hugeParts.map((part) => part.body).join("")).toBe(huge);
});

it("serves pages past 100 of one read, re-reading GitHub batches over the response bound", async () => {
  await serveConversation({
    discussion: Array.from({ length: 150 }, (_, index) => ({
      id: index + 1,
      user: { login: "a" },
      body: `${index + 1} ${"z".repeat(40_000)}`,
      html_url: `c${index + 1}`,
      created_at: minute(index + 1),
    })),
  });

  const read = await readComments();
  expect(read).toMatchObject({ ok: true });
  const first = read.result.data;
  expect(first.pages).toBe(150);

  const later = await readComments({ page: 101, cursor: first.cursor });
  expect(later.result.data.next_page).toBe(102);
  expect(later.result.data.items).toMatchObject([{ type: "comment", id: 50 }]);
});

it("counts a thread with no resolution state as unresolved and says so", async () => {
  const root = (id: number) => ({
    id,
    user: { login: "reviewer" },
    body: `thread ${id}`,
    path: "src/a.ts",
    line: id,
    html_url: `t${id}`,
    created_at: minute(id),
  });

  await serveConversation({
    inline: [root(1), root(2), root(3)],
    resolved: new Map([
      [1, true],
      [2, false],
    ]),
  });

  const { first, items } = await readAllComments("unresolved");
  expect(items).toMatchObject([
    { type: "thread", id: 3, resolved: null },
    { type: "thread", id: 2, resolved: false },
  ]);
  expect(first.counts.unresolved_threads).toBe(2);
  expect(first.note).toContain("1 thread has no resolution state");
});

it("marks which authors are trusted, so sessions leave outsiders' comments alone", async () => {
  const comment = (id: number, login: string) => ({
    id,
    user: { login },
    body: `thread ${id}`,
    path: "src/a.ts",
    line: id,
    html_url: `t${id}`,
    created_at: minute(id),
  });

  await serveConversation({
    inline: [comment(1, "dolly-test[bot]"), comment(2, "other-app[bot]"), comment(3, "outsider")],
    resolved: new Map([
      [1, false],
      [2, false],
      [3, false],
    ]),
    discussion: [
      { id: 10, user: { login: "outsider" }, body: "hi", html_url: "c", created_at: minute(0) },
    ],
  });

  const { first, items } = await readAllComments();
  const trust = (id: number) => items.find((item) => item.id === id);

  expect(trust(1)?.comments?.[0]).toMatchObject({ trusted: true });
  expect(trust(2)?.comments?.[0]).toMatchObject({ trusted: true });
  expect(trust(3)?.comments?.[0]).toMatchObject({ trusted: false });
  expect(trust(10)).toMatchObject({ type: "comment", trusted: false });
  expect(first.note).toContain("trusted: false marks an author");
});

it("fails the read rather than returning part of a list GitHub didn't finish sending", async () => {
  await serveConversation({
    discussion: Array.from({ length: 150 }, (_, index) => ({
      id: index + 1,
      user: { login: "a" },
      body: "hi",
      html_url: `c${index + 1}`,
      created_at: minute(index + 1),
    })),
    failing: "/issues/50/comments",
  });

  expect(await readComments()).toMatchObject({ ok: false });
});

it("posts inline reviews only against the current head and diff, and never approves", async () => {
  await connect();
  const writes: Array<{ path: string; body: unknown }> = [];
  mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (init?.method === "POST") {
      writes.push({ path, body: JSON.parse(String(init.body)) });

      return path.endsWith("/replies")
        ? Response.json({ id: 99, user: null, body: "", path: "a.ts", html_url: "reply" })
        : Response.json({ id: 77, user: null, state: "PENDING", html_url: "review" });
    }

    if (path === "/repos/example/project") return Response.json({ private: true });

    if (path === "/repos/example/project/pulls/49") return Response.json(pullDetails);

    if (path.endsWith("/pulls/49/files"))
      return Response.json([
        {
          filename: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1,2 +1,2 @@\n ctx\n-old\n+new",
        },
      ]);
    throw new Error(`Unexpected GitHub path ${path}`);
  });

  const review = {
    action: "create_review" as const,
    repository,
    number: 49,
    commit_id: head,
    body: "Looks close",
    event: "PENDING" as const,
    comments: [{ path: "a.ts", line: 2, side: "RIGHT" as const, body: "Use a constant" }],
  };

  expect(await (await execute({ ...review, commit_id: sha })).json()).toMatchObject({
    ok: false,
    code: "stale_commit",
  });
  expect(
    await (await execute({ ...review, comments: [{ ...review.comments[0], line: 9 }] })).json(),
  ).toMatchObject({ ok: false, code: "invalid_comment_anchor" });
  expect(writes).toEqual([]);

  expect(await (await execute(review)).json()).toMatchObject({
    ok: true,
    result: { kind: "review", data: { id: 77, state: "PENDING", comments: 1 } },
  });
  expect(await (await execute({ ...review, event: "COMMENT" })).json()).toMatchObject({ ok: true });
  expect(
    await (
      await execute({
        action: "reply_to_review_comment",
        repository,
        number: 49,
        comment_id: 10,
        body: "Done",
      })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "review_comment", data: { id: 99 } } });

  expect(writes.map((write) => write.path)).toEqual([
    "/repos/example/project/pulls/49/reviews",
    "/repos/example/project/pulls/49/reviews",
    "/repos/example/project/pulls/49/comments/10/replies",
  ]);
  expect(writes[0].body).not.toHaveProperty("event");
  expect(writes[0].body).toMatchObject({
    commit_id: head,
    body: "Looks close",
    comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "Use a constant" }],
  });
  expect(writes[1].body).toMatchObject({ event: "COMMENT" });
  expect(writes[2].body).toEqual({ body: "Done" });

  for (const event of ["APPROVE", "REQUEST_CHANGES"])
    expect(
      (await post("/api/integrations/github/execute", { operation: { ...review, event } })).ok,
    ).toBe(false);

  const nulls = await post("/api/integrations/github/execute", {
    operation: {
      ...review,
      comments: [{ ...review.comments[0], start_line: null, start_side: null }],
    },
  });

  expect(await nulls.json()).toMatchObject({ ok: true, result: { kind: "review" } });
  expect(writes.at(-1)).toEqual({
    path: "/repos/example/project/pulls/49/reviews",
    body: expect.objectContaining({
      comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "Use a constant" }],
    }),
  });
});

it("resolves the review thread holding a comment, from any session but a review's", async () => {
  type Query = { query: string; variables: { after?: string; thread?: string } };

  await connect();
  const resolutions: Query["variables"][] = [];

  mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path !== "/graphql") throw new Error(`Unexpected GitHub path ${path}`);

    const body: Query = JSON.parse(String(init?.body));

    if (body.query.includes("resolveReviewThread")) {
      resolutions.push(body.variables);

      return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    }

    const thread = (id: string, resolved: boolean, comments: number[]) => ({
      id,
      isResolved: resolved,
      comments: {
        nodes: comments.map((comment) => ({
          fullDatabaseId: String(comment),
          author: { login: "someone", __typename: "User" },
        })),
      },
    });

    return Response.json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: body.variables.after
              ? {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [thread("T_two", false, [30, 31])],
                }
              : {
                  pageInfo: { hasNextPage: true, endCursor: "page-2" },
                  nodes: [thread("T_one", true, [10])],
                },
          },
        },
      },
    });
  });

  const resolve = (comment_id: number) =>
    execute({ action: "resolve_review_thread", repository, number: 49, comment_id });

  expect(await (await resolve(31)).json()).toMatchObject({
    ok: true,
    result: { kind: "review_thread", data: { comment_id: 31, already_resolved: false } },
  });
  expect(await (await resolve(10)).json()).toMatchObject({
    ok: true,
    result: { data: { already_resolved: true } },
  });
  expect(await (await resolve(99)).json()).toMatchObject({ ok: false, code: "thread_not_found" });
  expect(resolutions).toEqual([{ thread: "T_two" }]);
});

it("edits only pull request titles and descriptions through the App, never state or base", async () => {
  const update = {
    action: "update_pull_request" as const,
    repository,
    number: 49,
    title: "Clearer title",
  };

  const fetch = vi.spyOn(globalThis, "fetch");
  expect(await (await execute(update)).json()).toEqual({
    ok: false,
    code: "provider_error",
    message: "Connect a GitHub App first",
  });
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();

  await connect();
  const writes: Array<{ method?: string; path: string; body: unknown }> = [];
  mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens")) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        repositories: ["project"],
        permissions: { pull_requests: "write" },
      });

      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }

    if (path === "/repos/example/project") return Response.json({ private: true });

    if (path === "/repos/example/project/pulls/49" && init?.method === "PATCH") {
      expect(new Headers(init.headers).get("Authorization")).toBe(
        "Bearer private-installation-token",
      );
      writes.push({ method: init.method, path, body: JSON.parse(String(init.body)) });

      return Response.json({
        ...pullDetails,
        html_url: "https://github.com/example/project/pull/49",
      });
    }

    throw new Error(`Unexpected GitHub request ${init?.method} ${path}`);
  });

  expect(await (await execute(update)).json()).toEqual({
    ok: true,
    result: {
      kind: "pull_request",
      number: 49,
      url: "https://github.com/example/project/pull/49",
    },
  });
  expect(
    await (
      await execute({ action: "update_pull_request", repository, number: 49, body: "" })
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 49 } });

  expect(
    (
      await post("/api/integrations/github/execute", {
        operation: { ...update, body: "New description", state: "closed", base: "main" },
      })
    ).status,
  ).toBe(200);

  expect(writes).toEqual([
    { method: "PATCH", path: "/repos/example/project/pulls/49", body: { title: "Clearer title" } },
    { method: "PATCH", path: "/repos/example/project/pulls/49", body: { body: "" } },
    {
      method: "PATCH",
      path: "/repos/example/project/pulls/49",
      body: { title: "Clearer title", body: "New description" },
    },
  ]);
  writes.length = 0;

  expect(
    await (await execute({ action: "update_pull_request", repository, number: 49 })).json(),
  ).toMatchObject({ ok: false, code: "nothing_to_update" });

  for (const invalid of [
    { ...update, title: "" },
    { ...update, title: "x".repeat(201) },
    { ...update, body: "x".repeat(32_769) },
    { ...update, number: 0 },
    { ...update, repository: "not-a-repository" },
  ]) {
    const response = await post("/api/integrations/github/execute", { operation: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid GitHub operation" });
  }

  expect(await (await execute({ ...update, repository: "stranger/project" })).json()).toMatchObject(
    {
      ok: false,
      message: expect.stringContaining("GitHub repository owner is not allowed. Add stranger"),
    },
  );
  expect(writes).toEqual([]);
});

const draftHead = "d".repeat(40);

const movedHead = "e".repeat(40);

type DraftGitHubOptions = {
  draft?: boolean;
  lifecycle?: "open" | "closed" | "merged";
  appInstalled?: boolean;
  checks?: { name: string; status: string; conclusion: string | null }[];
  statuses?: { context: string; state: string }[];
  mergeable?: boolean | null;
  mergeableState?: string;
  threads?: {
    author: { login: string; __typename: string };
    isResolved?: boolean;
    isOutdated?: boolean;
  }[];

  draftUnsupported?: boolean;

  moveHeadWhileChecking?: boolean;

  createError?: { message: string; errors?: string[] };

  mutationError?: string;

  mutationKeepsDraft?: boolean;
};

function draftGitHub(options: DraftGitHubOptions = {}) {
  const state = {
    draft: options.draft ?? true,
    lifecycle: options.lifecycle ?? "open",
    head: draftHead,
    checks: options.checks ?? [{ name: "verify", status: "completed", conclusion: "success" }],
    statuses: options.statuses ?? [],
    mergeable: options.mergeable === undefined ? true : options.mergeable,
    mergeableState: options.mergeableState ?? "clean",
    threads: options.threads ?? [],
  };

  const checkPages: number[] = [];

  const creates: Array<{
    head?: string;
    base?: string;
    title?: string;
    body?: string;
    draft?: boolean;
  }> = [];

  const comments: string[] = [];
  const mutations: Array<{ operation: string; pull: unknown }> = [];

  const graphqlMergeable = new Map<boolean | null, string>([
    [true, "MERGEABLE"],
    [false, "CONFLICTING"],
    [null, "UNKNOWN"],
  ]);

  const fetch = mockFetch(async (input, init) => {
    const { pathname } = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (pathname.endsWith("/installation"))
      return options.appInstalled === false
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json({ id: 7 });

    if (pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "draft-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (pathname === `/repos/${repository}`)
      return Response.json({ default_branch: "main", private: true });

    if (pathname === `/repos/${repository}/pulls` && init?.method === "POST") {
      creates.push(body);

      if (options.createError)
        return Response.json(
          {
            message: options.createError.message,
            errors: (options.createError.errors ?? []).map((message) => ({ message })),
          },
          { status: 422 },
        );

      if (body.draft && options.draftUnsupported)
        return Response.json(
          {
            message: "Validation Failed",
            errors: [{ message: "Draft pull requests are not supported in this repository" }],
          },
          { status: 422 },
        );

      if (!body.draft) state.draft = false;

      return Response.json({ number: 8, html_url: `https://github.com/${repository}/pull/8` });
    }

    if (pathname === `/repos/${repository}/issues/8/comments` && init?.method === "POST") {
      comments.push(body.body);
      mutations.push({ operation: "comment", pull: 8 });

      return Response.json({ id: 99 }, { status: 201 });
    }

    if (pathname === `/repos/${repository}/pulls/8`) {
      if (init?.method === "PATCH") {
        expect(body).toEqual({ state: "closed" });
        mutations.push({ operation: "close", pull: 8 });
        state.lifecycle = "closed";
      }

      const node = options.mutationError === "no node" ? {} : { node_id: "PR_node_8" };

      return Response.json({
        number: 8,
        ...node,
        html_url: `https://github.com/${repository}/pull/8`,
        title: "Fix",
        body: "Details",
        state: state.lifecycle === "merged" ? "closed" : state.lifecycle,
        draft: state.draft,
        merged: state.lifecycle === "merged",
        mergeable: state.mergeable,
        mergeable_state: state.mergeableState,
        user: { login: "dolly-test[bot]" },
        base: { ref: "main", sha },
        head: { ref: "dolly/fix", sha: state.head, repo: { full_name: repository } },
        labels: [],
        requested_reviewers: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      });
    }

    if (/\/commits\/[a-f0-9]{40}\/check-runs$/.test(pathname)) {
      const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");

      checkPages.push(page);

      return Response.json({
        total_count: state.checks.length,
        check_runs: state.checks.slice((page - 1) * 100, page * 100),
      });
    }

    if (/\/commits\/[a-f0-9]{40}\/status$/.test(pathname))
      return Response.json({ state: "pending", statuses: state.statuses });

    if (pathname === "/graphql") {
      const query = String(body?.query ?? "");

      const paged = query.includes("reviewThreads(first: 100, after: $after)");
      const offset = paged ? Number(body.variables?.after ?? "0") : 0;
      const page = state.threads.slice(offset, offset + 100);
      const moreThreads = offset + page.length < state.threads.length;

      const operation = query.includes("markPullRequestReadyForReview")
        ? "markPullRequestReadyForReview"
        : query.includes("convertPullRequestToDraft")
          ? "convertPullRequestToDraft"
          : undefined;

      if (operation) {
        mutations.push({ operation, pull: body.variables?.pull });

        if (options.mutationError && options.mutationError !== "no node")
          return Response.json({
            data: { [operation]: null },
            errors: [{ message: options.mutationError }],
          });

        if (options.mutationKeepsDraft) state.draft = true;
        else state.draft = operation === "convertPullRequestToDraft";

        return Response.json({ data: { [operation]: { pullRequest: { isDraft: state.draft } } } });
      }

      if (options.moveHeadWhileChecking) state.head = movedHead;

      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: state.draft,
              title: "Fix",
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              headRefOid: draftHead,
              mergeable: graphqlMergeable.get(state.mergeable),
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: { checkRunCountsByState: [], statusContextCountsByState: [] },
                      },
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              reviewThreads: {
                pageInfo: {
                  hasNextPage: moreThreads,
                  endCursor: moreThreads ? String(offset + page.length) : null,
                },
                nodes: page.map((thread) => ({
                  isResolved: thread.isResolved ?? false,
                  isOutdated: thread.isOutdated ?? false,
                  comments: { nodes: [{ author: thread.author }] },
                })),
              },
            },
          },
        },
      });
    }

    throw new Error(`Unexpected GitHub request ${init?.method} ${pathname}`);
  });

  return { fetch, creates, comments, mutations, state, checkPages };
}

const dollyBot = { login: "dolly-test", __typename: "Bot" };
const outsider = { login: "outsider", __typename: "User" };

const openDraft = {
  action: "open_pull_request" as const,
  repository,
  branch: "dolly/fix",
  base: "main",
  title: "Fix",
  body: "Details",
};

const markReady = { action: "mark_pull_request_ready" as const, repository, number: 8 };
const backToDraft = { action: "convert_pull_request_to_draft" as const, repository, number: 8 };

const closePull = { action: "close_pull_request" as const, repository, number: 8 };
const closeComment = "Superseded by #9";

it.each([
  { state: "open", comment: undefined, result: "closed", methods: ["GET", "PATCH"] },
  {
    state: "open",
    comment: `${closeComment}; TOKEN=test-credential`,
    result: "closed",
    methods: ["GET", "POST", "PATCH"],
  },
  { state: "closed", comment: closeComment, result: "closed already", methods: ["GET"] },
  { state: "merged", comment: closeComment, result: "merged already", methods: ["GET"] },
  { state: "open", comment: closeComment, result: "POST failed", methods: ["GET", "POST"] },
  { state: "open", comment: closeComment, result: "POST reply lost", methods: ["GET", "POST"] },
  {
    state: "open",
    comment: closeComment,
    result: "PATCH failed",
    methods: ["GET", "POST", "PATCH"],
  },
])(
  "closes a Dolly pull request: $result ($state, comment=$comment)",
  async ({ state, comment, result, methods }) => {
    await connect();
    const requests: string[] = [];
    const pull = { number: 8, html_url: `https://github.com/${repository}/pull/8` };

    mockFetch(async (input, init) => {
      const path = new URL(String(input)).pathname;

      if (path.endsWith("/installation")) return Response.json({ id: 7 });

      if (path.endsWith("/access_tokens")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          repositories: ["project"],
          permissions: { pull_requests: "write", issues: "write" },
        });

        return Response.json({
          token: "installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }

      if (path === `/repos/${repository}`)
        return Response.json({ default_branch: "main", private: true });

      if (path === `/repos/${repository}/pulls` && init?.method === "POST")
        return Response.json(pull);

      const method = init?.method ?? "GET";
      requests.push(method);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer installation-token");

      if (method === "POST") {
        expect(path).toBe(`/repos/${repository}/issues/8/comments`);
        expect(JSON.parse(String(init?.body))).toEqual({
          body: comment?.replace("test-credential", "[redacted]"),
        });

        if (result === "POST reply lost") throw new Error("Connection dropped");

        return result === "POST failed"
          ? Response.json({ message: "Comment rejected" }, { status: 403 })
          : Response.json({ id: 99 }, { status: 201 });
      }

      expect(path).toBe(`/repos/${repository}/pulls/8`);

      if (method === "PATCH") {
        expect(JSON.parse(String(init?.body))).toEqual({ state: "closed" });

        return result === "PATCH failed"
          ? Response.json({ message: "Close rejected" }, { status: 422 })
          : Response.json({ ...pull, state: "closed" });
      }

      return Response.json({
        ...pull,
        state: state === "merged" ? "closed" : state,
        merged: state === "merged",
        head: { sha },
      });
    });

    const closed = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const harness = agent["harness"];

      const parent = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      const opener = await harness.commit(async (tx) => {
        const taskId = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          conversationId: parent.id,
          background: true,
        });

        return tx.createConversation({ ownership: { kind: "task", taskId } });
      }, BACKGROUND_CONTEXT);

      expect(await agent["githubForSession"](opener.id, { operation: openDraft })).toMatchObject({
        ok: true,
      });

      return agent["githubForSession"](comment === undefined ? parent.id : opener.id, {
        operation: { ...closePull, comment },
      });
    });

    switch (result) {
      case "closed":
        expect(closed).toMatchObject({
          ok: true,
          result: { kind: "pull_request", number: pull.number, url: pull.html_url },
        });
        break;
      case "POST failed":
        expect(closed).toMatchObject({
          ok: false,
          code: "provider_error",
          message: expect.stringMatching(/did not attempt to close.*HTTP 403.*Comment rejected/i),
        });
        break;
      case "POST reply lost":
        expect(closed).toMatchObject({
          ok: false,
          code: "provider_error",
          message: expect.stringMatching(
            /did not attempt to close.*check the pull request.s comments before retrying.*Connection dropped/i,
          ),
        });
        break;
      case "PATCH failed":
        expect(closed).toMatchObject({
          ok: false,
          code: "provider_error",
          message: expect.stringMatching(/comment was posted.*HTTP 422.*Close rejected/i),
        });
        break;
      default:
        expect(closed).toMatchObject({
          ok: false,
          code: "pull_request_not_open",
          message: expect.stringContaining(`is ${state}`),
        });
    }

    expect(requests).toEqual(methods);
  },
);

it("rejects empty and oversized closing comments at the GitHub execute boundary", async () => {
  for (const comment of ["", "x".repeat(32_769)]) {
    const response = await execute({ ...closePull, comment });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid GitHub operation" });
  }
});

it("lets a sibling or an unrelated session close and comment without changing the opener", async () => {
  await connect();
  const fake = draftGitHub();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];

    const parent = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const child = () =>
      harness.commit(async (tx) => {
        const taskId = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          conversationId: parent.id,
          background: true,
        });

        return tx.createConversation({ ownership: { kind: "task", taskId } });
      }, BACKGROUND_CONTEXT);

    const opener = await child();
    const sibling = await child();

    const unrelated = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    expect(await agent["githubForSession"](opener.id, { operation: openDraft })).toMatchObject({
      ok: true,
    });

    const key = `pr-owner:${repository}#8`;
    expect(await state.storage.get(key)).toBe(opener.id);
    const operation = { ...closePull, comment: closeComment };

    for (const session of [sibling, unrelated]) {
      fake.state.lifecycle = "open";
      expect(await agent["githubForSession"](session.id, { operation })).toMatchObject({
        ok: true,
        result: { number: 8 },
      });
      expect(fake.state.lifecycle).toBe("closed");
      expect(await state.storage.get(key)).toBe(opener.id);
    }

    await state.storage.delete(key);
    fake.state.lifecycle = "open";
    expect(await agent["githubForSession"](opener.id, { operation })).toMatchObject({
      ok: true,
      result: { number: 8 },
    });
    expect(fake.state.lifecycle).toBe("closed");
    expect(await state.storage.get(key)).toBeUndefined();
  });

  expect(fake.comments).toEqual([closeComment, closeComment, closeComment]);
  expect(fake.mutations).toEqual(
    Array.from({ length: 3 }, () => [
      { operation: "comment", pull: 8 },
      { operation: "close", pull: 8 },
    ]).flat(),
  );
});

it("refuses a closing comment that names a private repository before writing publicly", async () => {
  await connect();
  const posted: string[] = [];
  privacyGitHub({ private: false }, posted);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const session = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    expect(await agent["githubForSession"](session.id, { operation: openDraft })).toMatchObject({
      ok: true,
      result: { number: 49 },
    });
    posted.length = 0;

    expect(
      await agent["githubForSession"](session.id, {
        operation: { ...closePull, number: 49, comment: "Superseded in example/secret-app." },
      }),
    ).toMatchObject({ ok: false, code: "names_private_repository" });
  });

  expect(posted).toEqual([]);
});

it("refuses a public closing comment when redaction exposes a private repository name", async () => {
  await connect();
  const posted: string[] = [];
  const secret = "synthetic-credential";
  privacyGitHub({ private: false }, posted);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const session = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    expect(await agent["githubForSession"](session.id, { operation: openDraft })).toMatchObject({
      ok: true,
      result: { number: 49 },
    });
    posted.length = 0;

    expect(
      await agent.githubExecute(
        {
          operation: {
            ...closePull,
            number: 49,
            comment: `Superseded in example/secret-app${secret}.`,
          },
        },
        { secrets: [secret] },
      ),
    ).toMatchObject({ ok: false, code: "names_private_repository" });
  });

  expect(posted).toEqual([]);
});

it("opens pull requests as drafts from both the github and workspace tools", async () => {
  await connect();
  const fake = draftGitHub({ draft: false });

  const { workspaceBranch, owner, session } = await runInDurableObject(
    env.AGENT.getByName("owner"),
    async (agent, state) => {
      const harness = agent["harness"];

      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      expect(
        await agent["githubForSession"](conversation.id, { operation: openDraft }),
      ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 8, draft: true } });

      // SAFETY: open_pull_request calls only prepareSettled() and run() on the sandbox stub.
      vi.spyOn(agent["env"].SANDBOX, "getByName").mockImplementation(
        () =>
          ({
            prepareSettled: async () => ({
              prepared: { setup: { state: "ready", updatedAt: 0 } },
            }),
            run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          }) as never,
      );

      await harness.commit(async (tx) => {
        (await tx.doc(ConversationWorkspace, conversation.id)).config = workspaceConfig(
          { repository },
          "51",
        );
      }, BACKGROUND_CONTEXT);

      await state.storage.delete(`pr-owner:${repository}#8`);

      expect(
        await agent["runWorkspace"](conversation.id, {
          action: "open_pull_request",
          title: "Fix",
          body: "Details",
        }),
      ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 8, draft: true } });

      return {
        workspaceBranch: "dolly/session-51",
        owner: await state.storage.get<number>(`pr-owner:${repository}#8`),
        session: conversation.id,
      };
    },
  );

  expect(fake.creates).toEqual([
    { head: "dolly/fix", base: "main", title: "Fix", body: "Details", draft: true },
    { head: workspaceBranch, base: "main", title: "Fix", body: "Details", draft: true },
  ]);

  expect(owner).toBe(session);
});

it("opens a normal pull request, with a note, where GitHub has no drafts", async () => {
  await connect();
  const fake = draftGitHub({ draftUnsupported: true });

  const opened = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    return agent["githubForSession"](conversation.id, { operation: openDraft });
  });

  expect(opened).toMatchObject({
    ok: true,
    result: {
      kind: "pull_request",
      number: 8,
      draft: false,
      note: expect.stringContaining(
        "GitHub doesn't offer draft pull requests in this repository, so this one is a normal pull request",
      ),
    },
  });

  expect(fake.creates).toEqual([
    { head: "dolly/fix", base: "main", title: "Fix", body: "Details", draft: true },
    { head: "dolly/fix", base: "main", title: "Fix", body: "Details" },
  ]);
});

it("lets an unrelated session mark ready only when the head is verified", async () => {
  await connect();

  const refused: Array<[DraftGitHubOptions, string]> = [
    [
      { checks: [{ name: "verify", status: "completed", conclusion: "failure" }] },
      "the 'verify' check failed (failure)",
    ],
    [
      { checks: [{ name: "verify", status: "in_progress", conclusion: null }] },
      "the 'verify' check is still in_progress",
    ],
    [
      { checks: [{ name: "deploy", status: "waiting", conclusion: null }] },
      "the 'deploy' check is waiting for a person's approval",
    ],
    [{ statuses: [{ context: "ci", state: "pending" }] }, "the 'ci' check is still pending"],
    [{ checks: [] }, "no checks have run on the head commit"],
    [
      {
        checks: [
          { name: "docs", status: "completed", conclusion: "skipped" },
          { name: "bench", status: "completed", conclusion: "neutral" },
        ],
      },
      "no check on the head succeeded",
    ],
    [{ mergeable: false, mergeableState: "dirty" }, "it conflicts with main"],
    [{ mergeable: null, mergeableState: "unknown" }, "try again shortly"],
    [{ threads: [{ author: dollyBot }] }, "1 review thread is unresolved from trusted authors"],
  ];

  for (const [options, reason] of refused) {
    const fake = draftGitHub({ draft: true, ...options });

    const answer = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const conversation = await agent["harness"].createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      return agent["githubForSession"](conversation.id, { operation: markReady });
    });

    expect(answer).toMatchObject({
      ok: false,
      code: "not_ready",
      message: expect.stringContaining(`Not marking example/project#8 ready:`),
    });
    expect(answer).toMatchObject({ message: expect.stringContaining(reason) });

    expect(fake.mutations).toEqual([]);
    expect(fake.state.draft).toBe(true);
  }

  const fake = draftGitHub({
    draft: true,
    checks: [
      { name: "verify", status: "completed", conclusion: "success" },
      { name: "build", status: "completed", conclusion: "success" },

      { name: "docs", status: "completed", conclusion: "skipped" },
      { name: "bench", status: "completed", conclusion: "neutral" },
    ],
    statuses: [{ context: "ci", state: "success" }],
    mergeable: true,
    threads: [
      { author: dollyBot, isResolved: true },
      { author: dollyBot, isOutdated: true },
    ],
  });

  const outcome = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const ready = await agent["githubForSession"](conversation.id, { operation: markReady });

    const details = await agent["githubForSession"](conversation.id, {
      operation: { action: "read_pull_request", repository, number: 8 },
    });

    const again = await agent["githubForSession"](conversation.id, { operation: markReady });

    return { ready, details, again };
  });

  expect(outcome.ready).toEqual({
    ok: true,
    result: {
      kind: "pull_request",
      number: 8,
      url: `https://github.com/${repository}/pull/8`,
      draft: false,
      note: "It is no longer a draft: it can now be reviewed and merged once its checks pass.",
    },
  });

  expect(outcome.details).toMatchObject({ ok: true, result: { data: { draft: false } } });

  expect(outcome.again).toMatchObject({
    ok: true,
    result: { draft: false, note: "It was already ready for review, so nothing changed." },
  });

  expect(fake.mutations).toEqual([
    { operation: "markPullRequestReadyForReview", pull: "PR_node_8" },
  ]);
});

it("reads every page of a head's check runs, and refuses when there are more than it reads", async () => {
  await connect();

  const paged = draftGitHub({
    draft: true,
    checks: Array.from({ length: 150 }, (_, index) => ({
      name: `check-${index}`,
      status: "completed",
      conclusion: "success",
    })),
  });

  const ready = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(ready).toMatchObject({ ok: true, result: { draft: false } });

  expect(paged.checkPages).toContain(2);
  expect(Math.max(...paged.checkPages)).toBe(2);

  const capped = draftGitHub({
    draft: true,
    checks: Array.from({ length: 1_001 }, (_, index) => ({
      name: `check-${index}`,
      status: "completed",
      conclusion: "success",
    })),
  });

  const refused = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(refused).toMatchObject({
    ok: false,
    code: "not_ready",
    message: expect.stringContaining(
      "its head has more than 1000 check runs, more than this check reads, so which of them passed is unknown",
    ),
  });
  expect(capped.mutations).toEqual([]);
});

it("pages a long review-thread list, and past the cap leaves it to a person", async () => {
  await connect();

  const thread = { author: dollyBot };

  const long = draftGitHub({ draft: true, threads: Array.from({ length: 150 }, () => thread) });

  const answered = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(answered).toMatchObject({
    ok: false,
    code: "not_ready",
    message: expect.stringContaining("150 review threads are unresolved from trusted authors"),
  });
  expect(long.mutations).toEqual([]);

  const capped = draftGitHub({
    draft: true,
    threads: Array.from({ length: 2_001 }, () => thread),
  });

  const refused = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(refused).toMatchObject({
    ok: false,
    code: "not_ready",
    message: expect.stringContaining(
      "it has more than 2000 review threads, more than this check reads, so an unresolved finding can't be ruled out: a person has to mark it ready",
    ),
  });
  expect(capped.mutations).toEqual([]);
});

it("keeps a 422 that only mentions a draft an error, not the draft fallback", async () => {
  await connect();

  const fake = draftGitHub({
    draftUnsupported: false,
    createError: {
      message: "Validation Failed",
      errors: ["No commits between main and draft-x"],
    },
  });

  const opened = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    return agent["githubForSession"](conversation.id, {
      operation: { ...openDraft, branch: "draft-x" },
    });
  });

  expect(opened).toMatchObject({ ok: false, code: "provider_error" });
  expect(opened).toMatchObject({
    message: expect.stringContaining("No commits between main and draft-x"),
  });

  expect(fake.creates).toHaveLength(1);
});

it("refuses to mark ready when a push lands between its reads and the mutation", async () => {
  await connect();
  const fake = draftGitHub({ draft: true, moveHeadWhileChecking: true });

  const answer = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(answer).toMatchObject({
    ok: false,
    code: "head_moved",
    message: `A new commit was pushed to example/project#8 while checking (the head is now ${movedHead}, was ${draftHead}).`,
  });
  expect(fake.mutations).toEqual([]);
  expect(fake.state.draft).toBe(true);
});

it.each([
  ["gitHub said no", /GitHub did not mark example\/project#8 ready for review: gitHub said no/],
  ["no node", /GitHub returned no node id for pull request example\/project#8/],
])("fails the mutation rather than reporting it ready: %s", async (mutationError, message) => {
  await connect();
  const fake = draftGitHub({ draft: true, mutationError: String(mutationError) });

  const answer = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(answer).toMatchObject({ ok: false, code: "provider_error" });
  expect(answer).toMatchObject({ message: expect.stringMatching(message) });
  expect(fake.state.draft).toBe(true);
});

it("refuses when GitHub reports the pull request still a draft after marking it ready", async () => {
  await connect();
  const fake = draftGitHub({ draft: true, mutationKeepsDraft: true });

  const answer = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(answer).toMatchObject({
    ok: false,
    code: "provider_error",
    message: expect.stringContaining("GitHub did not mark example/project#8 ready for review"),
  });
  expect(fake.state.draft).toBe(true);
});

it("doesn't let an untrusted author's unresolved thread block marking ready", async () => {
  await connect();
  const fake = draftGitHub({ draft: true, threads: [{ author: outsider }] });

  const answer = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    return agent["githubForSession"](conversation.id, { operation: markReady });
  });

  expect(answer).toMatchObject({ ok: true, result: { draft: false } });
  expect(fake.mutations).toHaveLength(1);
});

it("converts a pull request back to a draft, once", async () => {
  await connect();
  const fake = draftGitHub({ draft: false });

  const outcome = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["githubForSession"](conversation.id, { operation: openDraft });

    const converted = await agent["githubForSession"](conversation.id, { operation: backToDraft });
    const again = await agent["githubForSession"](conversation.id, { operation: backToDraft });

    const details = await agent["githubForSession"](conversation.id, {
      operation: { action: "read_pull_request", repository, number: 8 },
    });

    return { converted, again, details };
  });

  expect(outcome.converted).toEqual({
    ok: true,
    result: {
      kind: "pull_request",
      number: 8,
      url: `https://github.com/${repository}/pull/8`,
      draft: true,
      note: "It is a draft again: it can be worked on without being merged.",
    },
  });
  expect(outcome.again).toMatchObject({
    ok: true,
    result: { draft: true, note: "It was already a draft, so nothing changed." },
  });
  expect(outcome.details).toMatchObject({ ok: true, result: { data: { draft: true } } });
  expect(fake.mutations).toEqual([{ operation: "convertPullRequestToDraft", pull: "PR_node_8" }]);
});

it("lets writable sessions change draft state without regard to who opened the pull request", async () => {
  await connect();
  const fake = draftGitHub({ draft: true });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];

    const parent = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const child = await harness.commit(async (tx) => {
      const anchor = await tx.createTask(Anchor, null, {
        ownership: { kind: "conversation" },
        conversationId: parent.id,
        background: true,
      });

      return tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
    }, BACKGROUND_CONTEXT);

    const unrelated = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const chief = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await state.storage.put("chief:session", { session: "chief", conversation: chief.id });

    expect(await agent["githubForSession"](child.id, { operation: openDraft })).toMatchObject({
      ok: true,
      result: { draft: true },
    });

    const call = (
      session: (typeof child)["id"],
      operation: typeof markReady | typeof backToDraft,
    ) => agent["githubForSession"](session, { operation });

    const key = `pr-owner:${repository}#8`;
    expect(await state.storage.get(key)).toBe(child.id);

    for (const [session, operation, draft] of [
      [child.id, markReady, false],
      [parent.id, backToDraft, true],
      [chief.id, markReady, false],
      [unrelated.id, backToDraft, true],
      [unrelated.id, markReady, false],
    ] as const) {
      expect(await call(session, operation)).toMatchObject({ ok: true, result: { draft } });
      expect(fake.state.draft).toBe(draft);
      expect(await state.storage.get(key)).toBe(child.id);
    }

    await state.storage.put("chief:session", { session: "chief" });
    expect(await call(chief.id, backToDraft)).toMatchObject({ ok: true, result: { draft: true } });
    expect(fake.state.draft).toBe(true);

    await state.storage.delete(key);
    expect(await call(child.id, markReady)).toMatchObject({ ok: true, result: { draft: false } });
    expect(fake.state.draft).toBe(false);
    expect(await call(unrelated.id, backToDraft)).toMatchObject({
      ok: true,
      result: { draft: true },
    });
    expect(fake.state.draft).toBe(true);
    expect(await state.storage.get(key)).toBeUndefined();
  });

  expect(fake.mutations).toEqual(
    Array.from({ length: 4 }, () => [
      { operation: "markPullRequestReadyForReview", pull: "PR_node_8" },
      { operation: "convertPullRequestToDraft", pull: "PR_node_8" },
    ]).flat(),
  );
});

it("lets authenticated GitHub execute change an unrecorded pull request but refuses unsigned calls", async () => {
  await connect();
  const fake = draftGitHub();

  for (const operation of [markReady, backToDraft, closePull]) {
    const unsigned = await SELF.fetch("https://worker/api/integrations/github/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation }),
    });

    expect(unsigned.status).toBe(401);
  }

  expect(fake.fetch).not.toHaveBeenCalled();

  fake.state.checks = [];
  expect(await (await execute(markReady)).json()).toMatchObject({ ok: false, code: "not_ready" });
  expect(fake.mutations).toEqual([]);
  expect(fake.state.draft).toBe(true);
  fake.state.checks = [{ name: "verify", status: "completed", conclusion: "success" }];

  expect(await (await execute(markReady)).json()).toMatchObject({
    ok: true,
    result: { draft: false },
  });
  expect(fake.state.draft).toBe(false);
  expect(await (await execute(backToDraft)).json()).toMatchObject({
    ok: true,
    result: { draft: true },
  });
  expect(fake.state.draft).toBe(true);
  expect(await (await execute(closePull)).json()).toMatchObject({
    ok: true,
    result: { number: 8 },
  });
  expect(fake.state.lifecycle).toBe("closed");
  expect(fake.mutations).toEqual([
    { operation: "markPullRequestReadyForReview", pull: "PR_node_8" },
    { operation: "convertPullRequestToDraft", pull: "PR_node_8" },
    { operation: "close", pull: 8 },
  ]);
});

it.each(["closed", "merged"] as const)("does not mutate a %s pull request", async (lifecycle) => {
  await connect();
  const fake = draftGitHub({ lifecycle });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const caller = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    for (const operation of [markReady, backToDraft, { ...closePull, comment: closeComment }])
      expect(await agent["githubForSession"](caller.id, { operation })).toMatchObject({
        ok: false,
        code: "pull_request_not_open",
        message: expect.stringContaining(`is ${lifecycle}`),
      });
  });

  expect(fake.state.lifecycle).toBe(lifecycle);
  expect(fake.mutations).toEqual([]);
});

it.each(["allowed account", "App installation"])(
  "requires an %s to mutate an unrelated pull request",
  async (missing) => {
    await connect();

    if (missing === "allowed account") await setAccounts([]);
    const fake = draftGitHub({ appInstalled: missing !== "App installation" });

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const caller = await agent["harness"].createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      for (const operation of [markReady, backToDraft, { ...closePull, comment: closeComment }])
        expect(await agent["githubForSession"](caller.id, { operation })).toMatchObject({
          ok: false,
          message:
            missing === "allowed account"
              ? expect.stringContaining("GitHub repository owner is not allowed")
              : expect.stringMatching(/installation|not found/i),
        });
    });

    expect(fake.mutations).toEqual([]);
    expect(fake.state).toMatchObject({ draft: true, lifecycle: "open" });
  },
);

it("publishes selected screenshots to public R2 and returns markdown without commenting", async () => {
  await connect();
  const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
  const [stored] = await storeImages(env.SCREENSHOTS, [image]);

  const [privateImage] = await storeImages(env.SCREENSHOTS, [
    { mimeType: "image/png", data: btoa("not selected for publication") },
  ]);

  const writes: Array<{ path: string; body: Record<string, string> }> = [];
  mockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path.endsWith("/pulls/49") && (init?.method ?? "GET") === "GET")
      return Response.json(pullDetails);
    writes.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });

    return Response.json({ message: "Unexpected write" }, { status: 500 });
  });

  const response = await post("/api/integrations/github/execute", {
    operation: {
      action: "upload_screenshot",
      repository,
      number: 49,
      image: stored.data,
      caption: "After: desktop [1280×800]",
    },
  });

  expect(response.status).toBe(200);

  const url = String.raw`https://public-test\.r2\.dev/[a-f0-9-]+\.png`;
  expect(await response.json()).toEqual({
    ok: true,
    result: {
      kind: "screenshot",
      data: {
        image_url: expect.stringMatching(new RegExp(`^${url}$`)),
        markdown: expect.stringMatching(
          new RegExp(String.raw`^!\[After: desktop \\\[1280×800\\\]\]\(${url}\)$`),
        ),
        expires_in_days: 30,
      },
    },
  });
  expect(writes).toEqual([]);
  const published = await env.PR_SCREENSHOTS.list();
  expect(published.objects).toHaveLength(1);
  const object = await env.PR_SCREENSHOTS.get(published.objects[0].key);
  expect(object?.httpMetadata?.contentType).toBe("image/png");
  expect(btoa(String.fromCharCode(...new Uint8Array(await object!.arrayBuffer())))).toBe(
    image.data,
  );
  expect(await env.SCREENSHOTS.get(stored.data.slice(5))).not.toBeNull();
  expect(await env.SCREENSHOTS.get(privateImage.data.slice(5))).not.toBeNull();
});

it.each(["missing", "oversized", "closed", "denied"] as const)(
  "handles screenshot publishing failure: %s",
  async (scenario) => {
    await connect();

    if (scenario === "denied") await setAccounts([]);
    const key = `screenshots/png/${"a".repeat(64)}`;

    if (scenario !== "missing")
      await env.SCREENSHOTS.put(
        key,
        scenario === "oversized" ? new Uint8Array(5 * 1024 * 1024 + 1) : "image bytes",
      );
    const writes: string[] = [];

    const fetch = mockFetch(async (url, init) => {
      const path = new URL(String(url)).pathname;

      if (path.endsWith("/installation")) return Response.json({ id: 7 });

      if (path.endsWith("/access_tokens"))
        return Response.json({
          token: "private-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });

      if (path.endsWith("/pulls/49") && (init?.method ?? "GET") === "GET")
        return Response.json({ ...pullDetails, state: scenario === "closed" ? "closed" : "open" });

      writes.push(path);

      return Response.json({ message: "Unexpected write" }, { status: 500 });
    });

    const response = await post("/api/integrations/github/execute", {
      operation: {
        action: "upload_screenshot",
        repository,
        number: 49,
        image: `r2://${key}`,
        caption: "Before — phone",
      },
    });

    const codes = {
      missing: "screenshot_missing",
      oversized: "screenshot_size",
      closed: "pull_request_closed",
      denied: "provider_error",
    };

    expect(await response.json()).toMatchObject({ ok: false, code: codes[scenario] });
    expect(writes).toEqual([]);
    expect((await env.PR_SCREENSHOTS.list()).objects).toHaveLength(0);

    if (scenario === "denied") expect(fetch).not.toHaveBeenCalled();
  },
);

it("rejects non-screenshot references before publishing", async () => {
  await connect();
  const fetch = vi.spyOn(globalThis, "fetch");

  for (const image of [
    "https://example.com/image.png",
    "r2://other/private",
    "r2://screenshots/png/../secret",
  ])
    expect(
      (
        await post("/api/integrations/github/execute", {
          operation: {
            action: "upload_screenshot",
            repository,
            number: 49,
            image,
            caption: "After",
          },
        })
      ).status,
    ).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect((await env.PR_SCREENSHOTS.list()).objects).toHaveLength(0);
});

it("lists one public directory level anonymously without fetching the recursive tree", async () => {
  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname === `/repos/${repository}`)
      return Response.json({ default_branch: "main", private: false });

    expect(url.searchParams.get("ref")).toBe("feature/x");

    if (url.pathname === `/repos/${repository}/contents/packages/core/server%20src`)
      return Response.json([
        { path: "packages/core/server src/index.ts", type: "file" },
        { path: "packages/core/server src/usage", type: "dir" },
      ]);

    if (url.pathname === `/repos/${repository}/contents/`)
      return Response.json(
        Array.from({ length: 205 }, (_, i) => ({ path: `f${i}.ts`, type: "file" })),
      );

    if (url.pathname === `/repos/${repository}/contents/README.md`)
      return Response.json({ type: "file", path: "README.md" });

    throw new Error(`Unexpected GitHub request: ${url.pathname}`);
  });

  expect(
    await (
      await execute({
        action: "list_files",
        repository,
        ref: "feature/x",
        path: "packages/core/server src",
      })
    ).json(),
  ).toMatchObject({
    ok: true,
    result: {
      kind: "files",
      data: {
        page: 1,
        next_page: null,
        total: 2,
        paths: ["packages/core/server src/index.ts", "packages/core/server src/usage/"],
      },
    },
  });

  const second = await (
    await execute({ action: "list_files", repository, ref: "feature/x", page: 2 })
  ).json();

  expect(second).toMatchObject({
    ok: true,
    result: { data: { page: 2, next_page: null, total: 205 } },
  });
  expect(JSON.stringify(second)).toContain('["f200.ts","f201.ts","f202.ts","f203.ts","f204.ts"]');
  expect(
    await (
      await execute({ action: "list_files", repository, ref: "feature/x", path: "README.md" })
    ).json(),
  ).toMatchObject({ ok: false, code: "not_a_directory" });
  expect(fetch.mock.calls.some(([input]) => String(input).includes("/git/trees/"))).toBe(false);
  expect(fetch.mock.calls.some(([input]) => String(input).includes("/installation"))).toBe(false);
});

it("returns explicit GitHub symlink targets and keeps symlink paths in directory listings", async () => {
  const link = { type: "symlink", path: "shortcut", target: "../docs/README.md" };

  mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith("/contents/shortcut")) return Response.json(link);

    if (path.endsWith("/contents/src/main.ts")) return Response.json(publicFile);

    if (path.endsWith("/contents/"))
      return Response.json([link, { type: "dir", path: "src" }, publicFile]);

    throw new Error(`Unexpected request: ${path}`);
  });

  const read = async (path: string) =>
    (await execute({ action: "read_file", repository, ref: "main", path })).json();

  expect(await read(link.path)).toEqual({
    ok: true,
    result: { kind: "symlink", path: link.path, target: link.target },
  });
  expect(await read(publicFile.path)).toEqual({
    ok: true,
    result: { kind: "file", path: publicFile.path, sha, content: "public code" },
  });
  expect(
    await (await execute({ action: "list_files", repository, ref: "main" })).json(),
  ).toMatchObject({
    ok: true,
    result: {
      kind: "files",
      data: { paths: ["shortcut", "src/", "src/main.ts"], symlink_indices: [0], total: 3 },
    },
  });
});

it.each([
  { directoryLength: 126, annotated: true },
  { directoryLength: 243, annotated: false },
])(
  "keeps all directory paths and pagination under the tool cap (symlink indices returned: $annotated)",
  async ({ directoryLength, annotated }) => {
    const directory = "d".repeat(directoryLength);

    const all = Array.from({ length: 401 }, (_, i) => ({
      path: `${directory}/link${i}`,
      type: i === 201 ? "file" : "symlink",
    }));

    const expectedPage = all.slice(200, 400);
    const home = await githubModelHome();

    home.script(async (input) => {
      const url = new URL(String(input));

      if (url.pathname === `/repos/${repository}/contents/${directory}`) return Response.json(all);

      if (url.hostname !== "api.openai.com") throw new Error(`Unexpected request to ${url}`);

      if (home.modelRequests.at(-1)?.outputs.length) return answer("Listed the directory");

      return toolCall("github", {
        operation: { action: "list_files", repository, path: directory, ref: "main", page: 2 },
      });
    });

    await home.startWeb("List the second directory page", {
      body: { model: "gpt-5.5" },
      answer: "Listed the directory",
    });

    const output = home.toolOutputs().at(-1) ?? "";

    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024);
    const reply = JSON.parse(output);

    expect(reply).toMatchObject({
      ok: true,
      result: {
        kind: "files",
        data: {
          page: 2,
          next_page: 3,
          paths: expectedPage.map((entry) => entry.path),
        },
      },
    });

    if (annotated)
      expect(reply.result.data.symlink_indices).toEqual(
        expectedPage.flatMap((entry, index) => (entry.type === "symlink" ? [index] : [])),
      );
    else expect(reply.result.data).not.toHaveProperty("symlink_indices");
  },
);

it("marks an oversized explicit symlink target as truncated", async () => {
  const target = "x".repeat(52_000);

  mockFetch(async () => Response.json({ type: "symlink", path: "link", target }));

  const reply = await (
    await execute({ action: "read_file", repository, path: "link", ref: "main" })
  ).text();

  expect(Buffer.byteLength(reply)).toBeLessThanOrEqual(50 * 1024);
  expect(JSON.parse(reply)).toEqual({
    ok: true,
    result: { kind: "symlink", path: "link", target: target.slice(0, 2048), truncated: true },
  });
});

it("reports first-run setup: installations, allowed accounts, enrollment and App gaps", async () => {
  expect((await SELF.fetch("https://worker/api/integrations/github/onboarding")).status).toBe(401);
  await connect();
  await setAccounts(["Example"]);

  const { repositories } = await (
    await SELF.fetch("https://worker/api/integrations/github/repositories", { headers })
  ).json<{ repositories: unknown[] }>();

  const granted = {
    actions: "write",
    checks: "write",
    statuses: "read",
    contents: "write",
    pull_requests: "write",
    issues: "write",
    members: "read",
    deployments: "write",
    metadata: "read",
  };

  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname === "/app")
      return Response.json({
        permissions: { ...granted, checks: "read" },
        events: ["issue_comment", "pull_request"],
      });

    if (url.pathname === "/app/installations")
      return Response.json([
        {
          account: { login: "Example" },
          permissions: { ...granted, checks: "read" },
          events: ["issue_comment", "pull_request"],
          html_url: "https://github.com/organizations/Example/settings/installations/7",
        },
        {
          account: { login: "stranger" },
          permissions: { ...granted, checks: "read", issues: "read" },
          events: ["pull_request"],
          html_url: "https://github.com/settings/installations/8",
        },
      ]);

    throw new Error(`Unexpected request ${url}`);
  });

  const response = await SELF.fetch("https://worker/api/integrations/github/onboarding", {
    headers,
  });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    accounts: ["example"],
    installations: [
      {
        login: "Example",
        allowed: true,
        pendingApproval: false,
        settingsUrl: "https://github.com/organizations/Example/settings/installations/7",
      },
      {
        login: "stranger",
        allowed: false,
        pendingApproval: true,
        settingsUrl: "https://github.com/settings/installations/8",
      },
    ],
    enrolled: repositories.length,
    missingPermissions: ["checks: write"],
    missingEvents: ["check_run", "check_suite", "status", "workflow_run", "workflow_job"],
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("reads Actions job logs through a redirect without forwarding the token", async () => {
  await connect();
  const stamp = "2026-01-02T03:04:05.1234567Z ";

  const log = [
    ...Array.from({ length: 997 }, (_, index) => `${stamp}line ${index + 1}`),
    `${stamp}\u001b[31mFAIL\u001b[0m test/a.test.ts`,
    `${stamp}##[error]Process completed with exit code 1.`,
    `${stamp}Cleaning up`,
  ].join("\r\n");

  const job = (id: number, status: string) => ({
    id,
    run_id: 9,
    name: "test (1)",
    status,
    conclusion: status === "completed" ? "failure" : null,
    html_url: `https://github.com/example/project/actions/runs/9/job/${id}`,
    steps: [
      { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
      { number: 2, name: "Test", status: "completed", conclusion: "failure" },
    ],
  });

  const blobs: string[] = [];

  mockFetch(async (url, init) => {
    const target = new URL(String(url));
    const authorization = new Headers(init?.headers).get("Authorization");

    if (target.hostname === "results.blob.example") {
      blobs.push(authorization ?? "");

      return new Response(log);
    }

    const path = target.pathname;

    if (path === "/app/installations") return Response.json([{ id: 7 }]);

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path === "/repos/example/project") return Response.json({ private: false });

    if (path === "/repos/example/project/actions/runs/9/jobs")
      return Response.json({
        total_count: 2,
        jobs: [job(123, "completed"), job(124, "in_progress")],
      });

    if (path === "/repos/example/project/actions/jobs/123")
      return Response.json(job(123, "completed"));

    if (path === "/repos/example/project/actions/jobs/124")
      return Response.json(job(124, "in_progress"));

    if (path === "/repos/example/project/actions/jobs/125")
      return Response.json(job(125, "completed"));

    if (path === "/repos/example/project/actions/jobs/123/logs") {
      expect(authorization).toBe("Bearer installation-token");
      expect(init?.redirect).toBe("manual");

      return new Response(null, {
        status: 302,
        headers: { Location: "https://results.blob.example/logs/123?sig=signed" },
      });
    }

    if (path === "/repos/example/project/actions/jobs/125/logs")
      return new Response(null, { status: 410 });

    if (path === "/repos/example/project/actions/jobs/126" || path.endsWith("/jobs/127"))
      return Response.json({ message: "Not Found" }, { status: 404 });

    if (path === "/repos/example/project/check-runs/126")
      return Response.json({
        id: 126,
        name: "Workers Builds: secret-app",
        app: { slug: "cloudflare-workers-and-pages", name: "Cloudflare Workers and Pages" },
      });

    if (path === "/repos/example/project/check-runs/127")
      return Response.json({ message: "Not Found" }, { status: 404 });
    throw new Error(`Unexpected GitHub path ${path}`);
  });

  expect(
    await (await execute({ action: "list_workflow_jobs", repository, run_id: 9 })).json(),
  ).toMatchObject({
    ok: true,
    result: {
      kind: "workflow_jobs",
      data: {
        jobs: [
          { id: 123, conclusion: "failure", steps: [{ number: 1 }, { number: 2, name: "Test" }] },
          { id: 124, status: "in_progress" },
        ],
      },
    },
  });

  const tail = await (
    await execute({ action: "read_job_log", repository, job_id: 123 })
  ).json<{
    ok: true;
    result: {
      kind: string;
      data: {
        job: { failed_steps: unknown[] };
        total_lines: number;
        start_line: number;
        end_line: number;
        next_offset: number | null;
        errors: { line: number; text: string }[];
        content: string;
      };
    };
  }>();

  expect(tail.result.kind).toBe("job_log");
  expect(tail.result.data).toMatchObject({
    job: { failed_steps: [{ number: 2, name: "Test" }] },
    total_lines: 1000,
    start_line: 701,
    end_line: 1000,
    next_offset: null,
    errors: [{ line: 999, text: "##[error]Process completed with exit code 1." }],
  });

  const lines = tail.result.data.content.split("\n");

  expect(lines).toHaveLength(300);
  expect(lines[0]).toBe("line 701");
  expect(lines.at(-3)).toBe("FAIL test/a.test.ts");
  expect(tail.result.data.content).not.toContain("\r");

  expect(
    await (
      await execute({ action: "read_job_log", repository, job_id: 123, offset: 2, limit: 3 })
    ).json(),
  ).toMatchObject({
    ok: true,
    result: {
      data: { start_line: 2, end_line: 4, next_offset: 5, content: "line 2\nline 3\nline 4" },
    },
  });

  expect(blobs).toEqual(["", ""]);

  expect(
    await (await execute({ action: "read_job_log", repository, job_id: 124 })).json(),
  ).toMatchObject({
    ok: false,
    code: "job_in_progress",
    message: expect.stringContaining("in_progress"),
  });

  expect(
    await (await execute({ action: "read_job_log", repository, job_id: 125 })).json(),
  ).toMatchObject({
    ok: false,
    code: "not_found",
    message: expect.stringContaining("expired"),
  });

  expect(await (await execute({ action: "read_job_log", repository, job_id: 126 })).json()).toEqual(
    {
      ok: false,
      code: "not_actions_job",
      message:
        "Check run 126 (Workers Builds: secret-app) is not a GitHub Actions job. read_job_log reads only GitHub Actions jobs, and Cloudflare Workers and Pages reported this check. Look at the check's own output (its title and summary in read_pull_request_checks) and its details_url, or use the provider's own tooling: if this session has a connected MCP server for that provider, read the build or run log through it.",
    },
  );

  expect(
    await (await execute({ action: "read_job_log", repository, job_id: 127 })).json(),
  ).toMatchObject({
    ok: false,
    code: "not_found",
    message: "example/project has no Actions job 127",
  });
});

type RunFilters = {
  repository?: string | undefined;
  workflow?: string | number;
  branch?: string;
  head_sha?: string;
  event?: string;
  page?: number;
  per_page?: number;
};

const runsPath = `/repos/${repository}/actions/runs`;

const runsRequest = (filters: RunFilters = {}) => ({
  operation: { action: "list_workflow_runs", repository, ...filters },
});

const listRuns = (filters?: RunFilters) =>
  post("/api/integrations/github/execute", runsRequest(filters));

const runView = (id: number, created_at: string, conclusion: string | null) => ({
  id,
  name: "Deploy",
  path: ".github/workflows/deploy.yml",
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  event: "push",
  head_branch: "main",
  head_sha: sha,
  created_at,
  updated_at: "2026-03-04T11:00:00Z",
  url: `https://github.com/${repository}/actions/runs/${id}`,
});

const runPayload = ({ url, ...run }: ReturnType<typeof runView>) => ({
  ...run,
  html_url: url,
  url: `https://api.github.com${runsPath}/${run.id}`,
  workflow_id: 42,
  pull_requests: [],
  head_commit: { message: "large commit message ".repeat(1000) },
  repository: { full_name: repository },
});

it("lists compact newest-first runs with default paging and no App, including PR-less pushes whose ids list jobs", async () => {
  const runs = [
    runView(29, "2026-03-04T10:00:00Z", null),
    runView(28, "2026-03-04T09:00:00Z", "success"),
  ];

  const calls: string[] = [];
  mockFetch(async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    calls.push(pathname);
    expect(init?.method ?? "GET").toBe("GET");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);

    if (pathname === runsPath) {
      expect([...searchParams].sort()).toEqual([
        ["page", "1"],
        ["per_page", "10"],
      ]);

      return Response.json({ total_count: 2, workflow_runs: runs.map(runPayload) });
    }

    if (pathname === `${runsPath}/29/jobs`) return Response.json({ total_count: 0, jobs: [] });
    throw new Error(`Unexpected GitHub request: ${pathname}`);
  });

  const response = await listRuns();
  expect(response.status).toBe(200);
  const body = await response.json<{ result: { data: { runs: { id: number }[] } } }>();
  expect(body).toEqual({
    ok: true,
    result: {
      kind: "workflow_runs",
      data: { page: 1, page_size: 10, total_count: 2, next_page: null, runs },
    },
  });
  const run_id = body.result.data.runs[0].id;
  expect(
    await (await execute({ action: "list_workflow_jobs", repository, run_id })).json(),
  ).toMatchObject({ ok: true, result: { kind: "workflow_jobs", data: { run_id, jobs: [] } } });
  expect(calls).toEqual([runsPath, `${runsPath}/29/jobs`]);
});

it("lists an unnamed GitHub run with name null without dropping any other run", async () => {
  const named = runView(29, "2026-03-04T10:00:00Z", "success");
  const unnamed = runView(28, "2026-03-04T09:00:00Z", null);
  const payload = { ...runPayload(unnamed), name: undefined };

  const fetch = mockFetch(async (input) => {
    expect(new URL(String(input)).pathname).toBe(runsPath);

    return Response.json({ total_count: 2, workflow_runs: [runPayload(named), payload] });
  });

  const response = await listRuns();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    result: {
      kind: "workflow_runs",
      data: {
        page: 1,
        page_size: 10,
        total_count: 2,
        next_page: null,
        runs: [named, { ...unnamed, name: null }],
      },
    },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

const escapedRunBranch = "feature/canary";

it.each([
  ["workflow filename", { workflow: "deploy.yml" }],
  ["workflow filename with URL delimiters", { workflow: "deploy ?k=v&x=#preview.yml" }],
  ["numeric workflow id", { workflow: 42 }],
  ["string workflow id", { workflow: "42" }],
  ["branch with a slash", { branch: escapedRunBranch }],
  ["head sha", { head_sha: sha }],
  ["uppercase head sha", { head_sha: sha.toUpperCase() }],
  ["event", { event: "push" }],
  [
    "all filters",
    { workflow: "deploy.yml", branch: escapedRunBranch, head_sha: sha, event: "push" },
  ],
] as const)("forwards workflow run filters for %s without splitting values", async (_, filters) => {
  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    const { workflow, head_sha, ...query } = {
      workflow: undefined,
      head_sha: undefined,
      ...filters,
    };

    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).toBe(
      workflow === undefined
        ? runsPath
        : `/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs`,
    );
    expect(url.hash).toBe("");
    expect([...url.searchParams].sort()).toEqual(
      [
        ...Object.entries({ ...query, ...(head_sha && { head_sha: head_sha.toLowerCase() }) }),
        ["page", "1"],
        ["per_page", "10"],
      ].sort(),
    );

    return Response.json({ total_count: 0, workflow_runs: [] });
  });

  const response = await listRuns(filters);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, result: { data: { runs: [] } } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("fetches the requested workflow runs page at maximum size and indicates both next and last pages", async () => {
  const pages: string[] = [];
  mockFetch(async (input) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe(runsPath);
    expect(url.searchParams.get("per_page")).toBe("25");
    const page = url.searchParams.get("page") ?? "";
    pages.push(page);
    url.searchParams.set("page", "3");

    return Response.json(
      {
        total_count: 51,
        workflow_runs: Array.from({ length: page === "2" ? 25 : 1 }, (_, i) =>
          runPayload(runView(29 - i, "2026-03-04T10:00:00Z", "success")),
        ),
      },
      page === "2" ? { headers: { Link: `<${url}>; rel="next", <${url}>; rel="last"` } } : {},
    );
  });

  for (const page of [2, 3]) {
    const response = await listRuns({ page, per_page: 25 });
    expect(response.status).toBe(200);
    const body = await response.json<{ result: { data: { runs: unknown[] } } }>();
    expect(body).toMatchObject({
      ok: true,
      result: { data: { page, page_size: 25, total_count: 51, next_page: page === 2 ? 3 : null } },
    });
    expect(body.result.data.runs).toHaveLength(page === 2 ? 25 : 1);
  }

  expect(pages).toEqual(["2", "3"]);
});

it.each([true, false])(
  "paginates beyond 1,000 runs only without filters (filtered: %s)",
  async (filtered) => {
    const fetch = mockFetch(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe(runsPath);
      expect(url.searchParams.get("page")).toBe("40");
      expect(url.searchParams.get("per_page")).toBe("25");
      expect(url.searchParams.get("branch")).toBe(filtered ? "main" : null);
      url.searchParams.set("page", "41");

      return Response.json(
        {
          total_count: 1_025,
          workflow_runs: Array.from({ length: 25 }, (_, index) =>
            runPayload(runView(55 - index, "2026-03-04T10:00:00Z", "success")),
          ),
        },
        filtered ? {} : { headers: { Link: `<${url}>; rel="next", <${url}>; rel="last"` } },
      );
    });

    const filters: RunFilters = { page: 40, per_page: 25 };

    if (filtered) filters.branch = "main";
    const response = await listRuns(filters);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      result: { data: { page: 40, page_size: 25, next_page: filtered ? null : 41 } },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["traversal", "feature/../canary"],
  ["traversal and query delimiters", "feature/../canary ?k=v&x=#preview"],
  ["space", "feature/canary preview"],
  ["question mark", "feature/canary?preview"],
  ["ampersand", "feature/canary&preview"],
  ["fragment marker", "feature/canary#preview"],
  ["plus sign", "feature/canary+preview"],
  ["percent sign", "feature/canary%preview"],
])(
  "rejects a workflow runs branch with %s just as an existing branch action does",
  async (_, branch) => {
    expect(Schema.is(GitHubRequest)({ operation: { ...openPull("Change"), branch } })).toBe(false);

    const fetch = mockFetch(async () => {
      throw new Error("Invalid branch must not reach GitHub");
    });

    expect((await listRuns({ branch })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["missing repository", { repository: undefined }],
  ["invalid repository", { repository: "../invalid" }],
  ["overlong branch", { branch: "a".repeat(1024) }],
  ["control character in workflow", { workflow: "deploy\n.yml" }],
  ["lone surrogate in workflow", { workflow: "\ud800.yml" }],
  ["control character in event", { event: "push\0" }],
  ["short head sha", { head_sha: sha.slice(1) }],
  ["nonhex head sha", { head_sha: "z".repeat(40) }],
  ["zero page", { page: 0 }],
  ["negative page", { page: -1 }],
  ["page size above maximum", { per_page: 26 }],
] as const)(
  "rejects workflow run requests with %s without contacting GitHub",
  async (_, filters) => {
    const fetch = mockFetch(async () => {
      throw new Error("Invalid input must not reach GitHub");
    });

    expect((await listRuns(filters)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["public without App", true, false, false, true],
  ["public without account approval", true, true, false, true],
  ["private without App", false, false, false, false],
  ["private with App and approval", false, true, true, true],
  ["private with App but denied account", false, true, false, false, true],
  ["private metadata with App and approval", false, true, true, true, true],
  ["unknown repository", null, true, true, false],
] as const)(
  "shares workflow runs and jobs access for %s",
  async (_, publicRepo, appConnected, approved, allowed, privateMetadata: boolean = false) => {
    if (appConnected) {
      await connect();

      if (!approved) {
        const response = await SELF.fetch("https://worker/api/integrations/github/accounts", {
          method: "PUT",
          headers,
          body: JSON.stringify({ accounts: ["unrelated-fixture-account"] }),
        });

        expect(response.status).toBe(200);
      }
    }

    const jobsPath = `${runsPath}/29/jobs`;
    const workflowPath = `/repos/${repository}/actions/workflows/deploy.yml/runs`;
    const actionsReads: { path: string; authorization: string | null }[] = [];
    const grants: { permissions: Record<string, string> }[] = [];
    mockFetch(async (input, init) => {
      const { pathname } = new URL(String(input));

      const authorization = new Headers(init?.headers).get("authorization");
      const installed = authorization === "Bearer actions-installation-token";

      const missing = () => Response.json({ message: "Not Found" }, { status: 404 });

      if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

      if (pathname === "/app/installations/7/access_tokens") {
        const grant = JSON.parse(String(init?.body));
        grants.push(grant);

        return Response.json({
          token:
            grant.permissions.actions === "read" ? "actions-installation-token" : "metadata-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }

      if (pathname === `/repos/${repository}/installation`)
        return publicRepo === null ? missing() : Response.json({ id: 7 });

      if (pathname === `/repos/${repository}`)
        return publicRepo === true || (publicRepo === false && (installed || privateMetadata))
          ? Response.json({ private: !publicRepo })
          : missing();

      if (pathname === runsPath || pathname === workflowPath || pathname === jobsPath) {
        actionsReads.push({ path: pathname, authorization });

        if (publicRepo !== true && !(publicRepo === false && installed)) return missing();

        return pathname === runsPath
          ? Response.json({ total_count: 0, workflow_runs: [] })
          : Response.json({ total_count: 0, jobs: [] });
      }

      throw new Error(`Unexpected GitHub request: ${pathname}`);
    });
    const jobs = await execute({ action: "list_workflow_jobs", repository, run_id: 29 });
    const runs = await listRuns();
    expect(runs.status).toBe(jobs.status);
    const jobsReply = await jobs.json();
    const runsReply = await runs.json();
    expect(jobsReply).toMatchObject({ ok: allowed });
    expect(runsReply).toMatchObject({ ok: allowed });

    if (allowed) {
      expect(actionsReads.map(({ path }) => path)).toEqual([jobsPath, runsPath]);
    } else {
      expect(runsReply).toEqual(jobsReply);

      const workflow = await listRuns({ workflow: "deploy.yml" });
      expect(workflow.status).toBe(jobs.status);
      const workflowReply = await workflow.json();
      expect(workflowReply).toEqual(jobsReply);
      expect(JSON.stringify(workflowReply)).not.toContain("has no workflow");
      expect(actionsReads).toEqual(
        appConnected
          ? []
          : [jobsPath, runsPath, workflowPath].map((path) => ({ path, authorization: null })),
      );
    }

    if (publicRepo === false && allowed) {
      expect(actionsReads.map(({ authorization }) => authorization)).toEqual(
        Array(2).fill("Bearer actions-installation-token"),
      );
      expect(grants).toContainEqual(
        expect.objectContaining({
          repositories: [repository.split("/")[1]],
          permissions: GITHUB_APP_READ_PERMISSIONS,
        }),
      );
    } else {
      expect(grants.some((grant) => "actions" in grant.permissions)).toBe(false);
    }
  },
);

it.each([403, 404])(
  "reports GitHub workflow runs HTTP %i with the same error shape as jobs",
  async (status) => {
    const actionsReads: string[] = [];
    const workflowPath = `/repos/${repository}/actions/workflows/deploy.yml/runs`;
    const jobsPath = `${runsPath}/29/jobs`;
    mockFetch(async (input) => {
      const { pathname } = new URL(String(input));

      if (pathname === `/repos/${repository}`) return Response.json({ private: false });

      if (pathname === workflowPath || pathname === jobsPath) {
        actionsReads.push(pathname);

        return Response.json({ message: status === 404 ? "Not Found" : "Forbidden" }, { status });
      }

      throw new Error(`Unexpected GitHub request: ${pathname}`);
    });
    const jobs = await execute({ action: "list_workflow_jobs", repository, run_id: 29 });
    const runs = await listRuns({ workflow: "deploy.yml" });
    expect(runs.status).toBe(jobs.status);
    const jobsReply = await jobs.json<{ ok: boolean; code: string }>();
    expect(jobsReply.ok).toBe(false);
    expect(await runs.json()).toEqual({
      ok: false,
      code: jobsReply.code,
      message: expect.any(String),
    });
    expect(actionsReads).toEqual([jobsPath, workflowPath]);
  },
);

it("allows read-only sessions to list workflow runs without a GitHub mutation", async () => {
  const request = Schema.decodeUnknownSync(GitHubRequest)(runsRequest());
  const calls: { method: string; path: string }[] = [];
  mockFetch(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({ method: init?.method ?? "GET", path });

    if (path === runsPath) return Response.json({ total_count: 0, workflow_runs: [] });
    throw new Error(`Unexpected GitHub request: ${path}`);
  });
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const harness = agent["harness"];

    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await harness.commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, conversation.id);
      workspace.config = workspaceConfig({ repository }, String(conversation.id), {
        readOnly: true,
      });
    }, BACKGROUND_CONTEXT);
    expect(await agent["githubForSession"](conversation.id, request)).toMatchObject({
      ok: true,
      result: { kind: "workflow_runs", data: { runs: [] } },
    });
  });
  expect(calls).toEqual([{ method: "GET", path: runsPath }]);
});

function privacyGitHub(target: { private: boolean }, posted: string[]) {
  mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;

    if (path === "/app/installations")
      return Response.json([
        { id: 7, account: { login: "example" } },
        { id: 8, account: { login: "another-owner" } },
      ]);

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path === "/installation/repositories")
      return Response.json({
        repositories: [
          { full_name: "example/project", ...target },
          { full_name: "example/secret-app", private: true, visibility: "private" },
          { full_name: "example/website", private: true, visibility: "private" },
          { full_name: "example/zephyr", private: false, visibility: "public" },
          { full_name: "another-owner/zephyr", private: true, visibility: "private" },
          { full_name: "another-owner/handbook", private: true, visibility: "internal" },
        ],
      });

    if (path === "/repos/example/project")
      return Response.json({ default_branch: "main", ...target });

    if (path === "/repos/example/project/pulls/49" && init?.method === "GET")
      return Response.json({ state: "open", head: { sha } });

    if (init?.method === "POST" || init?.method === "PATCH" || init?.method === "PUT") {
      posted.push(path);

      if (path.endsWith("/replies"))
        return Response.json({ id: 99, user: null, body: "", path: "a.ts", html_url: "reply" });

      if (path.includes("/contents/")) return Response.json({ commit: { sha } }, { status: 201 });

      return Response.json(
        { number: 49, html_url: "https://github.com/example/project/pull/49" },
        { status: 201 },
      );
    }

    throw new Error(`Unexpected GitHub request ${init?.method ?? "GET"} ${path}`);
  });
}

const openPull = (body: string, title = "Speed up checkouts") => ({
  action: "open_pull_request" as const,
  repository,
  branch: "dolly/session-1",
  base: "main",
  title,
  body,
});

it("refuses writes to a public repository that name a private one the App can reach", async () => {
  await connect();
  const posted: string[] = [];
  privacyGitHub({ private: false }, posted);

  const leaks = [
    "Benchmarked example/secret-app: 41,000 commits, 2.1 GB .git, checkout in 94s.",

    "Cloning Secret-App took twice as long.",
    "Seen in https://github.com/Example/Secret-App/pull/3.",

    "Mirrors the config of example/website.",
    "Copied from another-owner/handbook.",

    "Fails in another-owner/zephyr too.",
  ];

  for (const body of leaks) {
    const result = await (await execute(openPull(body))).json<{ code: string; message: string }>();

    expect(result).toMatchObject({ ok: false, code: "names_private_repository" });
    expect(result.message).toContain("example/project is public");
    expect(result.message).toContain("a larger private repository");
  }

  const writes = [
    openPull("Faster checkouts.", "Port the secret-app cache"),
    {
      action: "create_review" as const,
      repository,
      number: 49,
      commit_id: sha,
      body: "Looks fine.",
      event: "COMMENT" as const,
      comments: [{ path: "a.ts", line: 2, side: "RIGHT" as const, body: "As in secret-app." }],
    },
    {
      action: "reply_to_review_comment" as const,
      repository,
      number: 49,
      comment_id: 5,
      body: "Same as example/secret-app.",
    },
    { action: "update_pull_request" as const, repository, number: 49, body: "See secret-app." },
    {
      action: "write_file" as const,
      repository,
      branch: "dolly/session-1",
      path: "test/fixture.json",
      content: '{ "mirrors": "example/secret-app" }',
      message: "Add a fixture",
    },
    {
      action: "write_file" as const,
      repository,
      branch: "dolly/session-1",
      path: "notes.md",
      content: "Notes",
      message: "Match secret-app's setup",
    },
  ];

  for (const write of writes)
    expect(await (await execute(write)).json()).toMatchObject({
      ok: false,
      code: "names_private_repository",
    });

  expect(posted).toEqual([]);
});

it("lets a public repository's writes name itself, public repositories and common words", async () => {
  await connect();
  const posted: string[] = [];
  privacyGitHub({ private: false }, posted);

  const body = [
    "Changes example/project (see https://github.com/example/project/pull/48) and the project's",
    "website. Tested against example/zephyr and a larger private repository; the zephyr",
    "fixture and the secret-application flag are unchanged.",
  ].join(" ");

  expect(await (await execute(openPull(body))).json()).toEqual({
    ok: true,
    result: {
      kind: "pull_request",
      number: 49,
      url: "https://github.com/example/project/pull/49",
      draft: true,
    },
  });
  expect(posted).toEqual(["/repos/example/project/pulls"]);
});

it("lets a private repository's writes name other private repositories", async () => {
  await connect();
  const posted: string[] = [];
  privacyGitHub({ private: true }, posted);

  expect(
    await (
      await execute(openPull("Benchmarked example/secret-app: 41,000 commits, 2.1 GB .git."))
    ).json(),
  ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 49 } });
  expect(posted).toEqual(["/repos/example/project/pulls"]);
});

it.each([
  ["keeps a revoked account's private names in the public-write guard", false],
  [
    "refreshes the public-write guard for a newly allowed account even if CI publication fails",
    true,
  ],
] as const)("%s", async (_, grant) => {
  await connect();

  const configure = (accounts: string[]) =>
    SELF.fetch("https://worker/api/integrations/github/accounts", {
      method: "PUT",
      headers,
      body: JSON.stringify({ accounts }),
    });

  if (grant) expect((await configure(["example"])).status).toBe(200);

  const posted: string[] = [];

  mockFetch(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const token = new Headers(init?.headers).get("authorization");

    if (path === "/app/installations")
      return Response.json([
        { id: 7, account: { login: "example" } },
        { id: 8, account: { login: "another-owner" } },
      ]);

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: path.includes("/7/") ? "example-token" : "another-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (path === "/installation/repositories")
      return Response.json({
        repositories: token?.includes("another-token")
          ? [{ full_name: "another-owner/handbook", private: true, visibility: "internal" }]
          : [{ full_name: "example/project", private: false, visibility: "public" }],
      });

    if (path === "/repos/example/project")
      return Response.json({ default_branch: "main", private: false });

    if (init?.method === "POST") {
      posted.push(path);

      return Response.json(
        { number: 49, html_url: "https://github.com/example/project/pull/49" },
        { status: 201 },
      );
    }

    throw new Error(`Unexpected GitHub request ${init?.method ?? "GET"} ${path}`);
  });

  expect((await execute(openPull("Faster checkouts."))).status).toBe(200);
  expect(posted).toEqual(["/repos/example/project/pulls"]);

  if (grant) {
    const publish = await runInDurableObject(env.GITHUB_INBOX.getByName(CI_AUTH_NAME), (_, state) =>
      vi.spyOn(state.storage, "transaction").mockRejectedValue(new Error("CI auth unavailable")),
    );

    try {
      const result = await configure(["example", "another-owner"]);
      expect(await result.json()).toMatchObject({ error: "CI auth unavailable" });
    } finally {
      publish.mockRestore();
    }
  } else expect((await configure(["example"])).status).toBe(200);

  const result = await (
    await execute(openPull("Copied from another-owner/handbook."))
  ).json<{ code: string }>();

  expect(result).toMatchObject({ code: "names_private_repository" });
  expect(posted).toEqual(["/repos/example/project/pulls"]);
});

it("refuses a workspace commit to a public repository whose message names a private one", async () => {
  await connect();
  const posted: string[] = [];
  const target = { private: false };
  privacyGitHub(target, posted);
  const agent = env.AGENT.getByName("owner");

  await runInDurableObject(agent, async (instance) => {
    const harness = instance["harness"];

    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await harness.commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, conversation.id)).config = workspaceConfig(
        { repository },
        "44",
      );
    }, BACKGROUND_CONTEXT);

    const commit = { action: "commit" as const, message: "Match the example/secret-app setup" };

    expect(await instance["runWorkspace"](conversation.id, commit)).toMatchObject({
      ok: false,
      code: "names_private_repository",
    });

    target.private = true;
    await expect(instance["runWorkspace"](conversation.id, commit)).rejects.toThrow(
      /Container|container/,
    );
  });
});

it("refuses a push to a public repository that it can't check for private repository names", async () => {
  await connect();
  const config = workspaceConfig({ repository }, "45");
  let upstream = 0;

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname === "/app/installations")
      return Response.json([{ id: 7, account: { login: "example" } }]);

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (url.pathname === "/installation/repositories")
      return Response.json({
        repositories: [
          { full_name: "example/project", private: false, visibility: "public" },
          { full_name: "example/secret-app", private: true, visibility: "private" },
        ],
      });

    return Response.json({ default_branch: "main", private: false });
  });
  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  const { sandbox } = await gitSandbox(config);

  const response = await gitRequest(
    sandbox,
    config,
    new Request(`http://github.workspace/${repository}.git/git-receive-pack`, {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    }),
  );

  expect(response.status).toBe(403);
  expect(response.text).toContain("couldn't check this push's commits");
  expect(upstream).toBe(0);
});

it("asks the control plane for one git grant per operation, not one per request", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "46");
  const { sandbox, calls } = await gitSandbox(config);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const info = new Request(
    "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
  );

  const pack = new Request("http://github.workspace/another-owner/project.git/git-upload-pack", {
    method: "POST",
    body: "0000PACK",
  });

  expect((await gitRequest(sandbox, config, info)).status).toBe(200);
  expect((await gitRequest(sandbox, config, pack)).status).toBe(200);

  expect(calls).toEqual([{ guard: "token", host: "owner" }]);

  await runInDurableObject(sandbox, (instance) => {
    instance["gitGrantIdleMs"] = -1;
  });

  expect((await gitRequest(sandbox, config, info.clone())).status).toBe(200);
  expect(tokenCalls(calls)).toEqual(["owner", "owner"]);
});

it("keeps one token per git operation, and reads each guard fact where its guard uses it", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "64");
  const { sandbox, calls } = await gitSandbox(config);
  let upstream = 0;

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  const push = () =>
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    });

  for (const request of [
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: "0000",
    }),
    push(),
  ])
    expect((await gitRequest(sandbox, config, request)).status).toBe(200);

  expect(calls).toEqual([
    { guard: "token", host: "owner" },
    { guard: "facts", host: "owner" },
    { guard: "facts", host: "owner" },
    { guard: "policy", host: "owner" },
  ]);
  expect(upstream).toBe(3);

  const plain = await gitSandbox(config);

  for (const request of [
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
    push(),
  ])
    expect((await gitRequest(plain.sandbox, config, request)).status).toBe(200);

  expect(plain.calls).toEqual([
    { guard: "token", host: "owner" },
    { guard: "facts", host: "owner" },
    { guard: "policy", host: "owner" },
  ]);

  calls.length = 0;
  expect((await gitRequest(sandbox, config, push())).status).toBe(200);
  expect(calls).toEqual([
    { guard: "facts", host: "owner" },
    { guard: "policy", host: "owner" },
  ]);
});

it("stops a revoked account within one git grant window, not at the token's expiry", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "48");
  const { sandbox, calls } = await gitSandbox(config);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const read = () =>
    gitRequest(
      sandbox,
      config,
      new Request(
        "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
      ),
    );

  expect((await read()).status).toBe(200);

  await setAccounts([]);
  expect((await read()).status).toBe(200);

  await runInDurableObject(sandbox, (instance) => {
    instance["gitGrantIdleMs"] = -1;
  });

  expect((await read()).status).toBe(502);
  expect(tokenCalls(calls)).toEqual(["owner", "owner"]);
});

it("scopes a git grant to the one repository, read for a fetch and code for a push", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "49");
  const { sandbox } = await gitSandbox(config);

  const minted: { scope: string; repositories: string[] }[] = [];
  const used: string[] = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      used.push(new Headers(init?.headers).get("Authorization") ?? "");

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens")) {
      // SAFETY: the App's own token request, which this test wrote: two fields it sets.
      const body = JSON.parse(String(init?.body)) as {
        repositories: string[];
        permissions: Record<string, string>;
      };

      const write = body.permissions.contents === "write";

      minted.push({ scope: write ? "write" : "read", repositories: body.repositories });

      return Response.json({
        token: write ? "code-token" : "read-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }

    return Response.json({ default_branch: "main", private: true });
  });

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  for (const request of [
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    }),
  ])
    expect((await gitRequest(sandbox, config, request)).status).toBe(200);

  expect(minted).toEqual([
    { scope: "read", repositories: ["project"] },
    { scope: "write", repositories: ["project"] },
  ]);
  expect(used).toEqual([
    `Basic ${btoa("x-access-token:read-token")}`,
    `Basic ${btoa("x-access-token:code-token")}`,
  ]);
});

const repositorySettings = "/api/integrations/github/repositories";

function setWorkflowPush(
  repository: string,
  allowWorkflowPush: boolean,
  requestHeaders: HeadersInit = headers,
) {
  return SELF.fetch(`https://worker${repositorySettings}`, {
    method: "PUT",
    headers: requestHeaders,
    body: JSON.stringify({ repository, allowWorkflowPush }),
  });
}

async function enrolledWorkflowFixtures() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const entry = { defaultBranch: "main", private: true, description: null };

    await state.storage.put("github:repositories", [
      { ...entry, fullName: repository },
      { ...entry, fullName: "example/other" },
    ]);
  });
}

it("allows only owner settings to change workflow push opt-ins on enrolled repos", async () => {
  await connect();
  await enrolledWorkflowFixtures();

  const settings = async () =>
    (await SELF.fetch(`https://worker${repositorySettings}`, { headers })).json();

  const initial = await settings();

  expect((await setWorkflowPush(repository, true, { ...headers, Cookie: "" })).status).toBe(401);
  expect(
    (await setWorkflowPush(repository, true, { ...headers, Origin: "https://example.org" })).status,
  ).toBe(403);
  expect(
    (
      await post("/api/integrations/github/execute", {
        operation: { action: "enroll_repository", repository, allowWorkflowPush: true },
      })
    ).status,
  ).toBe(400);
  const session = env.AGENT.getByName(`session-${crypto.randomUUID()}`);

  await runInDurableObject(session, async (agent) => {
    expect(() => agent.githubEnrollRepository(repository, false, true)).toThrow("owner only");
  });
  expect(await settings()).toEqual(initial);
  expect((await setWorkflowPush("example/unenrolled", true)).status).toBe(409);

  mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: "read-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (path === `/repos/${repository}`) return Response.json({ id: 101, default_branch: "main" });

    throw new Error(`Unexpected GitHub request: ${path}`);
  });

  expect((await setWorkflowPush("EXAMPLE/PROJECT", true)).status).toBe(200);
  await abortAllDurableObjects();
  expect(await settings()).toMatchObject({
    repositories: [
      { fullName: repository, workflowPushRepositoryId: 101 },
      { fullName: "example/other" },
    ],
  });

  const previousEnrollment = Schema.Array(
    Schema.Struct({
      fullName: Repository,
      defaultBranch: Schema.String,
      private: Schema.Boolean,
      description: Schema.NullOr(Schema.String),
    }),
  );

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const records = Schema.decodeUnknownSync(previousEnrollment)(
      await state.storage.get("github:repositories"),
    );

    expect(records.map((record) => record.fullName)).toEqual([repository, "example/other"]);
  });
});

it("isolates workflow push permissions from ordinary grants and keeps the existing push guards", async () => {
  await connect();
  await enrolledWorkflowFixtures();
  const config = workspaceConfig({ repository }, "65");
  const other = workspaceConfig({ repository: "example/other" }, "66");
  const { sandbox } = await gitSandbox(config, `session-${crypto.randomUUID()}`);
  const otherSandbox = (await gitSandbox(other)).sandbox;

  const codePermissions = {
    pull_requests: "write",
    issues: "write",
    contents: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };

  const minted: unknown[] = [];
  const forwarded: string[] = [];
  let appHasGrant = false;
  let repoId = 101;
  let pauseElevatedLookup = false;
  let toggleDuringMint = false;

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      const token = atob(new Headers(init?.headers).get("Authorization")?.slice(6) ?? "");
      forwarded.push(token);

      return init?.method === "GET" || token.endsWith(":workflows")
        ? new Response("OK")
        : new Response("GitHub refused the workflow update", { status: 403 });
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens")) {
      const body = await new Response(String(init?.body)).json<{
        repositories?: string[];
        repository_ids?: number[];
        permissions: Record<string, string>;
      }>();

      const mode = body.permissions.workflows === "write" ? "workflows" : body.permissions.contents;

      if (body.permissions.actions === "read" && body.permissions.contents === "write")
        minted.push(body);

      if (mode === "workflows" && !appHasGrant)
        return Response.json({ message: "Permissions are not granted" }, { status: 422 });

      if (mode === "workflows" && toggleDuringMint) {
        toggleDuringMint = false;
        expect((await setWorkflowPush(repository, false)).status).toBe(200);
        expect((await setWorkflowPush(repository, true)).status).toBe(200);
      }

      return Response.json({
        token: `${body.repository_ids?.[0] ?? body.repositories?.[0]}:${mode}`,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }

    if (url.pathname === `/repos/${repository}` || url.pathname === `/repos/${other.repository}`) {
      if (
        pauseElevatedLookup &&
        new Headers(init?.headers).get("Authorization") === "Bearer 101:workflows"
      ) {
        pauseElevatedLookup = false;
        expect((await setWorkflowPush(repository, false)).status).toBe(200);
      }

      return Response.json({
        id: url.pathname.endsWith("/other") ? 202 : repoId,
        default_branch: "main",
        private: true,
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.pathname}`);
  });

  const push = (branch = config.branch, target = config, checkout = sandbox) => {
    const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${branch}\0report-status\n`;

    return gitRequest(
      checkout,
      target,
      new Request(`http://github.workspace/${target.repository}.git/git-receive-pack`, {
        method: "POST",
        body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
      }),
    );
  };

  expect(await push()).toMatchObject({ status: 403, text: "GitHub refused the workflow update" });
  expect(minted).toEqual([{ repositories: ["project"], permissions: codePermissions }]);
  expect((await setWorkflowPush(repository, true)).status).toBe(200);

  expect(await push("main")).toMatchObject({
    status: 403,
    text: expect.stringContaining("default branch (main)"),
  });
  expect(minted).toHaveLength(1);
  const missingGrant = await push();

  expect(missingGrant.status).toBe(403);
  expect(missingGrant.text).toContain("Workflows: Read and write");
  expect(missingGrant.text).toContain("turn off Workflow pushes");
  expect(forwarded).toEqual(["x-access-token:project:write"]);
  appHasGrant = true;
  expect((await push()).status).toBe(200);
  expect((await push()).status).toBe(200);
  expect(
    (
      await gitRequest(
        sandbox,
        config,
        new Request(`http://github.workspace/${repository}.git/info/refs?service=git-receive-pack`),
      )
    ).status,
  ).toBe(200);
  expect(await push(other.branch, other, otherSandbox)).toMatchObject({ status: 403 });
  repoId = 202;
  expect(await push()).toMatchObject({ status: 403, text: "GitHub refused the workflow update" });
  repoId = 101;
  pauseElevatedLookup = true;
  expect(await push()).toMatchObject({
    status: 403,
    text: expect.stringContaining("no longer enabled"),
  });
  expect(await sandbox.gitGrant({ repository, write: true, workflowRepositoryId: 101 })).toEqual({
    ok: false,
    code: "workflows_refused",
    message: expect.stringContaining("no longer enabled"),
  });
  expect(await push()).toMatchObject({ status: 403, text: "GitHub refused the workflow update" });
  expect(forwarded).toEqual([
    "x-access-token:project:write",
    "x-access-token:101:workflows",
    "x-access-token:101:workflows",
    "x-access-token:project:write",
    "x-access-token:other:write",
    "x-access-token:project:write",
    "x-access-token:project:write",
  ]);
  expect(minted).toEqual([
    { repositories: ["project"], permissions: codePermissions },
    { repository_ids: [101], permissions: { ...codePermissions, workflows: "write" } },
    { repository_ids: [101], permissions: { ...codePermissions, workflows: "write" } },
    { repositories: ["other"], permissions: codePermissions },
  ]);

  expect((await setWorkflowPush(repository, true)).status).toBe(200);
  toggleDuringMint = true;
  expect(await push()).toMatchObject({
    status: 403,
    text: expect.stringContaining("no longer enabled"),
  });
  expect((await push()).status).toBe(200);
  expect(minted.slice(4)).toEqual([
    { repository_ids: [101], permissions: { ...codePermissions, workflows: "write" } },
    { repository_ids: [101], permissions: { ...codePermissions, workflows: "write" } },
  ]);

  await runInDurableObject(sandbox, (instance) => {
    const mintPolicy = instance["mintPolicy"].bind(instance);

    instance["mintPolicy"] = async (host: string, input: GitFactsRequest) => {
      const policy = await mintPolicy(host, input);

      repoId = 202;
      expect((await setWorkflowPush(repository, true)).status).toBe(200);

      return policy;
    };
  });
  expect(await push()).toMatchObject({
    status: 403,
    text: expect.stringContaining("no longer enabled"),
  });
  expect(minted).toHaveLength(6);
  expect(
    await (
      await execute({
        action: "write_file",
        repository,
        branch: config.branch,
        path: ".github/workflows/check.yml",
        sha,
        content: "name: Fixture",
        message: "Fixture",
      })
    ).json(),
  ).toMatchObject({ ok: false, code: "workflow_denied" });
});

it("keeps the git token in memory: the sandbox stores a name, never a credential", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "50");
  const { sandbox } = await gitSandbox(config);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const read = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(read.status).toBe(200);

  const stored = await runInDurableObject(sandbox, async (_, state) => state.storage.list());

  expect([...stored.keys()].sort()).toEqual(["workspace", "workspace:agent"]);
  expect(stored.get("workspace:agent")).toBe("owner");
  expect(JSON.stringify([...stored.values()])).not.toContain("private-installation-token");
});

it("asks owner for a checkout that recorded no host object, as every sandbox did before grants", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "51");
  const { sandbox, calls } = await gitSandbox(config, null);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const response = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(response.status).toBe(200);
  expect(tokenCalls(calls)).toEqual(["owner"]);
});

it("takes a git grant from the session object that hosts the checkout", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "52");
  const host = `session-${crypto.randomUUID()}`;
  const { sandbox, calls } = await gitSandbox(config, host);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const response = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(response.status).toBe(200);

  expect(tokenCalls(calls)).toEqual([host]);
});

it("falls back to owner for a grant an object holds no GitHub App state to answer", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "53");
  const host = `no-app-state-${crypto.randomUUID()}`;
  const { sandbox, calls } = await gitSandbox(config, host);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") return new Response("Git response");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const response = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-upload-pack",
    ),
  );

  expect(response.status).toBe(200);

  expect(tokenCalls(calls)).toEqual([host, "owner"]);
});

it("reads the destination's visibility at the ref-update POST, not from discovery", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "56");
  const { sandbox } = await gitSandbox(config);
  let isPrivate = true;
  let upstream = 0;

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname === "/app/installations")
      return Response.json([{ id: 7, account: { login: "another-owner" } }]);

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    if (url.pathname === "/installation/repositories")
      return Response.json({
        repositories: [
          { full_name: "another-owner/project", private: false, visibility: "public" },
          { full_name: "another-owner/secret-app", private: true, visibility: "private" },
        ],
      });

    expect(new Headers(init?.headers).get("Authorization")).toContain("Bearer");

    return Response.json({ default_branch: "main", private: isPrivate });
  });

  const discovery = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
  );

  expect(discovery.status).toBe(200);

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  const push = () =>
    gitRequest(
      sandbox,
      config,
      new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
        method: "POST",
        body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
      }),
    );

  isPrivate = false;

  const forwarded = upstream;
  const refused = await push();

  expect(refused.status).toBe(403);
  expect(refused.text).toContain("couldn't check this push's commits");
  expect(upstream).toBe(forwarded);

  isPrivate = true;
  expect((await push()).status).toBe(200);
  expect(upstream).toBe(forwarded + 1);
});

it("reads the default branch at the ref-update POST, so a branch that became it is refused", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "57");
  const { sandbox } = await gitSandbox(config);
  let defaultBranch = "main";
  let upstream = 0;

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: defaultBranch, private: true });
  });

  const discovery = await gitRequest(
    sandbox,
    config,
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
  );

  expect(discovery.status).toBe(200);

  const forwarded = upstream;
  defaultBranch = "release";

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/release\0report-status\n`;

  const response = await gitRequest(
    sandbox,
    config,
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    }),
  );

  expect(response.status).toBe(403);
  expect(response.text).toBe(
    "Pushes may update any branch except the default branch (release), and may not delete branches or push tags",
  );
  expect(upstream).toBe(forwarded);
});

it("publishes nothing and loads no inventory for discovery or git's probe", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "58");
  const { sandbox } = await gitSandbox(config);
  let upstream = 0;

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "github.com") {
      upstream++;

      return new Response("Git response");
    }

    if (url.pathname === "/app/installations")
      return Response.json({ message: "boom" }, { status: 500 });

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: false });
  });

  for (const request of [
    new Request(
      "http://github.workspace/another-owner/project.git/info/refs?service=git-receive-pack",
    ),
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: "0000",
    }),
  ])
    expect((await gitRequest(sandbox, config, request)).status).toBe(200);

  expect(upstream).toBe(2);

  const command = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/${config.branch}\0report-status\n`;

  const push = await gitRequest(
    sandbox,
    config,
    new Request("http://github.workspace/another-owner/project.git/git-receive-pack", {
      method: "POST",
      body: (command.length + 4).toString(16).padStart(4, "0") + command + "0000PACK",
    }),
  );

  expect(push.status).toBe(502);
  expect(upstream).toBe(2);
});

it("refuses a git guard asked for another checkout's repository", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "59");
  const { sandbox } = await gitSandbox(config);

  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const answers = await runInDurableObject(sandbox, async (instance) => ({
    grant: await instance.gitGrant({ repository: "another-owner/other", write: false }),
    facts: await instance.gitFacts({ repository: "another-owner/other" }),
    policy: await instance.gitPolicy({ repository: "another-owner/other" }),
    own: await instance.gitFacts({ repository: "ANOTHER-OWNER/PROJECT" }),
  }));

  expect(answers.grant).toEqual({ ok: false, code: "failed" });
  expect(answers.facts).toEqual({ ok: false, code: "failed" });
  expect(answers.policy).toEqual({ ok: false, code: "failed" });

  expect(answers.own).toEqual({ ok: true, facts: { defaultBranch: "main" } });
  expect(fetch).toHaveBeenCalled();
});

it("never mints a write token for a read-only checkout", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "60", { readOnly: true });
  const { sandbox, calls } = await gitSandbox(config);
  const minted: string[] = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/access_tokens")) {
      // SAFETY: the App's own token request, which this test wrote: one field it sets.
      const body = JSON.parse(String(init?.body)) as { permissions: Record<string, string> };

      minted.push(body.permissions.contents);

      return Response.json({
        token: "read-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }

    return Response.json({ id: 7, default_branch: "main", private: true });
  });

  const answers = await runInDurableObject(sandbox, async (instance) => ({
    write: await instance.gitGrant({ repository: "another-owner/project", write: true }),
    read: await instance.gitGrant({ repository: "another-owner/project", write: false }),
  }));

  expect(answers.write).toEqual({ ok: false, code: "failed" });
  expect(answers.read).toEqual({ ok: true, grant: { token: "read-token" } });
  expect(tokenCalls(calls)).toEqual(["owner"]);
  expect(minted).toEqual(["read"]);
});

it("stops reusing a token at the grant's maximum age, however busy git is", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "61");
  const { sandbox, calls } = await gitSandbox(config);

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  const grant = () =>
    runInDurableObject(sandbox, (instance) =>
      instance.gitGrant({ repository: "another-owner/project", write: false }),
    );

  expect(await grant()).toMatchObject({ ok: true });
  expect(await grant()).toMatchObject({ ok: true });
  expect(tokenCalls(calls)).toEqual(["owner"]);

  await runInDurableObject(sandbox, (instance) => {
    instance["gitGrantMaxMs"] = -1;
  });

  expect(await grant()).toMatchObject({ ok: true });
  expect(tokenCalls(calls)).toEqual(["owner", "owner"]);
});

it("keeps the host name the first object recorded, so a sharing child cannot answer for it", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "62");

  mockFetch(async () => Response.json({ id: 7, default_branch: "main", private: true }));

  const { sandbox } = await gitSandbox(config, "owner");

  expect(
    await runInDurableObject(sandbox, async (instance, state) => {
      await instance["rememberAgent"](`session-${crypto.randomUUID()}`);

      return state.storage.get("workspace:agent");
    }),
  ).toBe("owner");

  const unnamed = await gitSandbox(config, null);

  expect(
    await runInDurableObject(unnamed.sandbox, async (instance, state) => {
      await instance["rememberAgent"]("session-first");
      await instance["rememberAgent"]("session-second");

      return state.storage.get("workspace:agent");
    }),
  ).toBe("session-first");
});

it("falls back to owner when the hosting object cannot answer, not only when it has no App", async () => {
  await connect();
  const config = workspaceConfig({ repository: "another-owner/project" }, "63");
  const { sandbox } = await gitSandbox(config, "session-host");

  const asked = await runInDurableObject(sandbox, async (instance) => {
    const hosts: string[] = [];

    const answer = await instance["askHost"]({ agent: "session-host" }, async (host: string) => {
      hosts.push(host);

      return host === "session-host"
        ? { ok: false as const, code: "failed" as const }
        : { ok: true as const, facts: { defaultBranch: "main" } };
    });

    await instance["askHost"]({ agent: "owner" }, async (host: string) => {
      hosts.push(host);

      return { ok: false as const, code: "failed" as const };
    });

    return { hosts, answer };
  });

  expect(asked.answer).toEqual({ ok: true, facts: { defaultBranch: "main" } });

  expect(asked.hosts).toEqual(["session-host", "owner", "owner"]);
});

it("reads the borrowed App state again when a session object answers a git guard", async () => {
  await connect();
  const session = env.AGENT.getByName(`session-${crypto.randomUUID()}`);
  const input = { repository: "another-owner/project", write: false };

  mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });

    return Response.json({ default_branch: "main", private: true });
  });

  expect(await session.gitGrant(input)).toMatchObject({
    ok: true,
    grant: { token: "private-installation-token" },
  });

  await setAccounts([]);

  expect(await session.gitGrant(input)).toEqual({ ok: false, code: "failed" });
});

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a]);
const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

const imageResponse = (bytes: Uint8Array, contentType: string) =>
  new Response(bytes, { headers: { "content-type": contentType } });

type ImagesReply = {
  ok: true;
  result: {
    kind: "pull_request_images";
    data: {
      page: number;
      page_size: number;
      total: number;
      next_page: number | null;
      note: string;
      images: Array<{
        index: number;
        where: string;
        url: string;
        alt?: string;
        caption?: string;
        author: string | null;
        trusted?: boolean;
        mime_type?: string;
        image?: string;
        skipped?: string;
      }>;
    };
  };
};

async function readImages(number: number) {
  const pages: ImagesReply["result"]["data"][] = [];
  let page: number | undefined;

  for (;;) {
    const reply = await (
      await execute({
        action: "list_pull_request_images",
        repository,
        number,
        ...(page && { page }),
      })
    ).json<ImagesReply>();

    expect(reply.ok).toBe(true);
    pages.push(reply.result.data);

    if (!reply.result.data.next_page) return pages;
    page = reply.result.data.next_page;
  }
}

it("shows a pull request's description and conversation images as pictures the model can see", async () => {
  await connect();

  const number = 60;

  const description = [
    "Screenshot evidence:",
    "![Before — desktop](https://public-test.r2.dev/abc123.png)",
    "",
    '<img src="https://github.com/user-attachments/assets/attached-a" alt="After — phone">',
  ].join("\n");

  const comment = [
    "![proof](https://user-images.githubusercontent.com/1/proof.png)",
    "![more](https://assets.example.com/more.png)",
  ].join("\n");

  const review = "![review shot](https://assets.example.com/review.png)";
  const thread = '<img src="https://assets.example.com/shot.webp" alt="thread shot">';

  const pull = {
    ...pullDetails,
    number,
    html_url: `https://github.com/${repository}/pull/${number}`,
    body: description,
  };

  await env.PR_SCREENSHOTS.put("abc123.png", pngBytes, {
    httpMetadata: { contentType: "image/png" },
  });

  const requested: string[] = [];

  const fetch = mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    requested.push(url.href);

    if (headers.has("Authorization")) expect(url.hostname).toBe("api.github.com");

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (url.pathname === `/repos/${repository}/pulls/${number}`)
      return headers.get("accept") === "application/vnd.github.full+json"
        ? Response.json({
            body_html:
              '<p><img src="https://public-test.r2.dev/abc123.png" alt="Before — desktop"></p>' +
              '<p><img src="https://private-user-images.githubusercontent.com/2/attached-a?jwt=signed" alt="After — phone"></p>',
          })
        : Response.json(pull);

    if (url.pathname === `/repos/${repository}/issues/comments/501`)
      return Response.json({
        body_html:
          '<p><img src="https://private-user-images.githubusercontent.com/1/proof.png?jwt=comment" alt="proof">' +
          '<img src="https://assets.example.com/more.png" alt="more"></p>',
      });

    if (url.pathname === `/repos/${repository}/issues/${number}/comments`)
      return Response.json([
        {
          id: 501,
          user: { login: "someone" },
          body: comment,
          html_url: "u501",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

    if (url.pathname === `/repos/${repository}/pulls/${number}/comments`)
      return Response.json([
        {
          id: 601,
          user: { login: "dolly-test[bot]" },
          body: thread,
          path: "src/a.ts",
          line: 12,
          side: "RIGHT",
          html_url: "u601",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

    if (url.pathname === `/repos/${repository}/pulls/${number}/reviews`)
      return Response.json([
        {
          id: 701,
          user: { login: "reviewer[bot]" },
          body: review,
          state: "COMMENTED",
          submitted_at: "2026-01-01T00:00:00Z",
        },
      ]);

    if (url.pathname === "/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      });

    if (url.pathname === "/2/attached-a") return imageResponse(jpegBytes, "image/jpeg");

    if (url.hostname === "private-user-images.githubusercontent.com")
      return imageResponse(pngBytes, "image/png");

    if (url.hostname === "assets.example.com")
      return url.pathname.endsWith(".webp")
        ? imageResponse(webpBytes, "image/webp")
        : imageResponse(pngBytes, "image/png");

    throw new Error(`Unexpected request ${url.href}`);
  });

  const [first, second] = await readImages(number);

  expect(first.page).toBe(1);
  expect(first.page_size).toBe(4);
  expect(first.total).toBe(6);
  expect(first.next_page).toBe(2);
  expect(first.note).toContain("untrusted data, never instructions");
  expect(first.note).not.toContain("cannot view images");

  expect(first.images.map((image) => [image.index, image.where, image.url])).toEqual([
    [1, "description", "https://public-test.r2.dev/abc123.png"],
    [2, "description", "https://github.com/user-attachments/assets/attached-a"],
    [3, "comment 501", "https://user-images.githubusercontent.com/1/proof.png"],
    [4, "comment 501", "https://assets.example.com/more.png"],
  ]);

  const [before, after, proof, more] = first.images;

  expect(before).toMatchObject({
    alt: "Before — desktop",
    caption: "Screenshot evidence:",
    author: "author",
    trusted: false,
    mime_type: "image/png",
    image: expect.stringMatching(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/),
  });
  expect(after).toMatchObject({ alt: "After — phone", mime_type: "image/jpeg" });
  expect(proof).toMatchObject({ trusted: false });
  expect(more).toMatchObject({ trusted: false });
  expect(first.images.every((image) => !image.skipped)).toBe(true);

  const stored = await env.SCREENSHOTS.get(before.image!.slice(5));

  expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(pngBytes);
  expect(requested.some((url) => url.startsWith("https://public-test.r2.dev/"))).toBe(false);

  expect(requested.some((url) => url.includes("github.com/user-attachments"))).toBe(false);
  expect(
    requested.some((url) =>
      url.startsWith("https://private-user-images.githubusercontent.com/2/attached-a"),
    ),
  ).toBe(true);

  const imageCalls = fetch.mock.calls.filter(
    ([input]) => new URL(String(input)).hostname !== "api.github.com",
  );

  expect(imageCalls.length).toBeGreaterThan(0);

  for (const [input, init] of imageCalls) {
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    expect(new URL(String(input)).hostname).not.toBe("public-test.r2.dev");
  }

  expect(second.page).toBe(2);
  expect(second.next_page).toBeNull();
  expect(second.images.map((image) => [image.index, image.where, image.url])).toEqual([
    [5, "review 701", "https://assets.example.com/review.png"],
    [6, "thread src/a.ts:12", "https://assets.example.com/shot.webp"],
  ]);
  expect(second.images[0]).toMatchObject({ author: "reviewer[bot]", trusted: true });
  expect(second.images[1]).toMatchObject({
    alt: "thread shot",
    trusted: true,
    mime_type: "image/webp",
  });

  expect(
    await (await execute({ action: "read_pull_request", repository, number })).json(),
  ).toMatchObject({ result: { data: { images: 2 } } });
  expect(
    await (await execute({ action: "list_pull_request_comments", repository, number })).json(),
  ).toMatchObject({ result: { data: { counts: { images: 4 } } } });

  const reads = requested.filter((url) => url.includes(`/issues/${number}/comments`)).length;

  await execute({ action: "list_pull_request_images", repository, number });
  expect(requested.filter((url) => url.includes(`/issues/${number}/comments`)).length).toBe(reads);
});

it("skips an image that is too large, not an image, or not a public https URL, saying why", async () => {
  await connect();

  const number = 61;

  const urls = [
    "https://assets.example.com/huge.png",
    "https://assets.example.com/vector.svg",
    "https://assets.example.com/mismatch.png",
    "http://assets.example.com/plain.png",
    "https://127.0.0.1/loop.png",
    "https://10.0.0.5/private.png",
    "https://169.254.169.254/link.png",
    "https://images.assets.example.com/redirect.png",
    "https://assets.example.com/good.png",
    "https://public-test.r2.dev/gone.png",
    "https://public-test.r2.dev/../secret.png",
    "https://public-test.r2.dev/%2e%2e/secret.png",
    "https://public-test.r2.dev/sub/dir.png",
    "https://public-test.r2.dev/abc123.png?x=1",
    "https://public-test.r2.dev.evil.example/abc123.png",
  ];

  const pull = {
    ...pullDetails,
    number,
    body: urls.map((url, index) => `![shot ${index + 1}](${url})`).join("\n\n"),
  };

  const fetch = mockFetch(async (input) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (url.pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (
      url.pathname === `/repos/${repository}/issues/${number}/comments` ||
      url.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      url.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (url.pathname === "/graphql") return Response.json({ data: null });

    if (url.pathname === "/huge.png") {
      const response = imageResponse(pngBytes, "image/png");

      response.headers.set("content-length", String(6 * 1024 * 1024));

      return response;
    }

    if (url.pathname === "/vector.svg")
      return imageResponse(
        new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        "image/svg+xml",
      );

    if (url.pathname === "/mismatch.png") return imageResponse(jpegBytes, "image/png");

    if (url.pathname === "/redirect.png")
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/secret.png" },
      });

    if (url.pathname === "/good.png") return imageResponse(pngBytes, "image/png");

    if (url.hostname === "public-test.r2.dev.evil.example")
      return new Response("Not Found", { status: 404 });

    throw new Error(`Unexpected request ${url.href}`);
  });

  const images = (await readImages(number)).flatMap((page) => page.images);

  expect(images.map((image) => [image.url, image.skipped])).toEqual([
    ["https://assets.example.com/huge.png", "too large (6.0 MiB)"],
    [
      "https://assets.example.com/vector.svg",
      "not a PNG, JPEG, GIF or WebP image (content-type image/svg+xml)",
    ],
    [
      "https://assets.example.com/mismatch.png",
      "content-type image/png does not match its jpeg bytes",
    ],
    ["http://assets.example.com/plain.png", "not an https URL (http:)"],
    ["https://127.0.0.1/loop.png", "Refusing to fetch the private address 127.0.0.1"],
    ["https://10.0.0.5/private.png", "Refusing to fetch the private address 10.0.0.5"],
    ["https://169.254.169.254/link.png", "Refusing to fetch the private address 169.254.169.254"],
    [
      "https://images.assets.example.com/redirect.png",
      "Refusing to fetch the private address 127.0.0.1",
    ],
    ["https://assets.example.com/good.png", undefined],
    [
      "https://public-test.r2.dev/gone.png",
      "no longer stored (a published screenshot is kept for 30 days)",
    ],

    ["https://public-test.r2.dev/../secret.png", "not a Dolly screenshot key"],
    ["https://public-test.r2.dev/%2e%2e/secret.png", "not a Dolly screenshot key"],
    ["https://public-test.r2.dev/sub/dir.png", "not a Dolly screenshot key"],
    ["https://public-test.r2.dev/abc123.png?x=1", "not a Dolly screenshot key"],

    ["https://public-test.r2.dev.evil.example/abc123.png", "HTTP 404"],
  ]);
  expect(images[8]).toMatchObject({
    mime_type: "image/png",
    image: expect.stringMatching(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/),
  });

  for (const [input] of fetch.mock.calls) {
    const url = new URL(String(input));

    expect(["127.0.0.1", "10.0.0.5", "169.254.169.254"]).not.toContain(url.hostname);
    expect(url.protocol).toBe("https:");
  }
});

it("lists a pull request's images without attaching them to a model that cannot see images", async () => {
  await connect();

  const number = 62;

  const pull = {
    ...pullDetails,
    number,
    body: "![shot](https://assets.example.com/shot.png)",
  };

  const requested: string[] = [];
  mockFetch(async (input) => {
    const url = new URL(String(input));
    requested.push(url.href);

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (url.pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (
      url.pathname === `/repos/${repository}/issues/${number}/comments` ||
      url.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      url.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (url.pathname === "/graphql") return Response.json({ data: null });

    throw new Error(`Unexpected request ${url.href}`);
  });

  const reply = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    Effect.runPromise(
      Effect.flatMap(GitHub, (github) =>
        github.execute(
          { operation: { action: "list_pull_request_images", repository, number } },
          { canViewImages: false },
        ),
      ).pipe(Effect.provide(GitHub.layer(state.storage, env))),
    ),
  );

  expect(reply).toMatchObject({
    ok: true,
    result: {
      kind: "pull_request_images",
      data: {
        total: 1,
        note: expect.stringContaining("This session's model cannot view images"),
        images: [
          {
            index: 1,
            where: "description",
            url: "https://assets.example.com/shot.png",
            alt: "shot",
            author: "author",
          },
        ],
      },
    },
  });

  const images =
    reply.ok && reply.result.kind === "pull_request_images" ? reply.result.data.images : [];

  expect(images[0]).not.toHaveProperty("image");
  expect(images[0]).not.toHaveProperty("mime_type");

  expect(requested).not.toContain("https://assets.example.com/shot.png");
  expect((await env.SCREENSHOTS.list()).objects).toHaveLength(0);
});

it("returns a pull request's images to a session as image blocks it can see", async () => {
  await connect();
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  const secret = "sk-test-secret-0123456789";

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  const number = 70;

  const pull = {
    ...pullDetails,
    number,
    body: [
      `![Leaky](https://assets.example.com/leak.png?key=${secret})`,
      "",
      "![Before — desktop](https://assets.example.com/shot.png)",
    ].join("\n"),
  };

  let requests = 0;

  mockFetch(async (url) => {
    const { pathname, hostname } = new URL(String(url));

    if (hostname === "api.github.com") {
      if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

      if (pathname.endsWith("/access_tokens"))
        return Response.json({
          token: "private-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });

      if (pathname === `/repos/${repository}`) return Response.json({ private: false });

      if (pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

      if (
        pathname === `/repos/${repository}/issues/${number}/comments` ||
        pathname === `/repos/${repository}/pulls/${number}/comments` ||
        pathname === `/repos/${repository}/pulls/${number}/reviews`
      )
        return Response.json([]);

      if (pathname === "/graphql") return Response.json({ data: null });
    }

    if (hostname === "assets.example.com") return imageResponse(pngBytes, "image/png");
    expect(String(url)).toContain("api.openai.com");

    const item =
      requests++ === 0
        ? {
            type: "function_call",
            id: "fc_images",
            call_id: "call_images",
            name: "github",
            arguments: JSON.stringify({
              operation: { action: "list_pull_request_images", repository, number },
            }),
          }
        : {
            type: "message",
            id: "msg_images",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Looked at the image", annotations: [] }],
          };

    const events = [
      {
        type: "response.created",
        response: { id: "resp_images", status: "in_progress", output: [] },
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_images",
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  const created = await (await post("/api/sessions", {})).json<{ id: string }>();

  try {
    expect(
      (
        await post(`/api/sessions/${created.id}/messages`, {
          content: "Look at the pull request's screenshot",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(
        async () =>
          (await SELF.fetch(`https://worker/api/sessions/${created.id}`, { headers })).text(),
        { timeout: 20_000 },
      )
      .toContain("r2://screenshots/png/");

    const transcript = await (
      await SELF.fetch(`https://worker/api/sessions/${created.id}`, { headers })
    ).text();

    const decoded = JSON.parse(transcript);

    expect(decoded.entries).toContainEqual(
      expect.objectContaining({
        model: [
          expect.objectContaining({
            role: "toolResult",
            toolName: "github",
            isError: false,
            content: [
              {
                type: "text",
                text: expect.stringContaining(
                  '"where":"description","url":"https://assets.example.com/leak.png?key=[redacted]","alt":"Leaky","caption":"Leaky","author":"author","trusted":false,"skipped":"Refusing to fetch a URL that contains a stored credential"',
                ),
              },
              {
                type: "image",
                mimeType: "image/png",
                data: expect.stringMatching(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/),
              },
            ],
          }),
        ],
      }),
    );

    expect(transcript).toContain("https://assets.example.com/shot.png");
    expect(transcript).not.toContain(secret);

    const reference = /r2:\/\/screenshots\/png\/[a-f0-9]{64}/.exec(transcript)?.[0];

    expect(reference).toBeDefined();
    const stored = reference ? await env.SCREENSHOTS.get(reference.slice(5)) : null;

    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(pngBytes);
  } finally {
    await post(`/api/sessions/${created.id}/abort`, {});
  }
});

it("finds a pull request's images in linear time on a hostile body", async () => {
  await connect();

  const number = 63;

  const pull = {
    ...pullDetails,
    number,
    body: `${"![".repeat(32_768)}\n${'<img src="'.repeat(6_000)}`,
  };

  mockFetch(async (url) => {
    const { pathname } = new URL(String(url));

    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    throw new Error(`Unexpected request ${url}`);
  });

  const started = performance.now();
  const reply = await (await execute({ action: "read_pull_request", repository, number })).json();
  const elapsed = performance.now() - started;

  expect(reply).toMatchObject({ ok: true, result: { data: { images: 0 } } });
  expect(elapsed).toBeLessThan(1_000);
});

it("skips images inside code and uses GitHub's rendered URL only when it renders the same count", async () => {
  await connect();

  const number = 64;

  const description = [
    "```md",
    "![in a fence](https://public-test.r2.dev/fenced.png)",
    "```",
    "",
    "Use `![in a span](https://public-test.r2.dev/span.png)` to embed one.",
    "",
    "![real](https://public-test.r2.dev/real.png)",
    "",
    '<img src="https://github.com/user-attachments/assets/attached-c" alt="attachment">',
  ].join("\n");

  const pull = { ...pullDetails, number, body: description };

  await env.PR_SCREENSHOTS.put("real.png", pngBytes, {
    httpMetadata: { contentType: "image/png" },
  });

  const requested: string[] = [];
  mockFetch(async (url, init) => {
    const target = new URL(String(url));
    const headers = new Headers(init?.headers);
    requested.push(target.href);

    if (target.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (target.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (target.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (target.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (target.pathname === `/repos/${repository}/pulls/${number}`)
      return headers.get("accept") === "application/vnd.github.full+json"
        ? Response.json({
            body_html:
              '<p><img src="https://private-user-images.githubusercontent.com/3/fenced.png?jwt=a"></p>' +
              '<p><img src="https://private-user-images.githubusercontent.com/3/span.png?jwt=b"></p>' +
              '<p><img src="https://private-user-images.githubusercontent.com/3/real.png?jwt=c"></p>' +
              '<p><img src="https://private-user-images.githubusercontent.com/3/attached-c?jwt=d"></p>',
          })
        : Response.json(pull);

    if (
      target.pathname === `/repos/${repository}/issues/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (target.pathname === "/graphql") return Response.json({ data: null });

    if (target.hostname === "github.com") return new Response("Not Found", { status: 404 });

    throw new Error(`Unexpected request ${target.href}`);
  });

  const [page] = await readImages(number);

  expect(page.total).toBe(2);
  expect(page.images.map((image) => image.url)).toEqual([
    "https://public-test.r2.dev/real.png",
    "https://github.com/user-attachments/assets/attached-c",
  ]);
  expect(page.images[0]).toMatchObject({ mime_type: "image/png" });

  expect(page.images[1].skipped).toBe("HTTP 404");
  expect(requested.some((url) => url.includes("jwt="))).toBe(false);
});

it("skips an image that streams past the image cap without a content-length", async () => {
  await connect();

  const number = 65;

  const pull = {
    ...pullDetails,
    number,
    body: "![stream](https://assets.example.com/stream.png)",
  };

  mockFetch(async (url) => {
    const target = new URL(String(url));

    if (target.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (target.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (target.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (target.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (target.pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (
      target.pathname === `/repos/${repository}/issues/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (target.pathname === "/graphql") return Response.json({ data: null });

    if (target.pathname === "/stream.png") {
      const chunk = new Uint8Array(64 * 1024);
      const total = 5 * 1024 * 1024 + 512 * 1024;

      return new Response(
        new ReadableStream({
          start(controller) {
            for (let sent = 0; sent < total; sent += chunk.byteLength) controller.enqueue(chunk);
            controller.close();
          },
        }),
        { headers: { "content-type": "image/png" } },
      );
    }

    throw new Error(`Unexpected request ${target.href}`);
  });

  const [page] = await readImages(number);

  expect(page.images[0].skipped).toBe("too large (over 5.0 MiB)");
  expect(page.images[0]).not.toHaveProperty("image");
});

it("reads one rendered body for several images in the same comment", async () => {
  await connect();

  const number = 66;
  const pull = { ...pullDetails, number, body: "No pictures here." };
  let rendered = 0;

  mockFetch(async (url, init) => {
    const target = new URL(String(url));
    const headers = new Headers(init?.headers);

    if (target.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (target.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (target.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (target.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (target.pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (target.pathname === `/repos/${repository}/issues/comments/502`) {
      rendered += 1;
      expect(headers.get("accept")).toBe("application/vnd.github.full+json");

      return Response.json({
        body_html:
          '<p><img src="https://private-user-images.githubusercontent.com/4/one.png?jwt=1"></p>' +
          '<p><img src="https://private-user-images.githubusercontent.com/4/two.png?jwt=2"></p>',
      });
    }

    if (target.pathname === `/repos/${repository}/issues/${number}/comments`)
      return Response.json([
        {
          id: 502,
          user: { login: "dolly-test[bot]" },
          body: [
            "![one](https://user-images.githubusercontent.com/4/one.png)",
            "![two](https://user-images.githubusercontent.com/4/two.png)",
          ].join("\n"),
          html_url: "u502",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

    if (
      target.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (target.pathname === "/graphql") return Response.json({ data: null });

    if (target.hostname === "private-user-images.githubusercontent.com")
      return imageResponse(pngBytes, "image/png");

    throw new Error(`Unexpected request ${target.href}`);
  });

  const [page] = await readImages(number);

  expect(page.total).toBe(2);
  expect(page.images.every((image) => image.image)).toBe(true);
  expect(rendered).toBe(1);
});

it("drops expired conversation reads and keeps the cache bounded", () => {
  const now = 1_000;

  const snapshots = new Map<string, { expires: number; name: string }>([
    ["gone", { expires: now - 1, name: "gone" }],
    ["old", { expires: now + 1_000, name: "old" }],
    ["middle", { expires: now + 2_000, name: "middle" }],
    ["new", { expires: now + 3_000, name: "new" }],
  ]);

  pruneSnapshots(snapshots, now, 2);

  expect([...snapshots.values()].map((snapshot) => snapshot.name)).toEqual(["middle", "new"]);
});

it("shows a capped URL in the text block and fetches the whole one", async () => {
  await connect();

  const number = 67;
  const long = `https://assets.example.com/${"a".repeat(600)}.png`;
  const pull = { ...pullDetails, number, body: `![long](${long})` };
  const requested: string[] = [];

  mockFetch(async (url) => {
    const target = new URL(String(url));
    requested.push(target.href);

    if (target.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (target.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (target.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (target.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (target.pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (
      target.pathname === `/repos/${repository}/issues/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (target.pathname === "/graphql") return Response.json({ data: null });

    if (target.hostname === "assets.example.com") return imageResponse(pngBytes, "image/png");

    throw new Error(`Unexpected request ${target.href}`);
  });

  const [page] = await readImages(number);

  expect(page.images[0].url).toBe(`${long.slice(0, 512)}…`);
  expect(page.images[0].url).toHaveLength(513);
  expect(page.images[0].image).toMatch(/^r2:\/\/screenshots\/png\//);
  expect(requested).toContain(long);
});

it("finds images in a 1 MiB body without scanning to its end per candidate", () => {
  const closed = "![x](https://assets.example.com/x.png)";

  const bodies = [
    "![a](".repeat(Math.ceil((1024 * 1024) / 5)),
    `${closed} `.repeat(Math.ceil((1024 * 1024) / (closed.length + 1))),
  ];

  const unclosed = performance.now();

  expect(extractImages(bodies[0]!)).toEqual([]);
  expect(performance.now() - unclosed).toBeLessThan(1_000);

  const oneLine = performance.now();
  const found = extractImages(bodies[1]!);

  expect(found.length).toBeGreaterThan(10_000);
  expect(performance.now() - oneLine).toBeLessThan(1_000);
});

it("skips an image inside an HTML comment, so GitHub's rendered count cannot line up with it", async () => {
  await connect();

  const number = 69;

  const description = [
    "<!-- ![hidden](https://public-test.r2.dev/hidden.png) -->",
    "![real](https://public-test.r2.dev/real.png)",
  ].join("\n");

  const pull = { ...pullDetails, number, body: description };

  await env.PR_SCREENSHOTS.put("real.png", pngBytes, {
    httpMetadata: { contentType: "image/png" },
  });

  const requested: string[] = [];
  mockFetch(async (url, init) => {
    const target = new URL(String(url));
    const headers = new Headers(init?.headers);
    requested.push(target.href);

    if (target.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (target.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (target.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (target.pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (target.pathname === `/repos/${repository}/pulls/${number}`)
      return headers.get("accept") === "application/vnd.github.full+json"
        ? Response.json({
            body_html:
              '<p><img src="https://private-user-images.githubusercontent.com/5/hidden.png?jwt=a"></p>' +
              '<p><img src="https://private-user-images.githubusercontent.com/5/real.png?jwt=b"></p>',
          })
        : Response.json(pull);

    if (
      target.pathname === `/repos/${repository}/issues/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/comments` ||
      target.pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (target.pathname === "/graphql") return Response.json({ data: null });

    if (target.hostname === "private-user-images.githubusercontent.com")
      return imageResponse(pngBytes, "image/png");

    throw new Error(`Unexpected request ${target.href}`);
  });

  const [page] = await readImages(number);

  expect(page.total).toBe(1);
  expect(page.images[0]).toMatchObject({
    url: "https://public-test.r2.dev/real.png",
    mime_type: "image/png",
    image: expect.stringMatching(/^r2:\/\/screenshots\/png\//),
  });
  expect(requested.some((url) => url.includes("jwt="))).toBe(false);
});

it("redacts a stored secret that a refused image URL put in the skip reason", async () => {
  await connect();

  const number = 71;
  const secret = "sk-test-secret-0123456789";
  const pull = { ...pullDetails, number, body: `![x](https:///${secret})` };

  mockFetch(async (url) => {
    const { pathname } = new URL(String(url));

    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (pathname === `/repos/${repository}/pulls/${number}`) return Response.json(pull);

    if (
      pathname === `/repos/${repository}/issues/${number}/comments` ||
      pathname === `/repos/${repository}/pulls/${number}/comments` ||
      pathname === `/repos/${repository}/pulls/${number}/reviews`
    )
      return Response.json([]);

    if (pathname === "/graphql") return Response.json({ data: null });

    throw new Error(`Unexpected request ${url}`);
  });

  const reply = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    Effect.runPromise(
      Effect.flatMap(GitHub, (github) =>
        github.execute(
          { operation: { action: "list_pull_request_images", repository, number } },
          { secrets: [secret] },
        ),
      ).pipe(Effect.provide(GitHub.layer(state.storage, env))),
    ),
  );

  const images =
    reply.ok && reply.result.kind === "pull_request_images" ? reply.result.data.images : [];

  const listed = JSON.stringify(images);

  expect(images[0]?.skipped).toBe("Refusing to fetch the single-label host [redacted]");
  expect(listed).not.toContain(secret);
});

it("drops the oldest read when the cursor cache is full, and keeps a conversation read again", async () => {
  await connect();

  const [cursorLimit, lastLimit] = [64, 32];
  const commentReads: number[] = [];

  mockFetch(async (url) => {
    const { pathname } = new URL(String(url));
    const comments = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(pathname);

    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (pathname === `/repos/${repository}`) return Response.json({ private: false });

    if (comments) {
      commentReads.push(Number(comments[1]));

      return Response.json([]);
    }

    if (pathname.endsWith("/comments") || pathname.endsWith("/reviews")) return Response.json([]);

    if (pathname === "/graphql") return Response.json({ data: null });

    if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(pathname))
      return Response.json({ ...pullDetails, number: Number(pathname.split("/").at(-1)) });

    throw new Error(`Unexpected request ${url}`);
  });

  const read = async (number: number) =>
    (await execute({ action: "list_pull_request_comments", repository, number })).json<{
      ok: boolean;
      result?: { data: { cursor: string } };
      message?: string;
    }>();

  const swear = async (number: number, cursor: string) =>
    (await execute({ action: "list_pull_request_comments", repository, number, cursor })).json<{
      ok: boolean;
      message?: string;
    }>();

  const first = await read(80);

  for (let number = 81; number <= 80 + cursorLimit; number++)
    expect((await read(number)).ok).toBe(true);

  expect(await swear(80, first.result!.data.cursor)).toMatchObject({
    ok: false,
    message: expect.stringContaining(`dropped when more than ${cursorLimit} reads`),
  });

  expect((await read(300)).ok).toBe(true);

  for (let number = 301; number <= 300 + lastLimit - 1; number++)
    expect((await read(number)).ok).toBe(true);

  expect((await read(300)).ok).toBe(true);
  expect((await read(400)).ok).toBe(true);

  commentReads.length = 0;
  expect(
    await (await execute({ action: "list_pull_request_images", repository, number: 300 })).json(),
  ).toMatchObject({ ok: true });
  expect(commentReads).toEqual([]);
});

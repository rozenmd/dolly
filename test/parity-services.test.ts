import { createPrivateKey } from "node:crypto";
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { branchFor } from "../src/workspace";
import { AUTOMATIC_REVIEW_MARKER } from "../src/github-review";
import {
  connectApp,
  forEachHome,
  type Home,
  type Observation,
  ownerStub,
  scripted,
  whoIs,
} from "./parity";

const repository = "example/project";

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

const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exported)))}\n-----END PRIVATE KEY-----`;
const pem = createPrivateKey(pkcs8).export({ type: "pkcs1", format: "pem" }).toString();

const app = {
  id: 42,
  slug: "dolly-parity",
  pem,
  webhook_secret: "parity-webhook-secret-at-least-32-characters",
  owner: { login: "example" },
};

const installation = "installation-token";

let openedPull: { number: number; branch: string } | undefined;

const PullOpenBody = Schema.fromJsonString(Schema.Struct({ head: Schema.String }));

function pullHead(init: RequestInit | undefined): string {
  return Option.getOrUndefined(Schema.decodeUnknownOption(PullOpenBody)(init?.body))?.head ?? "";
}

async function github(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const path = url.pathname;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

  if (path === "/app/installations" || path === "/app/installations/7")
    return Response.json([{ id: 7, account: { login: "example" } }]);

  if (path === "/app/installations/7/access_tokens")
    return Response.json({
      token: installation,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

  if (path === `/repos/${repository}/installation`) return Response.json({ id: 7 });

  if (path === "/installation/repositories")
    return Response.json({
      repositories: [{ full_name: repository, default_branch: "main", private: false }],
    });

  if (path === `/repos/${repository}`)
    return Response.json({ default_branch: "main", private: false });

  if (path === `/repos/${repository}/contents/README.md`)
    return Response.json({
      type: "file",
      path: "README.md",
      sha: "a".repeat(40),
      encoding: "base64",
      content: btoa("# Public README\n"),
      size: 16,
    });

  if (method === "POST" && path === `/repos/${repository}/pulls`) {

    openedPull = { number: 8, branch: pullHead(init) };

    return Response.json({
      number: 8,
      node_id: "PR_node_8",
      html_url: `https://github.com/${repository}/pull/8`,
    });
  }

  if (method === "POST" && path === "/graphql") {
    const text = String(init?.body ?? "");

    if (!text.includes("statusCheckRollup"))
      throw new Error("the fake GraphQL API only answers the pull request summary query");

    const head = "a".repeat(40);

    return Response.json({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            title: "A parity pull request",
            additions: 3,
            deletions: 1,
            changedFiles: 2,
            headRefOid: head,
            mergeable: "MERGEABLE",
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
                        statusContextCountsByState: [],
                      },
                    },
                  },
                },
              ],
            },
            reviews: {
              nodes: [
                {
                  author: { login: `${app.slug}[bot]`, __typename: "Bot" },
                  body: AUTOMATIC_REVIEW_MARKER,
                  commit: { oid: head },
                },
              ],
            },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      },
    });
  }

  if (method === "GET" && path === `/repos/${repository}/pulls/8` && openedPull !== undefined)
    return Response.json({
      state: "open",
      head: { sha: "a".repeat(40), ref: openedPull.branch, repo: { full_name: repository } },
      user: { login: `${app.slug}[bot]` },
    });

  throw new Error(`the fake GitHub API does not answer ${method} ${path}`);
}

const RpcRequest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    method: Schema.String,
    params: Schema.optional(
      Schema.Struct({
        name: Schema.optional(Schema.String),
        arguments: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);

async function mcp(_input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(_input, init);
  const message = Schema.decodeUnknownSync(RpcRequest)(await request.text());

  if (message.id === undefined) return new Response(null, { status: 202 });

  const respond = (result: Schema.Json) =>
    new Response(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      { headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "parity-session" } },
    );

  if (message.method === "initialize")
    return respond({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "parity", version: "1" },
    });

  if (message.method === "tools/list")
    return respond({
      tools: [
        {
          name: "create_issue",
          description: "Create an issue",
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        },
      ],
    });

  if (message.method === "tools/call")
    return respond({
      content: [
        {
          type: "text",
          text: `Created ${JSON.stringify(message.params?.arguments)} via ${message.params?.name}`,
        },
      ],
    });

  return Response.json({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "nope" },
  });
}

function script(
  model: ReturnType<typeof scripted>,
  githubApp: boolean,
  mcpServer: boolean,
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (new URL(url).hostname === "api.openai.com") return model(input, init);

    if (githubApp && new URL(url).hostname === "api.github.com") return github(input, init);

    if (mcpServer && url.startsWith("https://mcp.parity.example/")) return mcp(input, init);

    return new Response(`the parity scenario does not fake ${url}`, { status: 500 });
  };
}

forEachHome(
  "the github tool reads a public file anonymously",
  async (home) => {
    home.script(
      script(
        scripted([
          {
            call: {
              name: "github",
              arguments: () => ({
                operation: { action: "read_file", repository, path: "README.md", ref: "main" },
              }),
            },
          },
          { say: "Read it" },
        ]),
        true,
        false,
      ),
    );

    await home.start("Read the public README", { answer: "Read it" });

    return { results: await home.toolResults() };
  },
  {
                                                                                              
    baseline: (observation) =>
      expect(observation.results).toEqual([
        {
          tool: "github",
          isError: false,
          text: expect.stringContaining("# Public README"),
        },
      ]),
  },
);

forEachHome(
  "the github tool lists the App's repositories",
  async (home) => {
    await connectApp(app);

    home.script(
      script(
        scripted([
          {
            call: { name: "github", arguments: () => ({ operation: { action: "repositories" } }) },
          },
          { say: "Listed" },
        ]),
        true,
        false,
      ),
    );

    await home.start("List the repositories", { answer: "Listed" });

    return { results: await home.toolResults() };
  },
  {

    baseline: (observation) =>
      expect(observation.results).toEqual([
        {
          tool: "github",
          isError: false,
          text: '{"ok":true,"result":{"kind":"repositories","repositories":["example/project"]}}',
        },
      ]),
  },
);

forEachHome(
  "the github tool lists the App's repositories from a web-started session too",
  async (home) => {
    await connectApp(app);

    home.script(
      script(
        scripted([
          {
            call: { name: "github", arguments: () => ({ operation: { action: "repositories" } }) },
          },
          { say: "Listed" },
        ]),
        true,
        false,
      ),
    );

    await home.startWeb("List the repositories", { answer: "Listed" });

    return { results: await home.toolResults() };
  },
  {

    baseline: (observation) =>
      expect(observation.results).toEqual([
        {
          tool: "github",
          isError: false,
          text: '{"ok":true,"result":{"kind":"repositories","repositories":["example/project"]}}',
        },
      ]),
  },
);

forEachHome(
  "open_pull_request records the session as the pull request's owner",
  async (home) => {
    await connectApp(app);

    home.script(
      script(
        scripted([
          {
            call: {
              name: "github",
              arguments: () => ({
                operation: {
                  action: "open_pull_request",
                  repository,
                  title: "A parity pull request",
                  body: "Opened by a parity scenario.",
                  base: "main",

                  branch: branchFor(home.publicId),
                },
              }),
            },
          },
          { say: "Opened" },
        ]),
        true,
        false,
      ),
    );

    await home.start("Open a pull request", { answer: "Opened" });

    if (home.home === "session-object")
      await expect
        .poll(async () => (await home.ownerView()).facts?.pullRequest ?? null, { timeout: 30_000 })
        .not.toBeNull();

    const listed = await home.route("GET", "/api/sessions");

    expect(listed.status).toBe(200);

    await expect
      .poll(
        () => runInDurableObject(ownerStub(), (agent) => agent["pullSummaryRefresh"] === undefined),
        { timeout: 30_000, interval: 100 },
      )
      .toBe(true);

    await home.stub.cancelCiWait(home.publicId);

    const row = await home.row((settled) => settled.attention?.reason === "pr_ready");

    const view = await home.ownerView();

    const observation = {
      results: await home.toolResults(),
                                                                                              
      owners: Object.fromEntries(
        Object.entries(view.pullOwners).map(([key, value]) => [key, whoIs(home, value)]),
      ),

      draftWatch: view.draftWatch,

      pulled:
        row.pullRequest === undefined
          ? null
          : {
              repository: row.pullRequest.repository,
              number: row.pullRequest.number,
              state: row.pullRequest.state ?? null,
              title: row.pullRequest.title ?? null,
            },
      attention: row.attention?.reason ?? null,
    };

    await home.clearPullRequestWork();

    return observation;
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "github",
          isError: false,
          text: expect.stringContaining('"kind":"pull_request","number":8'),
        },
      ]);
      expect(observation.owners).toEqual({ "pr-owner:example/project#8": "the session" });
      expect(observation.draftWatch).toBe(true);
      expect(observation.pulled).toEqual({
        repository,
        number: 8,
        state: "open",
        title: "A parity pull request",
      });
      expect(observation.attention).toBe("pr_ready");
    },
  },
);

const PARITY_MCP_SERVER = {
  name: "parity",
  url: "https://mcp.parity.example/mcp",
  headers: { Authorization: "Bearer parity-token" },
};

async function mcpParity(home: Home, start: () => Promise<void>): Promise<Observation> {

  const added = await home.route("POST", "/api/connections/mcp", PARITY_MCP_SERVER);

  if (added.status !== 200)
    throw new Error(`could not connect the fake MCP server: ${added.status}`);

  home.script(
    script(
      scripted([
        {
          call: {
            name: "mcp",
            arguments: () => ({
              code: 'const found = search("create issue"); return found.items.map((item) => item.signature)',
            }),
          },
        },
        {
          call: {
            name: "mcp",
            arguments: () => ({
              code: 'return await tools.parity.create_issue({ title: "Parity issue" })',
            }),
          },
        },
        { say: "Used it" },
      ]),
      false,
      true,
    ),
  );

  await start();

  const results = await home.toolResults();

  return {

    mcpOffered: !results.some((result) => result.text.includes("Tool mcp is not available")),
    results,
  };
}

function expectMcpParity(observation: Observation) {
  expect(observation.mcpOffered).toBe(true);
  expect(observation.results).toEqual([
    {
      tool: "mcp",
      isError: false,
      text: expect.stringContaining("tools.parity.create_issue"),
    },
    { tool: "mcp", isError: false, text: 'Created {"title":"Parity issue"} via create_issue' },
  ]);
}

forEachHome(
  "the mcp tool lists and calls a server connected in owner",
  (home) => mcpParity(home, () => home.start("Use the MCP server", { answer: "Used it" })),
  { baseline: expectMcpParity },
);

forEachHome(
  "the mcp tool lists and calls a server connected in owner from a web-started session too",
  (home) =>
    mcpParity(home, async () => {
      await home.startWeb("Use the MCP server", { answer: "Used it" });
    }),
  {

    baseline: expectMcpParity,
  },
);

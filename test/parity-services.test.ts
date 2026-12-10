import { createPrivateKey } from "node:crypto";
import { expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { connectApp, forEachHome, scripted, whoIs } from "./parity";

/**
 * Parity for the services a session calls that live outside its own object: the GitHub App and its
 * pull requests, and the MCP servers the owner connected in Settings > Connections.
 *
 * Both are configured and owned by `owner`: the App configuration, its installation tokens, its
 * account allowlist, the pull request each session opened (`pr-owner:*`) and the MCP servers are
 * all `owner`'s storage. A session object keeps its own storage, so the question these scenarios
 * answer is whether the work still reaches `owner` — and where it lands instead.
 *
 * Only outbound HTTP is faked: the request shapes and the fakes follow test/github.test.ts and
 * test/mcp.test.ts.
 */

const repository = "example/project";

/** The RSA key App JWTs are signed with: the fake never verifies it, but signing needs a real one. */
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

/** The App `owner` stores, as a completed GitHub App setup leaves it. */
const app = {
  id: 42,
  slug: "dolly-parity",
  pem,
  webhook_secret: "parity-webhook-secret-at-least-32-characters",
  owner: { login: "example" },
};

/** The installation token every GitHub API call in these scenarios carries. */
const installation = "installation-token";

/** The fake GitHub API: one installation on the repository, and a file and pull requests. */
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

  if (method === "POST" && path === `/repos/${repository}/pulls`)
    return Response.json({
      number: 8,
      node_id: "PR_node_8",
      html_url: `https://github.com/${repository}/pull/8`,
    });

  throw new Error(`the fake GitHub API does not answer ${method} ${path}`);
}

/** One JSON-RPC request an MCP endpoint answers. */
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

/** An MCP endpoint answering initialize, tools/list and tools/call, as many servers send them. */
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

/** Route outbound fetches: the fake provider to `model`, everything else to the given handlers. */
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
    // No gap: an anonymous public read needs no App, so it already works in a session object.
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
    // No gap: a session object borrows the App state from `owner` (github-borrowed.ts), so an
    // App-authenticated read answers the same list there.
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
                  branch: "parity-branch",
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

    const view = await home.ownerView();

    const observation = {
      results: await home.toolResults(),
      // The record names a session by an id that is per-home: compare which session it names.
      owners: Object.fromEntries(
        Object.entries(view.pullOwners).map(([key, value]) => [key, whoIs(home, value)]),
      ),
      // What `owner` was told about the pull request: the session-created record the next sweep
      // walks, and the sweep's deadline. Both are `owner`'s, so a session object that writes them
      // in its own storage leaves `owner` with neither.
      createdPr: view.createdPr,
      draftWatch: view.draftWatch,
      // Where the record actually landed: the keys the object hosting the session holds. `owner`
      // holds them when the session lives there; a session object holds them in its own storage
      // instead, which is why `owner`'s view above is empty. Named per-home, so only where they land
      // is compared.
      own: (await home.keys())
        .filter(
          (key) =>
            key.startsWith("pr-owner:") ||
            key.startsWith("session-created-pr:") ||
            key === "draft-watch:next",
        )
        .map((key) => (key.startsWith("session-created-pr:") ? "session-created-pr:<self>" : key))
        .sort(),
    };

    // Read the ownership facts first, then leave nothing running: the sweep is `owner`'s work.
    await home.clearPullRequestWork();

    return observation;
  },
  {
    // The pull request itself is opened (307 lends the App state), but the record of who owns it is
    // still written where the session runs: `owner` holds no `pr-owner:` entry, no
    // `session-created-pr:` record and no draft sweep, so review findings have nowhere to be handed
    // back to.
    expectedGap: () => ({
      reason:
        "`githubForSession` records the pull request's owner in `this.ctx.storage` (`pr-owner:<repo>#<n>`, `session-created-pr:<id>` and `draft-watch:next`, agent.ts) — for a session object that is its own storage, so `owner` never learns which session opened the pull request and arms no sweep for it; the record has to be written in `owner`, as `childReport` already does, and name the session the way `owner` names it",
      expect: {
        results: [
          {
            tool: "github",
            isError: false,
            text: '{"ok":true,"result":{"kind":"pull_request","number":8,"url":"https://github.com/example/project/pull/8","draft":true}}',
          },
        ],
        owners: {},
        createdPr: false,
        draftWatch: false,
        // The records are real: they land in the session object's own storage, not in `owner`'s.
        own: ["pr-owner:example/project#8", "session-created-pr:<self>"],
      },
    }),
    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "github",
          isError: false,
          text: expect.stringContaining('"kind":"pull_request","number":8'),
        },
      ]);
      expect(observation.owners).toEqual({ "pr-owner:example/project#8": "the session" });
      expect(observation.createdPr).toBe(true);
      expect(observation.draftWatch).toBe(true);
      expect(observation.own).toEqual([
        "draft-watch:next",
        "pr-owner:example/project#8",
        "session-created-pr:<self>",
      ]);
    },
  },
);

forEachHome(
  "the mcp tool lists and calls a server connected in owner",
  async (home) => {
    // Add the server the way the owner does, through Settings > Connections, before the run: the
    // `mcp` tool is the only thing the session itself calls.
    const added = await home.route("POST", "/api/connections/mcp", {
      name: "parity",
      url: "https://mcp.parity.example/mcp",
      headers: { Authorization: "Bearer parity-token" },
    });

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

    await home.start("Use the MCP server", { answer: "Used it" });

    const results = await home.toolResults();

    return {
      // A tool the harness does not know cannot be called: it refuses with "Tool mcp is not
      // available" before any server is reached, which is what "not offered" looks like from inside
      // a run. `connections` is left out on purpose: it is a separate exclusion (`toolsHere`) that
      // also refuses a worker in `owner` on policy, so folding it in here would stop this gap from
      // closing when MCP alone returns.
      mcpOffered: !results.some((result) => result.text.includes("Tool mcp is not available")),
      results,
    };
  },
  {
    // A decided difference, not a gap that closes by moving code: #306 lent a session object the
    // owner's credentials, settings and log, but not the owner's MCP servers. A session object has
    // no servers of its own and none are lent, so its run is offered no `mcp` and a call that names
    // it is refused before it reaches a server. This records exactly that one tool, so a PR that
    // makes MCP usable from a session object closes it without touching anything else.
    expectedGap: () => ({
      reason:
        "`mcp` is not offered in a session object (#306 lends the owner's credentials, settings and log, not its servers: `mcp:servers` and `McpConnections(ctx.storage)` stay `owner`'s), so the run's toolset has no `mcp` and a call that names it is refused with `Tool mcp is not available`; `connections` has its own, owner-only exclusion and is not part of this comparison",
      expect: {
        mcpOffered: false,
        results: [
          {
            tool: "mcp",
            isError: true,
            text: "<harness>\n[error] Tool mcp is not available\n</harness>",
          },
          {
            tool: "mcp",
            isError: true,
            text: "<harness>\n[error] Tool mcp is not available\n</harness>",
          },
        ],
      },
    }),
    baseline: (observation) => {
      expect(observation.mcpOffered).toBe(true);
      expect(observation.results).toEqual([
        {
          tool: "mcp",
          isError: false,
          text: expect.stringContaining("tools.parity.create_issue"),
        },
        { tool: "mcp", isError: false, text: 'Created {"title":"Parity issue"} via create_issue' },
      ]);
    },
  },
);

import { createPrivateKey } from "node:crypto";
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { branchFor } from "../src/workspace";
import { AUTOMATIC_REVIEW_MARKER } from "../src/github-review";
import { connectApp, forEachHome, ownerStub, scripted, whoIs } from "./parity";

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

/** The pull request the fake has opened, so its read answers with the head it was asked for. */
let openedPull: { number: number; branch: string } | undefined;

/** An open call's body, of which the fake reads the head branch GitHub would open from. */
const PullOpenBody = Schema.fromJsonString(Schema.Struct({ head: Schema.String }));

/** The head branch an open call asked for, as GitHub's own request body names it. */
function pullHead(init: RequestInit | undefined): string {
  return Option.getOrUndefined(Schema.decodeUnknownOption(PullOpenBody)(init?.body))?.head ?? "";
}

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

  if (method === "POST" && path === `/repos/${repository}/pulls`) {
    // Remember the head the open call asked for: the read below has to answer with it, because a
    // claim is checked against the branch the open reported (#314, `pullOwned` in agent.ts).
    openedPull = { number: 8, branch: pullHead(init) };

    return Response.json({
      number: 8,
      node_id: "PR_node_8",
      html_url: `https://github.com/${repository}/pull/8`,
    });
  }

  // The cached read the sidebar keeps (`pullRequestSummary` in github.ts): the pull request's
  // state and title, and whether a fresh read finds it ready to merge. One query, answered only
  // for this scenario's pull request.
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

  // The read `owner` makes before it records a session object's claim (#314): the pull request has
  // to be open, in this repository, on the head branch the open call asked for, and opened by this
  // App's own bot. Anything else is refused rather than recorded.
  if (method === "GET" && path === `/repos/${repository}/pulls/8` && openedPull !== undefined)
    return Response.json({
      state: "open",
      head: { sha: "a".repeat(40), ref: openedPull.branch, repo: { full_name: repository } },
      user: { login: `${app.slug}[bot]` },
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

    // Started the way the composer starts one: no parent, no briefing, the owner's own first word.
    await home.startWeb("List the repositories", { answer: "Listed" });

    return { results: await home.toolResults() };
  },
  {
    // No gap: the App state and its tokens are `owner`'s whichever object the session runs in, so a
    // web-started session's read answers the same list a spawned worker's does.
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
                  // The branch the spawn handed the session: a session object's claim is checked
                  // against it (`pullOwned` in agent.ts), so a made-up name would be refused before
                  // GitHub was ever asked.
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

    // A session object's push has to carry the pull request before the list can refresh the cached
    // GitHub read for its row. In `owner` the row is built from the session's own storage.
    if (home.home === "session-object")
      await expect
        .poll(async () => (await home.ownerView()).facts?.pullRequest ?? null, { timeout: 30_000 })
        .not.toBeNull();

    // The list is what refreshes `pull-summary:` (`refreshPullsFrom` in agent.ts); the row route
    // then reads the cached state and readiness the list stored.
    const listed = await home.route("GET", "/api/sessions");

    expect(listed.status).toBe(200);

    await expect
      .poll(
        () => runInDurableObject(ownerStub(), (agent) => agent["pullSummaryRefresh"] === undefined),
        { timeout: 30_000, interval: 100 },
      )
      .toBe(true);

    // The opened pull request registers a CI wait on its checks, and a row whose status waits on
    // CI shows no `pr_ready` badge. End it: the fake's settle window is not what this scenario is
    // about, and the route rebuilds the status as the owner's move.
    await home.stub.cancelCiWait(home.publicId);

    // The sidebar row the web app shows for the session, once it names the pull request: the row is
    // what a person sees, and it is built from the session's transcript locally and from its pushed
    // facts when it lives elsewhere.
    const row = await home.row((settled) => settled.attention?.reason === "pr_ready");

    const view = await home.ownerView();

    const observation = {
      results: await home.toolResults(),
      // The record names a session by an id that is per-home: compare which session it names.
      owners: Object.fromEntries(
        Object.entries(view.pullOwners).map(([key, value]) => [key, whoIs(home, value)]),
      ),
      // Whether `owner` armed the draft sweep for it: the sweep is `owner`'s work whatever hosts the
      // session (#314 records the claim there and sets the deadline).
      draftWatch: view.draftWatch,
      // What the row says the session opened, with the cached GitHub read merged over it: the
      // state and title the list shows, and the ready badge owner alone can decide.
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

    // Read the ownership facts first, then leave nothing running: the sweep is `owner`'s work.
    await home.clearPullRequestWork();

    return observation;
  },
  {
    // No gap: since #314 a session object's pull request is recorded in `owner` (the claim is
    // checked against GitHub first: open, this repository, the branch the spawn handed it, opened by
    // this App's bot), so the ownership record, the sweep and the row agree in both homes.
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
      // Whether the run was offered the tool at all: a harness that does not know a tool refuses a
      // call to it with "Tool mcp is not available" before any server is reached. Both homes now
      // offer it, and the results below show the server answering through `owner`'s copy either
      // way (the session object borrows it; ownerMcp/readBorrowedMcp in mcp-borrowed.ts).
      // `connections` is left out on purpose: it is a separate exclusion (`toolsHere`) that also
      // refuses a worker in `owner` on policy, so folding it in here would stop this scenario from
      // comparing MCP alone.
      mcpOffered: !results.some((result) => result.text.includes("Tool mcp is not available")),
      results,
    };
  },
  {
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

forEachHome(
  "the mcp tool lists and calls a server connected in owner from a web-started session too",
  async (home) => {
    // The same server, added through the same Settings route: `owner` is where a connection is
    // written whichever home runs, and the `mcp` tool is the only thing the session itself calls.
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

    // Started the way the composer starts one: no parent, no briefing, the owner's own first word.
    // The object home creates it in an object of its own (`createWebSession`, through
    // `startSession`); the local home hosts it as main does.
    await home.startWeb("Use the MCP server", { answer: "Used it" });

    const results = await home.toolResults();

    return {
      // Whether the run was offered the tool at all: a harness that does not know it refuses a call
      // with "Tool mcp is not available" before any server is reached. A web-started session has no
      // parent to inherit from, so this also proves the borrow the scenario below makes from a
      // spawned worker's parent is not what makes MCP work — the session's own origin is.
      mcpOffered: !results.some((result) => result.text.includes("Tool mcp is not available")),
      results,
    };
  },
  {
    // No gap: a web-started session borrows `owner`'s servers through the same walk a spawned
    // worker's does (`ownerMcp` → `workerScope` → `hostedFrom`, mcp-borrowed.ts), and the walk ends
    // at the origin record `createWebSession` writes for it. Both homes must offer the tool and
    // answer the same catalogue and the same call result.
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

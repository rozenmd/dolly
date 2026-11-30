import { env, exports as entrypoints } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { WorkspaceOutbound } from "../src/git-transport";
import { workspaceConfig } from "../src/workspace";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Sends each request through the sandbox's real outbound capability and records what left. */
async function egress(urls: string[], networkHosts: string[] = [], init?: RequestInit) {
  const sent: { url: string; authorization: string | null; cookie: string | null }[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input instanceof Request ? input : new Request(String(input));
    sent.push({
      url: request.url,
      authorization: request.headers.get("Authorization"),
      cookie: request.headers.get("Cookie"),
    });

    return new Response("upstream");
  });

  const props = workspaceConfig({ repository: "octocat/project", networkHosts }, "outbound");

  const statuses = await runInDurableObject(
    env.SANDBOX.getByName(crypto.randomUUID()),
    async () => {
      // SAFETY: src/index.ts exports WorkspaceOutbound; mint its loopback in the owning DO.
      const loopback = entrypoints as Cloudflare.Exports & {
        WorkspaceOutbound: LoopbackForExport<typeof WorkspaceOutbound>;
      };

      const outbound = loopback.WorkspaceOutbound({ props });
      const results: number[] = [];

      for (const url of urls) results.push((await outbound.fetch(url, init)).status);

      return results;
    },
  );

  return { statuses, sent };
}

it("lets every sandbox fetch raw.githubusercontent.com without credentials", async () => {
  const schema =
    "https://raw.githubusercontent.com/OnlineOrNot/api-schemas/0a0a0ad28c651096f4c496d4cf1b41091e4a8ceb/openapi.json";

  const { statuses, sent } = await egress([schema], [], {
    headers: { Authorization: "Bearer secret", Cookie: "session=secret" },
  });

  expect(statuses).toEqual([200]);
  expect(sent).toEqual([{ url: schema, authorization: null, cookie: null }]);
});

it("still refuses other GitHub hosts and insecure raw.githubusercontent.com requests", async () => {
  const { statuses, sent } = await egress([
    "https://codeload.github.com/OnlineOrNot/api-schemas/tar.gz/main",
    "https://api.github.com/repos/OnlineOrNot/api-schemas",
    "http://raw.githubusercontent.com/OnlineOrNot/api-schemas/main/openapi.json",
    "https://raw.githubusercontent.com:8443/OnlineOrNot/api-schemas/main/openapi.json",
  ]);

  expect(statuses).toEqual([403, 403, 403, 403]);
  expect(sent).toEqual([]);
});

it("lets every sandbox download Playwright browsers from its CDN mirrors", async () => {
  const builds = [
    "https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1200/chromium-linux.zip",
    "https://playwright.download.prss.microsoft.com/dbazure/download/playwright/builds/chromium/1200/chromium-linux.zip",
    "https://cdn.playwright.dev/builds/chromium/1200/chromium-linux.zip",
  ];

  const { statuses, sent } = await egress(
    [...builds, "http://cdn.playwright.dev/builds/chromium/1200/chromium-linux.zip"],
    [],
    { headers: { Authorization: "Bearer secret" } },
  );

  expect(statuses).toEqual([200, 200, 200, 403]);
  expect(sent).toEqual(builds.map((url) => ({ url, authorization: null, cookie: null })));
});

it("keeps package registries and configured hosts reachable", async () => {
  const { statuses, sent } = await egress(
    ["https://registry.npmjs.org/zod", "https://pkg.pr.new/example", "https://example.com/"],
    ["pkg.pr.new"],
  );

  expect(statuses).toEqual([200, 200, 403]);
  expect(sent.map(({ url }) => url)).toEqual([
    "https://registry.npmjs.org/zod",
    "https://pkg.pr.new/example",
  ]);
});

it("lets every sandbox read official toolchain hosts, and only read them", async () => {
  const reads = [
    "https://proxy.golang.org/golang.org/toolchain/@v/v0.0.1-go1.23.4.linux-amd64.zip",
    "https://sum.golang.org/lookup/golang.org/toolchain@v0.0.1-go1.23.4.linux-amd64",
    "https://storage.googleapis.com/proxy-golang-org-prod/0123456789abcdef-golang.org:toolchain-v0.0.1.zip",
    "https://releases.hashicorp.com/terraform/1.9.8/terraform_1.9.8_SHA256SUMS",
    "https://registry.terraform.io/v1/providers/hashicorp/null/versions",
    "https://pypi.org/simple/pillow/",
    "https://files.pythonhosted.org/packages/example.whl",
  ];

  const { statuses, sent } = await egress(
    [
      ...reads,
      // Other Cloud Storage buckets, and the bucket's path escaped with dot segments.
      "https://storage.googleapis.com/attacker-bucket/upload",
      "https://storage.googleapis.com/proxy-golang-org-prod/../attacker-bucket/object",
      "http://proxy.golang.org/golang.org/toolchain/@v/list",
    ],
    [],
    { headers: { Authorization: "Bearer secret" } },
  );

  expect(statuses).toEqual([...reads.map(() => 200), 403, 403, 403]);
  expect(sent).toEqual(reads.map((url) => ({ url, authorization: null, cookie: null })));

  const writes = await egress(
    [
      "https://proxy.golang.org/upload",
      "https://pypi.org/legacy/",
      "https://releases.hashicorp.com/",
    ],
    [],
    { method: "POST", body: "data" },
  );

  expect(writes.statuses).toEqual([403, 403, 403]);
  expect(writes.sent).toEqual([]);

  // An owner who adds one of these hosts in Settings gets every method, as for any configured host.
  const configured = await egress(["https://pypi.org/legacy/"], ["pypi.org"], {
    method: "POST",
    body: "data",
  });

  expect(configured.statuses).toEqual([200]);
});

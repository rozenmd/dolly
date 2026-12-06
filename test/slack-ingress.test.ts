import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ingress } from "../src/ingress";
import { SlackIngress } from "../src/slack-ingress";
import type { SlackSetup } from "../src/slack";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

const signingSecret = "0123456789abcdef0123456789abcdef";
const botToken = "xoxb-1111-2222-abcdefghijkl";
const slackEntry = new SlackIngress(createExecutionContext(), env);
const githubEntry = { fetch: async () => new Response(null, { status: 404 }) };

const profile = {
  enabled: true,
  botToken,
  signingSecret,
  // Saved before teammates were a list: read as one member without a GitHub login.
  allowedUserId: "UOWNER",
  defaultRepository: "example/project",
  teamId: "THOME",
  teamName: "Home",
  botUserId: "UBOT",
};

async function sign(body: string, timestamp: number, secret = signingSecret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );

  return `v0=${Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function post<A>(
  path: string,
  value: A,
  options: { timestamp?: number; secret?: string; raw?: string } = {},
) {
  const body = options.raw ?? JSON.stringify(value);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);

  return ingress.request(
    `https://ingress${path}`,
    {
      method: "POST",
      headers: {
        "X-Slack-Request-Timestamp": String(timestamp),
        "X-Slack-Signature": await sign(body, timestamp, options.secret),
      },
      body,
    },
    { INGRESS: githubEntry, SLACK: slackEntry },
  );
}

const dm = (ts: string, text: string, extra: Record<string, string> = {}) => ({
  type: "event_callback",
  team_id: "THOME",
  event_id: `Ev${ts.replace(".", "")}`,
  event: {
    type: "message",
    channel_type: "im",
    channel: "D0DM",
    user: "UOWNER",
    team: "THOME",
    text,
    ts,
    ...extra,
  },
});

type Posted = { method: string; body: Record<string, string> };

/** Fake Slack: records every Web API call. */
function fakeSlack() {
  const posted: Posted[] = [];
  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname !== "slack.com")
      throw new Error(`Unexpected request to ${parsed.hostname}`);

    const method = parsed.pathname.slice(5);
    posted.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });

    if (method === "auth.test")
      return Response.json({ ok: true, team_id: "THOME", team: "Home", user_id: "UBOT" });

    return Response.json({ ok: true, ts: "1.1" });
  });

  return { posted };
}

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("slack:profile", profile);
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("exposes only the signed Slack routes and fails closed", async () => {
  const bindings = { INGRESS: githubEntry, SLACK: slackEntry };

  for (const [path, method] of [
    ["/slack/events", "GET"],
    ["/slack/other", "POST"],
  ])
    expect((await ingress.request(`https://ingress${path}`, { method }, bindings)).status).toBe(
      404,
    );

  expect((await SELF.fetch("https://worker/slack/events", { method: "POST" })).status).toBe(404);
  expect((await post("/slack/events", dm("1.1", "hi"), { secret: "f".repeat(32) })).status).toBe(
    401,
  );
  expect(
    (await post("/slack/events", dm("1.1", "hi"), { timestamp: Date.now() / 1000 - 301 })).status,
  ).toBe(401);
  expect((await post("/slack/actions", {}, { raw: "payload=%7B%7D" })).status).toBe(200);
  expect(
    (
      await ingress.request(
        "https://ingress/slack/events",
        { method: "POST", body: "x".repeat(1_048_577) },
        bindings,
      )
    ).status,
  ).toBe(413);

  const challenge = await post("/slack/events", { type: "url_verification", challenge: "abc" });
  expect(await challenge.json()).toEqual({ challenge: "abc" });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("slack:profile");
  });
  expect((await post("/slack/events", dm("1.1", "hi"))).status).toBe(401);
});

it("saves Slack settings through auth.test and never returns the credentials", async () => {
  const { posted } = fakeSlack();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("slack:profile");
    await state.storage.put("github:ingress", "https://hooks.example.com/hooks/github");
  });

  const put = (path: string, body: SlackSetup | { members: unknown[] }) =>
    SELF.fetch(`https://dolly.example.com/api/integrations/slack${path}`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const members = (list: unknown[]) => put("/members", { members: list });

  expect((await put("", { enabled: true, defaultRepository: "" })).status).toBe(409);
  // Teammates need a connected Slack app.
  expect((await members([{ slackId: "UOWNER", github: "octocat" }])).status).toBe(409);
  expect(
    (
      await put("", {
        enabled: true,
        botToken,
        signingSecret,
        defaultRepository: "example/project",
      })
    ).status,
  ).toBe(200);
  // Member IDs and GitHub logins are validated.
  expect((await members([{ slackId: "not an id", github: "octocat" }])).status).toBe(400);
  expect((await members([{ slackId: "UOWNER", github: "not a login!" }])).status).toBe(400);

  const saved = await members([
    { slackId: "UOLD", github: "octocat" },
    { slackId: "UPARTNER", github: "hubot" },
    // A later entry for the same person replaces the earlier one.
    { slackId: "UOWNER", github: "OctoCat" },
  ]);

  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    members: [
      { slackId: "UOWNER", github: "OctoCat" },
      { slackId: "UPARTNER", github: "hubot" },
    ],
  });
  // Reconnecting keeps the teammates.
  expect(
    (await put("", { enabled: true, botToken, signingSecret, defaultRepository: "" })).status,
  ).toBe(200);
  expect(posted.map((call) => call.method)).toEqual(["auth.test", "auth.test"]);

  const status = await SELF.fetch("https://dolly.example.com/api/integrations/slack", { headers });
  const text = await status.text();
  expect(text).not.toContain(botToken);
  expect(text).not.toContain(signingSecret);

  const body = JSON.parse(text);
  expect(body).toMatchObject({
    configured: true,
    enabled: true,
    members: [
      { slackId: "UOWNER", github: "OctoCat" },
      { slackId: "UPARTNER", github: "hubot" },
    ],
    teamName: "Home",
    eventsUrl: "https://hooks.example.com/slack/events",
    actionsUrl: "https://hooks.example.com/slack/actions",
  });

  const manifest = JSON.parse(
    decodeURIComponent(new URL(body.createAppUrl).searchParams.get("manifest_json") ?? ""),
  );

  expect(manifest.settings.event_subscriptions.request_url).toBe(
    "https://hooks.example.com/slack/events",
  );
  expect(manifest.features.unfurl_domains).toEqual(["dolly.example.com"]);
  expect(manifest.oauth_config.scopes.bot).toContain("assistant:write");
  expect(JSON.parse(body.manifest)).toEqual(manifest);
});

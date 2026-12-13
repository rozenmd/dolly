import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "../session";
import { mockFetch } from "../titles";
import type { SessionObjectsSetting } from "../../src/session-remote";

const origin = "https://worker";
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
const reply = "Packaged Worker answered";
const owner = () => env.AGENT.getByName("owner");

function fetchApi(path: string, init: RequestInit = {}) {
  return SELF.fetch(`${origin}/api${path}`, {
    ...init,
    headers: { ...headers, Origin: origin, "Content-Type": "application/json", ...init.headers },
  });
}

function codexReply() {
  const item = {
    type: "message",
    id: "msg_worker",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: reply, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_worker", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_worker",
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
}

const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  vi.restoreAllMocks();
  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));
  await abortAllDurableObjects();
});

async function connect(path: string) {
  const upgrade = { Upgrade: "websocket", Origin: origin };
  const denied = await SELF.fetch(`${origin}/api${path}`, { headers: upgrade });
  expect(denied.status).toBe(401);

  const result = await fetchApi(path, { headers: upgrade });
  expect(result.status).toBe(101);

  const socket = result.webSocket;

  if (socket === null) throw new Error(`No socket for ${path}`);

  const frames: string[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(String(event.data));
  });
  socket.accept();
  sockets.push(socket);

  return frames;
}

const list = (tag?: string) =>
  fetchApi("/sessions?scope=all", { headers: tag === undefined ? {} : { "If-None-Match": tag } });

async function create(requestId: string) {
  const response = await fetchApi("/sessions", {
    method: "POST",
    body: JSON.stringify({ requestId, model: "gpt-6-luna" }),
  });

  expect(response.status).toBe(201);

  return (await response.json<{ id: string }>()).id;
}

async function switchObjects(enabled: boolean) {
  const settings = {
    enabled,
    web: enabled,
    orchestrator: enabled,
    chief: enabled,
    automation: enabled,
    github: enabled,
  };

  const result = await fetchApi("/settings/session-objects", {
    method: "PUT",
    body: JSON.stringify(settings),
  });

  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject(settings);
}

it("round-trips a full replacement of the settings and clears the parents allowlist", async () => {
  await reset();
  await signIn();

  const path = "/settings/session-objects";
  const read = () => fetchApi(path);

  const write = (
    body: SessionObjectsSetting & { unknown?: boolean },
    headers?: RequestInit["headers"],
  ) => fetchApi(path, { method: "PUT", headers, body: JSON.stringify(body) });

  const initial = await read();
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({ enabled: false });

  const mixed = { enabled: true, parents: ["abc123def456"], automation: true };
  expect((await write(mixed)).status).toBe(200);
  expect(await (await read()).json()).toEqual(mixed);
  expect((await write({ enabled: false }, { Origin: "https://other.example" })).status).toBe(403);
  expect((await write({ enabled: false }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  expect((await write({ ...mixed, unknown: true })).status).toBe(400);
  expect(await (await read()).json()).toEqual(mixed);

  for (const on of [true, false]) {
    const body = {
      enabled: on,
      web: on,
      orchestrator: on,
      chief: on,
      automation: on,
      github: on,
    };

    const response = await write(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(await (await read()).json()).toEqual(body);
  }
});

it("routes mixed session homes and the authenticated lifecycle through the packaged Worker", async () => {
  await reset();
  await signIn();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 86_400_000,
    }),
  );

  const gate = Promise.withResolvers<void>();

  const upstream = mockFetch(async () => {
    await gate.promise;

    return codexReply();
  });

  const requestId = crypto.randomUUID();
  const legacy = await create(requestId);
  expect(legacy).toHaveLength(12);
  await switchObjects(true);

  const id = await create(requestId);
  expect(id).toHaveLength(16);
  expect(await create(requestId)).toBe(id);

  const path = `/sessions/${id}`;
  const stream = await connect(`${path}/events`);
  await expect.poll(() => stream.length).toBeGreaterThan(0);
  await expect.poll(async () => (await list()).text()).toContain(id);
  await expect.poll(async () => (await list()).text()).toContain('"chief":true');

  const sidebar = await connect("/events");

  const before = (await list()).headers.get("etag");

  if (before === null) throw new Error("The session list did not provide an ETag");

  expect((await list(before)).status).toBe(304);

  const bootVersion = Number(before.split(":")[0]?.slice(1));

  const prompt = await fetchApi(`${path}/messages`, {
    method: "POST",
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      content: "Answer from your own object",
    }),
  });

  expect(prompt.status).toBe(202);

  try {
    await expect
      .poll(
        async () => {
          const body = await (await list()).json<{ id: string; running?: boolean }[]>();

          return body.find((row) => row.id === id)?.running;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    const running = await list(before);
    expect(running.status).toBe(200);
    const runningVersion = Number(running.headers.get("etag")?.split(":")[0]?.slice(1));
    expect(runningVersion).toBeGreaterThan(bootVersion);
    await expect
      .poll(
        () =>
          sidebar
            .map((frame) => JSON.parse(frame))
            .some((frame) => frame.type === "sessions" && frame.version >= runningVersion),
        { timeout: 10_000 },
      )
      .toBe(true);
  } finally {
    gate.resolve();
  }

  await expect.poll(() => stream.join("\n"), { timeout: 10_000 }).toContain(reply);
  await expect
    .poll(async () => {
      const body = await (await list()).json<{ id: string; running?: boolean }[]>();

      return body.find((row) => row.id === id)?.running;
    })
    .toBe(false);
  expect(upstream).toHaveBeenCalledTimes(1);

  const after = await list(before);
  expect(after.status).toBe(200);
  expect(after.headers.get("etag")).not.toBe(before);
  expect(await after.json()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: legacy }),
      expect.objectContaining({ id }),
    ]),
  );

  for (const archived of [true, false]) {
    expect(
      (await fetchApi(path, { method: "PUT", body: JSON.stringify({ archived }) })).status,
    ).toBe(200);
    await expect
      .poll(async () => {
        const response = await fetchApi(`${path}/row`);
        expect(response.status).toBe(200);

        return (await response.json<{ archived?: boolean }>()).archived === true;
      })
      .toBe(archived);
  }

  for (const socket of sockets.splice(0)) socket.close();
  await abortAllDurableObjects();
  const reconnected = await connect(`${path}/events`);
  await connect("/events");
  await expect.poll(() => reconnected.join("\n")).toContain(reply);

  await switchObjects(false);
  expect((await fetchApi(`/sessions/${legacy}`)).status).toBe(200);
  expect(await (await fetchApi(path)).text()).toContain(reply);
  expect(await create(crypto.randomUUID())).toHaveLength(12);
}, 40_000);

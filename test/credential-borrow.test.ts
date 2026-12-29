import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Credential } from "@earendil-works/pi-ai";
import { Agent } from "../src/agent";
import { mintPublicId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import { remoteParentKey } from "../src/session-facts";
import type { SavedSession } from "../src/session-contracts";
import { mockFetch } from "./titles";
import { headers, signIn } from "./session";

const accessToken = (label: string) =>
  `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ label, "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_session",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_session", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_session",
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

function toolCall(name: string, args: Record<string, string>, id: string = name) {
  const call = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_session", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: call },
    {
      type: "response.completed",
      response: {
        id: "resp_session",
        status: "completed",
        output: [call],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const unauthorized = () =>
  Response.json(
    {
      error: {
        message: "Unauthorized: invalid access token",
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    },
    { status: 401 },
  );

const owner = () => env.AGENT.getByName("owner");

function putCredential(access: string, expires = Date.now() + 30 * 86_400_000) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires,

      clientId: "app_dolly_registered",
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  );
}

async function adopt(stub: DurableObjectStub<Agent>, publicId: string) {
  const parent = await owner().createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a parent session");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteParentKey(publicId), parent.id),
  );

  return stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
}

function spawned(publicId = mintPublicId()) {
  const name = sessionObjectNameOf(publicId);

  return { publicId, name, stub: env.AGENT.getByName(name) };
}

function countCredentialRpcs() {
  const prototype = Agent.prototype;

  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  return vi.spyOn(prototype, "ownerCredential");
}

async function ownerCalls(name: string) {
  const calls = await runInDurableObject(owner(), (agent) => {
    // SAFETY: rows-meter.ts keeps `calls` as a Map of counter name to count; this reads it as is.
    const counted = agent["rows"]["calls"] as Map<string, number>;

    return Object.fromEntries(counted);
  });

  return calls[name] ?? 0;
}

function authorization(input: RequestInfo | URL, init?: RequestInit) {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(
    "authorization",
  );
}

function tokenOf(credential: Credential | undefined) {
  if (credential?.type === "oauth") return credential.access;

  if (credential?.type === "api_key") return credential.key;

  return undefined;
}

const transcriptOf = async (stub: DurableObjectStub<Agent>, id: string) =>
  JSON.stringify(await stub.transcript(id));

function storageText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) =>
    JSON.stringify([...(await state.storage.list()).entries()]),
  );
}

function sqLiteText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    const tables = [
      ...state.storage.sql.exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
      ),
    ];

    return tables
      .map(({ name: table }) =>
        JSON.stringify([...state.storage.sql.exec(`SELECT * FROM "${table}"`)]),
      )
      .join("\n");
  });
}

async function ownerSession() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await response.json<{ id: string }>();

  return id;
}

async function send(id: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBe(202);
}

async function listed(id: string) {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  const sessions = await response.json<SavedSession[]>();

  return sessions.find((session) => session.id === id);
}

beforeEach(async () => {
  await reset();
  await signIn();
  await putCredential(accessToken("first"));
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("borrows the owner's credential once for a turn of several model requests", async () => {
  const requests: number[] = [];

  const model = mockFetch(async () => {
    requests.push(requests.length + 1);

    return requests.length < 3 ? toolCall("papercuts", { action: "list" }) : answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(3);
  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 10_000 }).toContain("Done");

  expect(model).toHaveBeenCalledTimes(3);
  expect(credential).toHaveBeenCalledTimes(1);

  expect(await ownerCalls("ownerServices.credential")).toBe(1);
}, 30_000);

it("borrows again once the borrowed minute has passed", async () => {
  let requests = 0;

  mockFetch(async () => {
    requests++;

    return answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "First", crypto.randomUUID());

  await expect.poll(() => requests, { timeout: 10_000 }).toBe(1);
  expect(credential).toHaveBeenCalledTimes(1);

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

  try {
    await stub.prompt(publicId, "Second", crypto.randomUUID());
    await expect.poll(() => requests, { timeout: 10_000 }).toBe(2);
  } finally {
    clock.mockRestore();
  }

  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("does not serve a credential that is inside Pi's refresh window", async () => {
  const near = accessToken("near-expiry");

  await putCredential(near, Date.now() + 4 * 60_000);

  const credential = countCredentialRpcs();
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const reads = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    return [tokenOf(await store.read("openai")), tokenOf(await store.read("openai"))];
  });

  expect(reads).toEqual([near, near]);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("stops using a credential replaced in owner once the borrowed minute has passed", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const sent: (string | null)[] = [];

  mockFetch(async (input, init) => {
    sent.push(authorization(input, init));

    return answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "One", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1);
  expect(sent[0]).toContain(first);

  await putCredential(second);

  await stub.prompt(publicId, "Two", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent[1]).toContain(first);
  expect(sent[1]).not.toContain(second);

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

  try {
    await stub.prompt(publicId, "Three", crypto.randomUUID());
    await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(3);
  } finally {
    clock.mockRestore();
  }

  expect(sent[2]).toContain(second);
  expect(sent[2]).not.toContain(first);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("drops a credential the provider rejects, and the next request borrows the new one", async () => {
  const first = accessToken("first");
  const second = accessToken("second");

  type Request = { authorization: string | null; body: string };

  const requests: Request[] = [];
  let rejected = false;

  mockFetch(async (input, init) => {
    const body = init?.body === undefined ? "" : await new Response(init.body).text();

    requests.push({ authorization: authorization(input, init), body });

    if (!rejected && body.includes("Say hello")) {
      rejected = true;

      return unauthorized();
    }

    return answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 10_000 })
    .toContain("invalid access token");
  expect(rejected).toBe(true);

  await putCredential(second);

  await stub.prompt(publicId, "Try again", crypto.randomUUID());
  await expect
    .poll(() => requests.filter((request) => request.body.includes("Try again")).length, {
      timeout: 10_000,
    })
    .toBe(1);

  const retried = requests.find((request) => request.body.includes("Try again"));

  expect(retried?.authorization).toContain(second);
  expect(retried?.authorization).not.toContain(first);

  expect(credential.mock.calls.length).toBeGreaterThanOrEqual(2);
}, 30_000);

it("borrows the rotated credential after a refresh, never the one it replaced", async () => {
  const rotated = accessToken("rotated");
  const sent: (string | null)[] = [];
  const refreshes: string[] = [];

  mockFetch(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      refreshes.push("refresh");

      return Response.json({
        access_token: rotated,
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      });
    }

    sent.push(authorization(input, init));

    return answer("Done");
  });

  await putCredential("expired-access", Date.now() + 60_000);

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "One", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1);
  expect(sent[0]).toContain(rotated);
  expect(refreshes).toHaveLength(1);

  await stub.prompt(publicId, "Two", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent[1]).toContain(rotated);
  expect(sent[1]).not.toContain("expired-access");

  await runInDurableObject(owner(), async (_, state) => {
    expect(await state.storage.get("credential:openai")).toMatchObject({
      access: rotated,
      refresh: "rotated-refresh",
    });
  });

  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("does not hand a read started after an invalidation the borrow it invalidated", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  let release!: (credential: Credential) => void;

  const held = new Promise<Credential>((resolve) => (release = resolve));

  const prototype = Agent.prototype;

  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  const credential = vi
    .spyOn(prototype, "ownerCredential")
    .mockReturnValueOnce(held)
    .mockResolvedValueOnce({
      type: "oauth",
      access: second,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });

  const reads = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    const inFlight = store.read("openai");

    store.forget("openai");

    const after = store.read("openai");

    release({
      type: "oauth",
      access: first,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });

    return [tokenOf(await inFlight), tokenOf(await after)];
  });

  expect(reads).toEqual([first, second]);
  expect(credential).toHaveBeenCalledTimes(2);

  const third = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    return tokenOf(await store.read("openai"));
  });

  expect(third).toBe(second);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("drops the borrowed credential when the background title request is rejected", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const prompts: string[] = [];
  const titles: string[] = [];

  let releaseTitle!: () => void;

  const titleHeld = new Promise<void>((resolve) => (releaseTitle = resolve));

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = init?.body === undefined ? "" : await new Response(init.body).text();

    if (body.includes("short title")) {
      titles.push(authorization(input, init) ?? "");
      await titleHeld;

      return unauthorized();
    }

    prompts.push(authorization(input, init) ?? "");

    return answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "One", crypto.randomUUID());

  await expect.poll(async () => prompts.length, { timeout: 10_000 }).toBe(1);
  await expect.poll(async () => titles.length, { timeout: 10_000 }).toBe(1);

  expect(titles[0]).toContain(first);

  await putCredential(second);
  releaseTitle();

  await expect
    .poll(
      () =>
        runInDurableObject(env.AGENT.getByName(name), (agent) => {
          const store = agent["borrowedCredentials"];

          return store === undefined ? 0 : store["borrowed"].size;
        }),
      { timeout: 10_000 },
    )
    .toBe(0);

  await stub.prompt(publicId, "Try again", crypto.randomUUID());
  await expect.poll(async () => prompts.length, { timeout: 10_000 }).toBe(2);

  expect(prompts[1]).toContain(second);
  expect(prompts[1]).not.toContain(first);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("drops an expired entry instead of keeping it in memory", async () => {
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    await store.read("openai");
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
  const prototype = Agent.prototype;

  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  vi.spyOn(prototype, "ownerCredential").mockRejectedValueOnce(new Error("owner is down"));

  try {
    const state = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
      const store = agent["borrowedCredentials"];

      if (store === undefined) throw new Error("a session object has no borrowed credential store");

      const outcome = await store.read("openai").then(
        () => "resolved",
        () => "rejected",
      );

      return { outcome, kept: store["borrowed"].size };
    });

    expect(state).toEqual({ outcome: "rejected", kept: 0 });
  } finally {
    clock.mockRestore();
  }
}, 30_000);

it("borrows again after a borrow that failed", async () => {
  const second = accessToken("second");
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const prototype = Agent.prototype;

  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  const credential = vi
    .spyOn(prototype, "ownerCredential")
    .mockRejectedValueOnce(new Error("owner is down"))
    .mockResolvedValueOnce({
      type: "oauth",
      access: second,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });

  const reads = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    const failed = await store.read("openai").then(
      () => "resolved",
      () => "rejected",
    );

    return { failed, after: tokenOf(await store.read("openai")), kept: store["borrowed"].size };
  });

  expect(reads.failed).toBe("rejected");

  expect(reads.after).toBe(second);
  expect(reads.kept).toBe(1);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("shares one borrow between reads that arrive together", async () => {
  const first = accessToken("first");
  const credential = countCredentialRpcs();
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const reads = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    return (
      await Promise.all([store.read("openai"), store.read("openai"), store.read("openai")])
    ).map(tokenOf);
  });

  expect(reads).toEqual([first, first, first]);
  expect(credential).toHaveBeenCalledTimes(1);
}, 30_000);

it("drops the borrowed credential when a tool-less one-shot outside a task is rejected", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const oneShots: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    oneShots.push(authorization(input, init) ?? "");

    return unauthorized();
  });

  const credential = countCredentialRpcs();
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const stopReason = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const models = agent["models"];
    const model = models.getModel("openai", MODEL);

    if (model === undefined) throw new Error(`${MODEL} is not in the catalogue`);

    const answer = await models.completeSimple(
      model,
      {
        messages: [{ role: "user", content: "Summarise this conversation", timestamp: Date.now() }],
      },
      { transport: "sse", timeoutMs: 10_000, cacheRetention: "none", disableContinuation: true },
    );

    return answer.stopReason;
  });

  expect(stopReason).toBe("error");
  expect(oneShots[0]).toContain(first);

  await putCredential(second);

  const prompts: { authorization: string | null; body: string }[] = [];

  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const body = init?.body === undefined ? "" : await new Response(init.body).text();

    prompts.push({ authorization: authorization(input, init), body });

    return answer("Done");
  });

  await stub.prompt(publicId, "Try again", crypto.randomUUID());

  const turnRequests = () =>
    prompts.filter(
      (request) => request.body.includes("Try again") && !request.body.includes("short title"),
    );

  await expect.poll(() => turnRequests().length, { timeout: 10_000 }).toBe(1);

  const retried = turnRequests()[0];

  expect(retried?.authorization).toContain(second);
  expect(retried?.authorization).not.toContain(first);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("fails cleanly once a credential removed in owner is past the borrowed minute", async () => {
  const sent: (string | null)[] = [];

  mockFetch(async (input, init) => {
    sent.push(authorization(input, init));

    return answer("Done");
  });

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "One", crypto.randomUUID());
  await expect.poll(async () => sent.length, { timeout: 10_000 }).toBe(1);

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

  let refused: Awaited<ReturnType<DurableObjectStub<Agent>["prompt"]>>;

  try {
    refused = await stub.prompt(publicId, "Two", crypto.randomUUID());
  } finally {
    clock.mockRestore();
  }

  expect(refused).toMatchObject({ error: expect.stringContaining("can't run") });
  expect(sent).toHaveLength(1);
}, 30_000);

it("keeps no borrowed credential in the session object's storage", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 10_000 }).toContain("Done");

  const access = accessToken("first");

  for (const text of [await storageText(name), await sqLiteText(name)]) {
    expect(text).not.toContain(access);
    expect(text).not.toContain("test-refresh");
  }

  expect(
    (
      await runInDurableObject(env.AGENT.getByName(name), (_, state) =>
        state.storage.list({ prefix: "credential:" }),
      )
    ).size,
  ).toBe(0);
}, 30_000);

it("leaves a session hosted in owner reading its credential on every request, as before", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const sent: (string | null)[] = [];

  mockFetch(async (input, init) => {
    sent.push(authorization(input, init));

    return answer("Done");
  });

  const credential = countCredentialRpcs();
  const id = await ownerSession();

  await send(id, "One");
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1);
  expect(sent[0]).toContain(first);
  await expect.poll(async () => (await listed(id))?.status?.text, { timeout: 10_000 }).toBe("Done");

  await putCredential(second);

  await send(id, "Two");
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent[1]).toContain(second);
  expect(sent[1]).not.toContain(first);

  expect(credential).not.toHaveBeenCalled();
  expect(
    await runInDurableObject(owner(), (agent) => agent["borrowedCredentials"] ?? null),
  ).toBeNull();
}, 30_000);

const credentialTimeoutMessage = "Durable Object storage operation exceeded timeout";

async function loseCredentialReads(fail: (attempt: number) => boolean) {
  return runInDurableObject(owner(), (agent) => {
    const storage = agent["credentials"].storage;
    const read = storage.get.bind(storage);
    const key = "credential:openai";
    const reads: string[] = [];
    const put = vi.spyOn(storage, "put");
    const remove = vi.spyOn(storage, "delete");

    vi.spyOn(storage, "get").mockImplementation(async (keys, options) => {
      if (Object.is(keys, key)) {
        reads.push(key);

        if (fail(reads.length)) throw new Error(credentialTimeoutMessage);
      }

      return read(keys, options);
    });

    return { reads, put, remove };
  });
}

function generateWithStoredCredential(stub: DurableObjectStub<Agent>) {
  return runInDurableObject(stub, (agent) => {
    const models = agent["models"];
    const model = models.getModel("openai", MODEL);

    if (model === undefined) throw new Error(`${MODEL} is not in the catalogue`);

    return models.completeSimple(
      model,
      { messages: [{ role: "user", content: "Read the saved credential", timestamp: Date.now() }] },
      { transport: "sse", timeoutMs: 10_000, cacheRetention: "none", disableContinuation: true },
    );
  });
}

it.each(["owner", "homed"] as const)(
  "retries a credential storage timeout before making exactly one provider call without refreshing or writing (%s)",
  async (host) => {
    const { publicId, stub } = spawned();

    if (host === "homed") await adopt(stub, publicId);
    const { reads, put, remove } = await loseCredentialReads((attempt) => attempt === 1);
    const upstream = mockFetch(async () => answer("Credential recovered"));
    const refresh = vi.spyOn(Agent.prototype, "ownerRefreshCredential");
    const outcome = await generateWithStoredCredential(host === "owner" ? owner() : stub);

    expect(outcome.stopReason).toBe("stop");
    expect(outcome.content).toMatchObject([{ type: "text", text: "Credential recovered" }]);
    expect(reads).toHaveLength(2);
    expect(upstream).toHaveBeenCalledOnce();
    expect(authorization(...upstream.mock.calls[0])).toBe(`Bearer ${accessToken("first")}`);
    expect(refresh).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  },
);

it("preserves the credential read failure and makes no upstream calls when storage remains unavailable", async () => {
  const { reads, put, remove } = await loseCredentialReads(() => true);
  const upstream = mockFetch(async () => answer("Unexpected response"));
  const outcome = await generateWithStoredCredential(owner());

  expect(outcome.stopReason).toBe("error");
  expect(outcome.errorMessage).toBe(
    `Credential store read failed for openai: ${credentialTimeoutMessage}`,
  );
  expect(upstream).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(reads.length).toBeGreaterThan(1);
});

it("coalesces homed credential reads during a storage retry and borrows again after exhaustion", async () => {
  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId);
  const credentials = countCredentialRpcs();
  let outage = true;
  let failedAttempts = 0;

  const { reads } = await loseCredentialReads(
    (attempt) => outage || attempt === failedAttempts + 1,
  );

  await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");
    const failed = await Promise.allSettled([store.read("openai"), store.read("openai")]);

    expect(failed.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(credentials).toHaveBeenCalledOnce();
    failedAttempts = reads.length;
    outage = false;

    const recovered = await Promise.all([store.read("openai"), store.read("openai")]);

    expect(recovered.map(tokenOf)).toEqual([accessToken("first"), accessToken("first")]);
    expect(credentials).toHaveBeenCalledTimes(2);
    expect(reads.length - failedAttempts).toBe(2);
  });

  expect(failedAttempts).toBeGreaterThan(1);
});

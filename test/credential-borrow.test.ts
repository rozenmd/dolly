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

/**
 * The credential a session object borrows from `owner` (owner-services.ts `BorrowedCredentials`),
 * through the real Worker, `owner` and session-object Durable Objects and storage. Only the
 * provider's HTTP responses are faked; the README's fake provider answers.
 *
 * `owner` is the only object that stores a credential. A session object reads it over RPC once per
 * model request unless it keeps its borrow in memory for a minute, which is what these tests pin:
 * how many RPCs one turn costs, when the copy is dropped (the minute, an expiry margin, a refresh,
 * a 401) and that it is never written down.
 */

/** A Sign in with ChatGPT access token the Codex provider accepts, told apart by `label`. */
const accessToken = (label: string) =>
  `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ label, "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** A Codex Responses SSE stream calling `name` with `args`, as the fake provider answers. */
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

/** The request the provider rejected: a credential no longer good, worded as OpenAI words it. */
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

/** Store the one openai credential `owner` holds, as its sign-in does. */
function putCredential(access: string, expires = Date.now() + 30 * 86_400_000) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires,
      // The registered ChatGPT client a refresh exchanges the refresh token with.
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

/**
 * Count the `ownerCredential` RPCs that reach `owner`, on the class prototype the RPC dispatches
 * to: an instance patch would not see a call that arrives over the wire. Before this change one
 * turn of N model requests made N, plus one for its title.
 */
function countCredentialRpcs() {
  const prototype = Agent.prototype;

  // The RPC dispatch looks the method up on the prototype; it has to be defined there to be seen.
  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  return vi.spyOn(prototype, "ownerCredential");
}

/** The owner's own count of one RPC a session object sent it (rows-meter.ts `count`). */
async function ownerCalls(name: string) {
  const calls = await runInDurableObject(owner(), (agent) => {
    // SAFETY: rows-meter.ts keeps `calls` as a Map of counter name to count; this reads it as is.
    const counted = agent["rows"]["calls"] as Map<string, number>;

    return Object.fromEntries(counted);
  });

  return calls[name] ?? 0;
}

/** The access token a model request was signed with, from the fake provider's request headers. */
function authorization(input: RequestInfo | URL, init?: RequestInit) {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(
    "authorization",
  );
}

/** The token of a borrowed credential, however Pi's store types it. */
function tokenOf(credential: Credential | undefined) {
  if (credential?.type === "oauth") return credential.access;

  if (credential?.type === "api_key") return credential.key;

  return undefined;
}

const transcriptOf = async (stub: DurableObjectStub<Agent>, id: string) =>
  JSON.stringify(await stub.transcript(id));

/** Everything one object keeps in its key-value storage, as text: where no secret may appear. */
function storageText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) =>
    JSON.stringify([...(await state.storage.list()).entries()]),
  );
}

/**
 * Every row of every SQLite table one object holds, as text: the server's echo of a token would
 * land in Pi's own entry tables, which the key-value list above never shows.
 */
function sqLiteText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    const tables = [
      ...state.storage.sql.exec<{ name: string }>(
        // `_cf_` is the runtime's own bookkeeping table, which SQLite refuses to read back.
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

/** A run in `owner`'s own hosting, through the Worker's routes, as the web app starts one. */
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

/** The owner's list entry for a session it hosts, while a test waits for its run to settle. */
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

    // Three model requests in one turn: two tool rounds, then the answer.
    return requests.length < 3 ? toolCall("papercuts", { action: "list" }) : answer("Done");
  });

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(3);
  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 10_000 }).toContain("Done");

  // One borrow served the turn's three requests and the title request after it. Before the
  // in-memory copy this was four: one per model request, the title's included.
  expect(model).toHaveBeenCalledTimes(3);
  expect(credential).toHaveBeenCalledTimes(1);
  // The same count from `owner`'s own meter: the one RPC really reached the object.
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

  // The minute is up: the next request asks `owner` again instead of reusing the copy.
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

  // Inside Pi's five-minute refresh window: usable for the request that reads it, never kept.
  await putCredential(near, Date.now() + 4 * 60_000);

  const credential = countCredentialRpcs();
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const reads = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    return [tokenOf(await store.read("openai")), tokenOf(await store.read("openai"))];
  });

  // Both reads answered with the owner's credential, and both had to ask for it.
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

  // `owner` replaces the credential; the session object's copy cannot know within its minute.
  await putCredential(second);

  await stub.prompt(publicId, "Two", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent[1]).toContain(first);
  expect(sent[1]).not.toContain(second);

  // Past the minute the next request borrows the replacement: up to a minute of use after
  // `owner` changes a credential is the accepted trade-off, and this is its bound.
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

  /** One model request: what it carried, and the user text it answered. */
  type Request = { authorization: string | null; body: string };

  const requests: Request[] = [];
  let rejected = false;

  mockFetch(async (input, init) => {
    const body = init?.body === undefined ? "" : await new Response(init.body).text();

    requests.push({ authorization: authorization(input, init), body });

    // The first turn's own request is the one rejected. A later request may be the failed-run
    // notice Dolly writes to the parent, which is a model call of its own.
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

  // The rejected credential fails the run (Pi does not retry a 401) and the session drops it.
  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 10_000 })
    .toContain("invalid access token");
  expect(rejected).toBe(true);

  // `owner` has the replacement the session has not read yet: the retry must borrow it, not
  // reuse the copy the provider just rejected. (Without the drop, the minute-long copy would
  // have signed this request with `first`.)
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
  // The rejected copy was dropped, so the retry had to ask `owner`: the first borrow, and this.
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

  // Inside Pi's refresh window: the first read must refresh it in `owner` and come back fresh.
  await putCredential("expired-access", Date.now() + 60_000);

  const credential = countCredentialRpcs();
  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "One", crypto.randomUUID());
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1);
  expect(sent[0]).toContain(rotated);
  expect(refreshes).toHaveLength(1);

  // The refresh dropped the copy the read had (the pre-refresh credential); this request borrows
  // `owner`'s rotated one. A stale copy would send "expired-access" here.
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

  // One borrow before the refresh (not kept: it was due), one after it for the rotated value.
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("does not hand a read started after an invalidation the borrow it invalidated", async () => {
  const first = accessToken("first");
  const second = accessToken("second");
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  // Hold `owner`'s answer to the first borrow, so a read can arrive while it is in flight.
  let release!: (credential: Credential) => void;

  const held = new Promise<Credential>((resolve) => (release = resolve));

  const prototype = Agent.prototype;

  // The RPC dispatch looks the method up on the prototype; it has to be defined there to be seen.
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

    // The invalidation a 401 or a refresh performs while that borrow is still in the air.
    store.forget("openai");

    // A read that arrives now must borrow again, not join the invalidated RPC.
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

  // The older RPC settling must not remove the newer borrow: this read is served from memory.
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

  // The run answered on the cached credential, and its title request is now waiting.
  await expect.poll(async () => prompts.length, { timeout: 10_000 }).toBe(1);
  await expect.poll(async () => titles.length, { timeout: 10_000 }).toBe(1);

  // The title was signed with the copy the session cached, not with what `owner` has now.
  expect(titles[0]).toContain(first);

  await putCredential(second);
  releaseTitle();

  // The rejected title drops the copy. (Without the shared wrapper, the cache would survive.)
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

  // The next request borrows `owner`'s current credential: the rejected one was dropped.
  expect(prompts[1]).toContain(second);
  expect(prompts[1]).not.toContain(first);
  expect(credential).toHaveBeenCalledTimes(2);
}, 30_000);

it("drops an expired entry instead of keeping it in memory", async () => {
  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  // A real borrow, so the entry is there with its serving window.
  await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const store = agent["borrowedCredentials"];

    if (store === undefined) throw new Error("a session object has no borrowed credential store");

    await store.read("openai");
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
  const prototype = Agent.prototype;

  expect(Object.hasOwn(prototype, "ownerCredential")).toBe(true);

  // The fresh borrow fails: the expired entry must be gone, not left in memory past its window.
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

    // The read fails with `owner`'s error, and nothing is kept.
    const failed = await store.read("openai").then(
      () => "resolved",
      () => "rejected",
    );

    return { failed, after: tokenOf(await store.read("openai")), kept: store["borrowed"].size };
  });

  expect(reads.failed).toBe("rejected");
  // The next read borrows again — a failed borrow is not a value to reuse — and gets `owner`'s.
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

  // Three callers in one window, one `ownerCredential` RPC, one credential for all of them.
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

  // The shape pi-durable's compaction summary uses: `models.completeSimple` outside any task,
  // whose error no `GenerationTask` hook sees.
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

  // The rejection dropped the copy: a prompt now borrows and carries the replacement.
  await putCredential(second);

  const prompts: { authorization: string | null; body: string }[] = [];

  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const body = init?.body === undefined ? "" : await new Response(init.body).text();

    prompts.push({ authorization: authorization(input, init), body });

    return answer("Done");
  });

  await stub.prompt(publicId, "Try again", crypto.randomUUID());

  // The session's first turn also asks for a title, whose prompt quotes this message; only the
  // turn's own request carries it without asking for a "short title".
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

  // `owner` logs the credential out. The session object's copy cannot know for up to its minute.
  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

  let refused: Awaited<ReturnType<DurableObjectStub<Agent>["prompt"]>>;

  try {
    refused = await stub.prompt(publicId, "Two", crypto.randomUUID());
  } finally {
    clock.mockRestore();
  }

  // Past the minute the copy is gone, so the next request borrows, finds nothing and refuses the
  // start — the same clean refusal as on main — instead of sending the removed credential.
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

  // Neither the key-value storage nor any SQLite table holds the credential or its refresh token.
  for (const text of [await storageText(name), await sqLiteText(name)]) {
    expect(text).not.toContain(access);
    expect(text).not.toContain("test-refresh");
  }

  // Nothing is kept under a credential key either, as the session-object suite also asserts.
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

  // `owner` itself reads its storage per request: a replacement applies to the very next one.
  await putCredential(second);

  await send(id, "Two");
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent[1]).toContain(second);
  expect(sent[1]).not.toContain(first);

  // `owner` borrows nothing from itself, and holds no borrowed-credential store at all.
  expect(credential).not.toHaveBeenCalled();
  expect(
    await runInDurableObject(owner(), (agent) => agent["borrowedCredentials"] ?? null),
  ).toBeNull();
}, 30_000);

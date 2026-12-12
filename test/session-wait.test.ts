import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mockFetch } from "./titles";
import { isLocalConversationId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import type { Agent } from "../src/agent";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_wait",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_wait", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_wait",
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

function refused() {
  return new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

const owner = () => env.AGENT.getByName("owner");

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

async function transcriptOf(stub: DurableObjectStub<Agent>, id: string) {
  return JSON.stringify(await stub.transcript(id));
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

async function spawnChild(parent: string, content: string) {
  const spawned = await owner().spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

async function remoteChild(content = "Do the thing") {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, content);

  return { parent, publicId: spawned.id, home: sessionObjectNameOf(spawned.id) };
}

function waitForTurn(parent: string, publicId: string, timeout = 5) {
  return runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${parent}`);

    return agent["ciWaiter"].waitFor(
      // SAFETY: the alias `owner` wrote for the session it created is a Pi conversation id.
      conversation as never,
      { kind: "session_turn", session_id: publicId, timeout_minutes: timeout },
      BACKGROUND_CONTEXT,
    );
  });
}

async function occurrences(id: string, needle: string) {
  const text = await transcriptOf(owner(), id);

  return text.split(needle).length - 1;
}

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
                                                                                        
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

let restore: (() => void) | undefined;

afterEach(async () => {
  restore?.();
  restore = undefined;
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("wakes a session_turn wait on a remote child when its turn ends", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return answer("Finished at last");
    }

    return answer("Noted");
  });

  const { parent, publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(publicId);
  expect(waited.now).toContain("finishes its turn");
  expect(await occurrences(parent, "[Session wait ")).toBe(0);

  release();

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);

  const transcript = await transcriptOf(owner(), parent);

  expect(transcript).toContain(publicId);
  expect(transcript).toContain("Finished at last");
  expect(transcript).toContain("idle");
}, 40_000);

it("wakes a wait on a child whose publication failed once and was retried", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return answer("Finished after a failed publication");
    }

    return answer("Noted");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();

  let publicId = "";

  restore = await runInDurableObject(owner(), (agent) => {
    const method = agent["publishRemote"];
    const original = method.bind(agent);
    let failing = true;

    agent["publishRemote"] = async (childPublicId: string) => {
      publicId = childPublicId;

      if (failing) {
        failing = false;

        throw new Error("the child restarted before its begun mark");
      }

      return original(childPublicId);
    };

    return () => {
      agent["publishRemote"] = method;
    };
  });

  const failed = owner()
    .spawnChild(parent, { content: "Do it once", requestId })
    .catch((error: Error) => error);

  await expect(failed).resolves.toBeInstanceOf(Error);

  restore();
  restore = undefined;

  expect(publicId).not.toBe("");

  expect(await owner().spawnChild(parent, { content: "Do it once", requestId })).toMatchObject({
    id: publicId,
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 20_000 })
    .toBe(true);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(await occurrences(parent, "[Session wait ")).toBe(0);

  release();

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);

  expect(await transcriptOf(owner(), parent)).toContain("Finished after a failed publication");
}, 45_000);

it("publishes a recorded child without a spawn retry when its first turn ends", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return answer("Finished without a retry");
    }

    return answer("Noted");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();

  let publicId = "";

  restore = await runInDurableObject(owner(), (agent) => {
    const method = agent["publishRemote"];
    const original = method.bind(agent);
    let failing = true;

    agent["publishRemote"] = async (childPublicId: string) => {
      publicId = childPublicId;

      if (failing) {
        failing = false;

        throw new Error("the child restarted before its begun mark");
      }

      return original(childPublicId);
    };

    return () => {
      agent["publishRemote"] = method;
    };
  });

  const failed = owner()
    .spawnChild(parent, { content: "Do it once", requestId })
    .catch((error: Error) => error);

  await expect(failed).resolves.toBeInstanceOf(Error);

  restore();
  restore = undefined;

  expect(publicId).not.toBe("");
  expect(await owner().remoteFact(publicId)).toBeUndefined();

  release();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 20_000 })
    .toBe(false);
}, 45_000);

it("resends a stopped push owner did not wake for, and wakes the wait exactly once", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return answer("Finished after a lost wake");
    }

    return answer("Noted");
  });

  const { parent, publicId, home } = await remoteChild();
  const child = env.AGENT.getByName(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(await occurrences(parent, "[Session wait ")).toBe(0);

  let failing = true;

  restore = await runInDurableObject(owner(), (agent) => {
    const original = agent["wakeRemoteTurn"].bind(agent);

    agent["wakeRemoteTurn"] = async (
      childPublicId: string,
      ...rest: [number?, ReadonlyArray<string>?]
    ) => {
      if (failing) {
        failing = false;

        throw new Error("owner restarted between the store and the wake");
      }

      return original(childPublicId, ...rest);
    };

    return () => {
      agent["wakeRemoteTurn"] = original;
    };
  });

  release();

  await expect
    .poll(() => runInDurableObject(child, (agent) => agent["factsWakePending"]?.seq), {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);

  const stopped = await owner().remoteFact(publicId);

  if (stopped === undefined) throw new Error("owner stored no stopped facts");

  const pending = await runInDurableObject(child, (agent) => ({
    seq: agent["factsWakePending"]?.seq,
    retryAt: agent["factsRetryAt"],
  }));

  expect(pending.seq).toBe(stopped.seq);
  expect(pending.retryAt).toBeGreaterThan(0);
  expect(await occurrences(parent, "[Session wait ")).toBe(0);

  await runInDurableObject(child, (agent) => {
    agent["factsRetryAt"] = Date.now() - 1;
  });

  expect(await runDurableObjectAlarm(child)).toBe(true);

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);
  expect(await transcriptOf(owner(), parent)).toContain("Finished after a lost wake");
  expect((await owner().remoteFact(publicId))?.seq).toBe(stopped.seq);
  expect(await runInDurableObject(child, (agent) => agent["factsWakePending"])).toBeUndefined();

  expect(await owner().sessionFacts(stopped)).toMatchObject({ stored: false, woke: true });
  expect(await occurrences(parent, "[Session wait ")).toBe(1);
}, 60_000);

it("does not wake a wait registered after the stop it is replaying", async () => {
  let calls = 0;
  let releaseA!: () => void;
  let releaseB!: () => void;

  const heldA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });

  const heldB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await heldA;

      return answer("Turn A finished");
    }

    if (calls === 2) {
      await heldB;

      return answer("Turn B finished");
    }

    return answer("Noted");
  });

  const { parent, publicId, home } = await remoteChild();
  const child = env.AGENT.getByName(home);

  const state = () =>
    runInDurableObject(owner(), (agent) =>
      agent["remoteSessions"]()
        .status(publicId, 1)
        .then((view) => view.state),
    );

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  const first = await waitForTurn(parent, publicId);

  if (!("id" in first)) throw new Error(`wait refused: ${JSON.stringify(first)}`);

  let failing = true;

  restore = await runInDurableObject(owner(), (agent) => {
    const original = agent["wakeRemoteTurn"].bind(agent);

    agent["wakeRemoteTurn"] = async (
      childPublicId: string,
      ...rest: [number?, ReadonlyArray<string>?]
    ) => {
      if (failing) {
        failing = false;

        throw new Error("owner restarted between the store and the wake");
      }

      return original(childPublicId, ...rest);
    };

    return () => {
      agent["wakeRemoteTurn"] = original;
    };
  });

  releaseA();

  await expect
    .poll(() => runInDurableObject(child, (agent) => agent["factsWakePending"]?.seq), {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);

  await expect
    .poll(() => runInDurableObject(child, (agent) => agent["factsRetryAt"]), { timeout: 20_000 })
    .toBeGreaterThan(0);

  expect(await child.deliver({ requestId: crypto.randomUUID(), content: "Turn B" })).toEqual({
    ok: true,
  });
  await expect.poll(state, { timeout: 10_000 }).toBe("running");

  const second = await waitForTurn(parent, publicId);

  if (!("id" in second)) throw new Error(`wait refused: ${JSON.stringify(second)}`);

  await runInDurableObject(child, (agent) => {
    agent["factsRetryAt"] = Date.now() - 1;
  });

  expect(await runDurableObjectAlarm(child)).toBe(true);

  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await occurrences(parent, "[Session wait ")).toBe(0);
  expect(await runInDurableObject(child, (agent) => agent["factsWakePending"])).toBeUndefined();

  releaseB();

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);
  expect(await transcriptOf(owner(), parent)).toContain("Turn B finished");
}, 60_000);

it("keeps a stop whose push answer is lost, and wakes the wait on the replay", async () => {
  let calls = 0;
  let releaseA!: () => void;
  let releaseB!: () => void;

  const heldA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });

  const heldB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await heldA;

      return answer("Turn A finished");
    }

    if (calls === 2) {
      await heldB;

      return answer("Turn B finished");
    }

    return answer("Noted");
  });

  const { parent, publicId, home } = await remoteChild();
  const child = env.AGENT.getByName(home);

  const state = () =>
    runInDurableObject(owner(), (agent) =>
      agent["remoteSessions"]()
        .status(publicId, 1)
        .then((view) => view.state),
    );

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  let failing = true;

  const restoreOwner = await runInDurableObject(owner(), (agent) => {
    const original = agent["wakeRemoteTurn"].bind(agent);

    agent["wakeRemoteTurn"] = async (
      childPublicId: string,
      ...rest: [number?, ReadonlyArray<string>?]
    ) => {
      if (failing) {
        failing = false;

        throw new Error("owner restarted between the store and the wake");
      }

      return original(childPublicId, ...rest);
    };

    return () => {
      agent["wakeRemoteTurn"] = original;
    };
  });

  let dropped = 0;

  const restoreChild = await runInDurableObject(child, (agent) => {
    const original = agent["sendRemoteFacts"].bind(agent);

    agent["sendRemoteFacts"] = async (facts: Parameters<typeof original>[0]) => {
      if (!facts.running && dropped === 0) {
        dropped += 1;

        void original(facts).catch(() => undefined);

        throw new Error("the answer was lost after owner stored the facts");
      }

      return original(facts);
    };

    return () => {
      agent["sendRemoteFacts"] = original;
    };
  });

  restore = () => {
    restoreOwner();
    restoreChild();
  };

  releaseA();

  await expect.poll(() => dropped, { timeout: 20_000 }).toBe(1);

  const pending = await runInDurableObject(child, (agent) => agent["factsWakePending"]);

  expect(pending?.running).toBe(false);
  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.seq, { timeout: 10_000 })
    .toBe(pending?.seq);

  expect(await child.deliver({ requestId: crypto.randomUUID(), content: "Turn B" })).toEqual({
    ok: true,
  });
  await expect.poll(state, { timeout: 10_000 }).toBe("running");

  await runInDurableObject(child, (agent) => {
    agent["factsRetryAt"] = Date.now() - 1;
  });

  expect(await runDurableObjectAlarm(child)).toBe(true);

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);
  expect(await transcriptOf(owner(), parent)).toContain("Turn A finished");
  expect(await runInDurableObject(child, (agent) => agent["factsWakePending"])).toBeUndefined();

  releaseB();
}, 60_000);

it("wakes a wait registered on a remote child that is already idle, at once", async () => {
  mockFetch(async () => answer("Nothing left to do"));

  const { parent, publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.now).toContain("right away");

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 20_000 }).toBe(1);

  expect(await transcriptOf(owner(), parent)).toContain("Nothing left to do");
}, 40_000);

it("wakes a remote child's wait after owner is evicted, from the child's next push", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return answer("Finished after a restart");
    }

    return answer("Noted");
  });

  const { parent, publicId, home } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(parent, publicId);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await abortAllDurableObjects();
  release();

  expect(await runDurableObjectAlarm(env.AGENT.getByName(home))).toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  await expect.poll(() => occurrences(parent, "[Session wait "), { timeout: 30_000 }).toBe(1);

  expect(await transcriptOf(owner(), parent)).toContain(publicId);
  expect(await stored(home, "session-home:adopted")).toBeDefined();
}, 60_000);

it("tells a remote child's parent its run failed once, however often the notice is retried", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) {
      await holding;

      return refused();
    }

    return answer("Noted");
  });

  const { parent, publicId, home } = await remoteChild();
  const child = env.AGENT.getByName(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  let failing = true;
  let rejected = 0;

  restore = await runInDurableObject(child, (agent) => {
    const original = agent["sendRunFailed"].bind(agent);

    agent["sendRunFailed"] = async (input: Parameters<typeof original>[0]) => {
      if (failing) {
        rejected += 1;

        return { ok: false, retry: true };
      }

      return original(input);
    };

    return () => {
      agent["sendRunFailed"] = original;
    };
  });

  release();

  await expect.poll(() => rejected, { timeout: 20_000 }).toBe(1);

  const queued = await runInDurableObject(child, (agent) => ({
    pending: [...agent["failedRuns"].keys()],
    retryAt: agent["failedRetryAt"],
  }));

  expect(queued.pending).toHaveLength(1);
  expect(queued.retryAt).toBeGreaterThan(0);
  expect(await occurrences(parent, `[Worker report ${publicId}: failed]`)).toBe(0);

  failing = false;
  expect(await runDurableObjectAlarm(child)).toBe(true);

  await expect
    .poll(() => occurrences(parent, `[Worker report ${publicId}: failed]`), { timeout: 20_000 })
    .toBe(1);

  const [runKey] = await runInDurableObject(child, async (agent) => {
    const page = await agent["ctx"].storage.list({ prefix: "session-failed:" });

    return [...page.keys()].map((key) => key.slice("session-failed:".length));
  });

  expect(runKey).toBeDefined();

  const again = await owner().childRunFailed({
    childPublicId: publicId,
    runKey: runKey ?? "",
    error: "Incorrect API key provided",
  });

  expect(again.ok).toBe(true);
  expect(await occurrences(parent, `[Worker report ${publicId}: failed]`)).toBe(1);

  const transcript = await transcriptOf(owner(), parent);

  expect(transcript).toContain("ended in error without reporting back");
  expect(transcript).toContain("Incorrect API key provided");

  const view = await runInDurableObject(owner(), (agent) =>
    agent["remoteSessions"]().status(publicId, 5),
  );

  expect(view.stopped).toBe("error");
  expect(view.errorMessage).toContain("Incorrect API key");
  expect(view.title).toContain("Do the thing");
}, 60_000);

it("reads past a first page of answered notices, so none of them can hide a pending one", async () => {
  mockFetch(async () => answer("Noted"));

  const { parent, publicId, home } = await remoteChild("Say something");
  const child = env.AGENT.getByName(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  await runInDurableObject(child, async (_, state) => {
    const answered = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `session-failed:${String(index).padStart(3, "0")}`,
        { error: "An older failure", at: 1, answeredAt: 2 },
      ]),
    );

    await state.storage.put({
      ...answered,
      "session-failed:zzz-pending": { error: "Seeded failure after a restart", at: 3 },
    });
  });

  await abortAllDurableObjects();

  await env.AGENT.getByName(home).status(1);

  await expect
    .poll(() => occurrences(parent, `[Worker report ${publicId}: failed]`), { timeout: 20_000 })
    .toBe(1);

  expect(await transcriptOf(owner(), parent)).toContain("Seeded failure after a restart");
}, 60_000);

it("with the setting off, a local child's failed run still tells its parent, and nothing is queued", async () => {
  let calls = 0;

  mockFetch(async () => {
    calls += 1;

    return calls === 1 ? refused() : answer("Noted");
  });

  const parent = await createSession();
  const spawned = await spawnChild(parent, "A local child");

  expect(await owner().sessionObjects()).toEqual({ enabled: false });
  expect(await owner().hasHomes()).toBe(false);

  await expect
    .poll(async () => occurrences(parent, `[Worker report ${spawned.id}: failed]`), {
      timeout: 20_000,
    })
    .toBe(1);

  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toEqual([]);
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);
  expect((await keys("owner")).filter((key) => key.startsWith("session-failed:"))).toEqual([]);

  expect(isLocalConversationId(spawned.id)).toBe(true);
}, 40_000);

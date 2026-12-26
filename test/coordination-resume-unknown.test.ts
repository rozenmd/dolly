import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Children } from "../src/coordination";
import { InstructionContext } from "../src/instruction-context";
import { INITIAL_TASK, RecentTaskDeliveries } from "../src/task-state";
import * as taskState from "../src/task-state";

const owner = () => env.AGENT.getByName("owner");
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer() {
  const item = {
    type: "message",
    id: "msg_unknown_task",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Done", annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_unknown_task", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_unknown_task",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  );
}

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    }),
  );
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it.each([
  [false, "missing"],
  [true, "missing"],
  [false, "lookup-failed"],
  [true, "lookup-failed"],
] as const)(
  "files failure against the sender task or spawn fallback (homed=%s, sender=%s)",
  async (homed, failure) => {
    await owner().setSessionObjects(homed);
    let started = false;
    let release!: () => void;

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockFetch(async (_, init) => {
      const request = await new Response(init?.body).text();

      if (request.includes("FAIL_UNKNOWN_TASK")) {
        started = true;
        await held;

        return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        });
      }

      return answer();
    });

    try {
      const root = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
      const { id: parent } = await root.json<{ id: string }>();

      const conversation = await runInDurableObject(owner(), (_, state) =>
        state.storage.get<ConversationId>(`session:${parent}`),
      );

      if (conversation === undefined) throw new Error("missing parent");

      const setTask = (task: string | undefined) =>
        runInDurableObject(owner(), (agent) =>
          agent["harness"].commit(async (tx) => {
            const context = await tx.doc(InstructionContext, conversation);
            context.taskId = task;
          }, BACKGROUND_CONTEXT),
        );

      await setTask("spawn-task");

      const created = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "Worker", requestId: crypto.randomUUID() }),
      });

      expect(created.status).toBe(202);
      const { id: child } = await created.json<{ id: string }>();

      const snapshot = () =>
        runInDurableObject(owner(), (agent) =>
          agent["harness"].snapshot(Children, conversation, BACKGROUND_CONTEXT),
        );

      expect(
        Object.values((await snapshot())?.children ?? {}).find(
          (entry) => String(entry.id) === child,
        )?.task,
      ).toBe("spawn-task");
      await expect
        .poll(
          async () => {
            const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
              headers,
            });

            const result = await response.json<{ children: { id: string; state: string }[] }>();

            return result.children.find((entry) => entry.id === child)?.state;
          },
          { timeout: 10_000 },
        )
        .toBe("idle");

      await setTask(failure === "missing" ? undefined : "unrelated-task");

      const lookup =
        failure === "lookup-failed"
          ? vi
              .spyOn(taskState, "activeTask")
              .mockRejectedValueOnce(new Error("sender task lookup failed"))
          : undefined;

      const sent = await runInDurableObject(owner(), (agent) =>
        Effect.runPromise(
          agent["coordination"].send(conversation, {
            id: child,
            message: "FAIL_UNKNOWN_TASK",
            deliveryId: "unknown-sender-task",
          }),
        ),
      );

      if (lookup) {
        expect(lookup).toHaveBeenCalled();
        lookup.mockRestore();
      }

      expect(sent.ok).toBe(true);
      await expect.poll(() => started, { timeout: 10_000 }).toBe(true);
      await setTask("unrelated-task");
      release();

      const late = () =>
        runInDurableObject(
          owner(),
          async (agent) =>
            (
              await agent["harness"].snapshot(
                RecentTaskDeliveries,
                conversation,
                BACKGROUND_CONTEXT,
              )
            )?.late ?? [],
        );

      await expect
        .poll(
          async () =>
            (await late()).filter(
              (entry) => entry.sourceId === child && entry.outcome === "failed",
            ),
          { timeout: 10_000 },
        )
        .toHaveLength(1);
      expect(
        (await late()).find((entry) => entry.sourceId === child && entry.outcome === "failed")
          ?.task,
      ).toBe(failure === "missing" ? INITIAL_TASK : "spawn-task");
    } finally {
      release();
    }
  },
  45_000,
);

import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
const report = "Worker's initial report";
let roots: string[] = [];

type StreamItem =
  | {
      type: "message";
      id: string;
      role: string;
      status: string;
      content: { type: string; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function stream(item: StreamItem) {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function answer() {
  return stream({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Finished", annotations: [] }],
  });
}

function reportCall(parent: string) {
  return stream({
    type: "function_call",
    id: "fc_report",
    call_id: "call_report",
    name: "send_to_session",
    arguments: JSON.stringify({ id: parent, message: report }),
  });
}

function call(path: string, method = "GET", body?: Record<string, string | boolean>) {
  return SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    ...(body && { body: JSON.stringify(body) }),
  });
}

beforeEach(async () => {
  await resetStorage();
  await signIn();
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 24 * 3_600_000,
    });
  });
});

afterEach(async () => {
  for (const id of roots) await call(`/sessions/${id}/abort`, "POST");
  await abortAllDurableObjects();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["legacy", "homed"] as const)(
  "notifies the parent when a previously reporting worker fails hours later (%s)",
  async (hosting) => {
    await env.AGENT.getByName("owner").setSessionObjects(hosting === "homed");
    const created = await call("/sessions", "POST", { model: "gpt-6-luna" });
    expect(created.status).toBe(201);
    const { id: parent } = await created.json<{ id: string }>();
    roots.push(parent);

    const parentConversation = await runInDurableObject(
      env.AGENT.getByName("owner"),
      async (_, state) => String((await state.storage.get<string>(`session:${parent}`)) ?? parent),
    );

    expect(
      (
        await call(`/sessions/${parent}/settings`, "PUT", {
          workerModel: "gpt-6-luna",
          workerAutoFallback: false,
        })
      ).status,
    ).toBe(200);

    const failures: { model: string; status: number }[] = [];
    mockFetch(async (_, init) => {
      const text = await new Response(init?.body).text();

      const body = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
      )(text);

      if (text.includes("Later worker resume")) {
        const status = 402;
        failures.push({ model: body.model, status });

        return Response.json({ error: { message: `Provider failure ${status}` } }, { status });
      }

      if (text.includes("Initial worker task") && !text.includes("call_report"))
        return reportCall(parentConversation);

      return answer();
    });

    const spawned = await call(`/sessions/${parent}/children`, "POST", {
      content: "Initial worker task",
      requestId: crypto.randomUUID(),
    });

    expect(spawned.status).toBe(202);
    const { id: child } = await spawned.json<{ id: string }>();

    const state = async () =>
      (await (await call(`/sessions/${parent}/children/${child}`)).json<{ state: string }>()).state;

    const transcript = async () => JSON.stringify(await (await call(`/sessions/${parent}`)).json());

    const failureCount = async () =>
      (await transcript()).split(`Worker task \`${child}\` ended in error without reporting back.`)
        .length - 1;

    await expect.poll(transcript, { timeout: 15_000 }).toContain(report);
    await expect.poll(state, { timeout: 15_000 }).toBe("done");

    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    expect(
      (await call(`/sessions/${parent}/settings`, "PUT", { workerModel: "gpt-6.2-sol" })).status,
    ).toBe(200);
    expect(
      (
        await call(`/sessions/${parent}/children/${child}/messages`, "POST", {
          content: "Later worker resume",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(
        () => failures.some((failure) => failure.status === 402 && failure.model === "gpt-6.2-sol"),
        { timeout: 15_000 },
      )
      .toBe(true);
    await expect.poll(state, { timeout: 15_000 }).toBe("error");
    await expect.poll(failureCount, { timeout: 15_000 }).toBe(1);
  },
  60_000,
);

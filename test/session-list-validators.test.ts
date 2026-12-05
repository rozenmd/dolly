import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { SessionMetadata } from "../src/model-defaults";
import { headers, signIn } from "./session";

beforeEach(signIn);

afterEach(() => vi.restoreAllMocks());

const list = (validator?: string, scope = "active") =>
  SELF.fetch(`https://worker/api/sessions?scope=${scope}`, {
    headers: validator === undefined ? headers : { ...headers, "If-None-Match": validator },
  });

it("matches any scoped strong or weak validator and preserves 304 counts", async () => {
  const first = await list();
  const tag = first.headers.get("ETag")!;

  for (const current of [tag, `W/${tag}`]) {
    const response = await list(`"opaque,tag", "0:active", ${current}, "1:archived"`);
    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");

    for (const header of ["ETag", "X-Dolly-Counts", "X-Dolly-Pinned"])
      expect(response.headers.get(header)).toBe(first.headers.get(header));
  }
});

it("reports one bounded reason per conditional 200 without echoing headers", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const tag = (await list()).headers.get("ETag")!;
  const version = Number(tag.slice(1).split(":")[0]);

  for (const [header, diagnostic] of [
    ["*", { reason: "wildcard" }],
    [tag.replace("active", "archived"), { reason: "wrong_scope" }],
    ['W/"private-opaque-value"', { reason: "malformed" }],
    [tag.slice(1), { reason: "malformed" }],
    [
      `"0:active", W/"${version - 1}:active"`,
      { reason: "etag_mismatch", difference: 1, weak: true },
    ],
    [`"${version + 1}:active"`, { reason: "etag_mismatch", difference: -1, weak: false }],
  ] as const) {
    const response = await list(header);
    expect(response.status).toBe(200);
    expect(log.mock.calls.filter(([event]) => event === "session_list_conditional_200")).toEqual([
      ["session_list_conditional_200", { scope: "active", ...diagnostic }],
    ]);
    log.mockClear();
  }

  expect((await list(tag)).status).toBe(304);
  expect(log).not.toHaveBeenCalledWith("session_list_conditional_200", expect.anything());
});

it("rebuilds only the requested scope after restart before returning a bodyless 304", async () => {
  const first = await list();
  const tag = first.headers.get("ETag")!;
  await abortAllDurableObjects();
  let builds = 0;
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["buildSessions"].bind(agent);
    agent["buildSessions"] = async (...args) => {
      builds++;

      return original(...args);
    };
  });
  const cold = await list(tag);
  expect(cold.status).toBe(304);
  expect(cold.headers.get("ETag")).toBe(tag);
  expect(await cold.text()).toBe("");
  expect(builds).toBe(1);

  // The verified active scope cannot vouch for an unproven archived baseline.
  const log = vi.spyOn(console, "info").mockImplementation(() => {});

  const missing = await SELF.fetch("https://worker/api/sessions?scope=archived", {
    headers: { ...headers, "If-None-Match": tag.replace("active", "archived") },
  });

  expect(missing.status).toBe(200);
  expect(log).toHaveBeenCalledWith("session_list_conditional_200", {
    reason: "no_baseline",
    scope: "archived",
  });
  expect(missing.headers.get("ETag")).not.toBe(tag.replace("active", "archived"));
});

it.each(["active", "pinned"])(
  "requires the exact rows and counts after eviction (%s)",
  async (scope) => {
    const owner = env.AGENT.getByName("owner");

    const id = await runInDurableObject(owner, async (agent) => {
      const conversation = await agent["harness"].createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      await agent["harness"].commit(async (tx) => {
        await tx.appendEntry(conversation.id, {
          kind: "pi.input",
          model: [{ role: "user", content: "An existing session", timestamp: 1 }],
        });
      }, BACKGROUND_CONTEXT);

      return String(conversation.id);
    });

    const first = await list(undefined, scope);
    const tag = first.headers.get("ETag")!;
    await runInDurableObject(owner, async (_, state) => {
      expect(state.storage.kv.get(`session-list-proof:${scope}`)).toEqual({
        version: Number(tag.slice(1).split(":")[0]),
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });

      // Bypass the writer. The active case changes only row text; pinned's body remains [] while
      // its counts change. Neither difference is allowed to hide behind an unchanged generation.
      if (scope === "pinned") await state.storage.put("sessions-expires-at", Date.now() - 1);

      const key = `session-meta:${id}`;
      const meta = await state.storage.get<SessionMetadata>(key);
      await state.storage.put(key, {
        ...meta,
        ...(scope === "active" ? { title: "A different title" } : { archived: true }),
      });
    });
    await abortAllDurableObjects();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const cold = await list(tag, scope);
    expect(cold.status).toBe(200);
    expect(cold.headers.get("ETag")).not.toBe(tag);

    if (scope === "pinned") {
      expect(await cold.text()).toBe(await first.text());
      expect(cold.headers.get("X-Dolly-Counts")).not.toBe(first.headers.get("X-Dolly-Counts"));
    } else {
      expect(await cold.text()).not.toBe(await first.text());
      expect(cold.headers.get("X-Dolly-Counts")).toBe(first.headers.get("X-Dolly-Counts"));
    }

    expect(log).toHaveBeenCalledWith("session_list_conditional_200", {
      reason: scope === "pinned" ? "expired" : "drift",
      scope,
    });
  },
);

it("reports a generation race without caching a digest for the raced build", async () => {
  const first = await list();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["buildSessions"].bind(agent);
    agent["buildSessions"] = async (...args) => {
      const rows = await original(...args);
      agent["buildSessions"] = original;
      agent["sessionsChanged"]();

      return rows;
    };
  });
  const raced = await list(first.headers.get("ETag")!);
  expect(raced.status).toBe(200);
  expect(raced.headers.get("ETag")).toBe(first.headers.get("ETag"));
  expect(log).toHaveBeenCalledWith("session_list_conditional_200", {
    reason: "race",
    scope: "active",
  });
});

it("rotates an identical scope's proof once when its generation advances", async () => {
  const owner = env.AGENT.getByName("owner");
  const first = await list();
  const key = "session-list-proof:active";

  const previous = await runInDurableObject(owner, async (agent, state) => {
    agent["sessionsChanged"]();

    return state.storage.kv.get<{ version: number; digest: string }>(key)!;
  });

  await abortAllDurableObjects();
  const refreshed = await list(first.headers.get("ETag")!);
  expect(refreshed.status).toBe(200);
  expect(await refreshed.text()).toBe(await first.text());
  const tag = refreshed.headers.get("ETag")!;
  expect(tag).not.toBe(first.headers.get("ETag"));

  for (let wake = 0; wake < 2; wake++) {
    await abortAllDurableObjects();

    const put = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      expect(state.storage.kv.get(key)).toEqual({
        version: Number(tag.slice(1).split(":")[0]),
        digest: previous.digest,
      });

      return vi.spyOn(state.storage.kv, "put");
    });

    expect((await list(tag)).status).toBe(304);
    expect(put).not.toHaveBeenCalled();
    put.mockRestore();
  }
});

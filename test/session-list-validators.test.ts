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

  const event = "session_list_conditional_200";

  for (const [header, diagnostic] of [
    [
      '"0:active"',
      { reason: "etag_mismatch", difference: version, weak: false, clientVersionZero: true },
    ],
    ["*", { reason: "wildcard" }],
    [tag.replace("active", "archived"), { reason: "wrong_scope" }],
    ['W/"private-opaque-value"', { reason: "malformed" }],
    [tag.slice(1), { reason: "malformed" }],
    [
      `"0:active", W/"${version - 1}:active"`,
      { reason: "etag_mismatch", difference: 1, weak: true, clientVersionZero: false },
    ],
    [
      `"${version + 1}:active"`,
      { reason: "etag_mismatch", difference: -1, weak: false, clientVersionZero: false },
    ],
  ] as const) {
    const response = await list(header);
    expect(response.status).toBe(200);
    expect(log.mock.calls).toEqual([
      [
        {
          event,
          message: event,
          scope: "active",
          bumpCause: "restart",
          versionAgeMs: expect.any(Number),
          ...diagnostic,
        },
      ],
    ]);
    log.mockClear();
  }

  expect((await list(tag)).status).toBe(304);
  expect(log).not.toHaveBeenCalled();
});

it("keeps a readiness-expired warm list on the bounded stored path", async () => {
  const owner = env.AGENT.getByName("owner");

  const setting = await runInDurableObject(owner, async (agent) => {
    const previous = agent["env"].DOLLY_TEST;

    agent["env"].DOLLY_TEST = "0";

    return previous;
  });

  try {
    const first = await list(undefined, "all");
    const tag = first.headers.get("ETag")!;

    await runInDurableObject(owner, async (agent, state) => {
      const held = agent["sessionsCache"].get("all");

      if (!held) throw new Error("the warm list cache was not built");

      held.expiresAt = Date.now() - 1;
      state.storage.sql.exec("UPDATE session_list SET ready_expires = ?", Date.now() - 1);
    });

    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const second = await list(tag, "all");

    // The stored refresh proves the same rows; a 304 after that refresh is valid. What matters
    // is that the due request did not take the full live path.
    expect([200, 304]).toContain(second.status);

    const page = log.mock.calls.find(([message]) => message === "session_list_page")?.[1];

    expect(page).toMatchObject({ event: "session_list_page", scope: "all", path: "stored" });
    expect(
      log.mock.calls.some(
        ([message, entry]) =>
          message === "session_list_serve" && entry?.path === "live_fallback",
      ),
    ).toBe(false);
  } finally {
    await runInDurableObject(owner, async (agent) => {
      agent["env"].DOLLY_TEST = setting;
    });
  }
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
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "session_list_conditional_200",
      reason: "no_baseline",
      scope: "archived",
      bumpCause: "restart",
    }),
  );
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

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "session_list_conditional_200",
        reason: scope === "pinned" ? "expired" : "drift",
        scope,
        bumpCause: "read_drift",
      }),
    );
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
      agent["sessionsChanged"]("writer:metadata");

      return rows;
    };
  });
  const raced = await list(first.headers.get("ETag")!);
  expect(raced.status).toBe(200);
  expect(raced.headers.get("ETag")).toBe(first.headers.get("ETag"));
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "session_list_conditional_200",
      reason: "race",
      scope: "active",
      bumpCause: "writer:metadata",
    }),
  );
});

it("rotates an identical scope's proof once when its generation advances", async () => {
  const owner = env.AGENT.getByName("owner");
  const first = await list();
  const key = "session-list-proof:active";

  const previous = await runInDurableObject(owner, async (agent, state) => {
    agent["sessionsChanged"]("writer:metadata");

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

it("retains the writer's cause and wall-clock age across hibernation", async () => {
  const owner = env.AGENT.getByName("owner");

  const id = await runInDurableObject(owner, async (agent) => {
    const c = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    return String(c.id);
  });

  const original = (await list()).headers.get("ETag")!;
  const before = Number(original.slice(1).split(":")[0]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(before + 2734);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  await runInDurableObject(owner, (agent) => agent.updateSession(id, { archived: true }));
  clock.mockReturnValue(before + 2771);
  const current = await list(original);
  expect(current.status).toBe(200);

  const fields = {
    event: "session_list_conditional_200",
    reason: "etag_mismatch",
    bumpCause: "writer:archive",
    versionAgeMs: 37,
    clientVersionZero: false,
    difference: 2734,
  };

  expect(log).toHaveBeenCalledWith(expect.objectContaining(fields));
  await abortAllDurableObjects();
  clock.mockReturnValue(before + 2814);
  log.mockClear();
  const cold = await list(original);
  expect(cold.status).toBe(200);
  expect(cold.headers.get("ETag")).toBe(current.headers.get("ETag"));
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ ...fields, versionAgeMs: 80 }));
});

it("never attributes a legacy writer to an unpaired record left by another generation", async () => {
  const tag = (await list()).headers.get("ETag")!;
  const version = Number(tag.slice(1).split(":")[0]);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("sessions-version-bump", {
      at: Date.now(),
      version: version - 1,
      cause: "writer:archive",
    });
  });
  await abortAllDurableObjects();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const miss = await list('"0:active"');
  expect(miss.status).toBe(200);
  expect(miss.headers.get("ETag")).toBe(tag);
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({ bumpCause: "legacy", difference: version, clientVersionZero: true }),
  );
});

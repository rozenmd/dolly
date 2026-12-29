import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ConversationWorkspace, selectRepository, workspaceConfig } from "../src/workspace";
import type { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );
});

afterEach(() => vi.restoreAllMocks());

const create = (body: { workspace?: { repository: string; ref: string }; workspaceId?: string }) =>
  SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

async function list() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(response.status).toBe(200);

  return response.json<SavedSession[]>();
}

function selection(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

    if (!conversationId) throw new Error("Session missing");

    const doc = await agent["harness"].snapshot(
      ConversationWorkspace,
      conversationId,
      BACKGROUND_CONTEXT,
    );

    return { conversationId: String(conversationId), config: doc?.config };
  });
}

it("starts each new session in a new workspace and lets later sessions join it", async () => {
  const first = await create({ workspace: { repository: "octocat/project", ref: "main" } });
  expect(first.status).toBe(201);
  const a = await first.json<{ id: string; workspaceId: string }>();
  expect(a.workspaceId).toMatch(/^[0-9a-f-]{36}$/);
  expect(a.workspaceId).not.toBe(a.id);

  const second = await create({ workspaceId: a.workspaceId });
  expect(second.status).toBe(201);
  const b = await second.json<{ id: string; workspaceId: string }>();
  expect(b.workspaceId).toBe(a.workspaceId);
  const joined = await selection(b.id);
  expect(joined.config).toMatchObject({
    repository: "octocat/project",
    ref: "main",
    branch: `dolly/session-${joined.conversationId}`,
  });

  const other = await (await create({})).json<{ id: string; workspaceId: string }>();
  expect(other.workspaceId).not.toBe(a.workspaceId);

  const sessions = await list();
  const byId = new Map(sessions.map((session) => [session.id, session]));
  expect(byId.get(a.id)?.workspaceId).toBe(a.workspaceId);
  expect(byId.get(b.id)?.workspaceId).toBe(a.workspaceId);
  expect(byId.get(other.id)?.workspaceId).toBe(other.workspaceId);
  expect(byId.get(a.id)?.createdAt).toEqual(expect.any(Number));

  const spawned = await SELF.fetch(`https://worker/api/sessions/${a.id}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Investigate the flaky test", requestId: crypto.randomUUID() }),
  });

  expect(spawned.status).toBe(202);
  const child = await spawned.json<{ id: string }>();
  const listed = (await list()).find((session) => session.id === child.id);
  expect(listed).toMatchObject({ parentId: a.id, workspaceId: a.workspaceId });

  for (const workspaceId of [child.id, "missing"]) {
    const refused = await create({ workspaceId });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "Workspace not found" });
  }
});

it("activates an attached checkout by its configured base or working branch, but not by another ref", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const harness = agent["harness"];

    const { id } = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const primary = "octocat/project";
    const secondary = "octocat/secondary";
    const snapshot = () => harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT);

    const select = (action: "checkout" | "attach", repository: string, ref?: string) =>
      harness.commit(async (tx) => {
        const state = await tx.doc(ConversationWorkspace, id);
        selectRepository(state, { action, repository, ref }, String(id));
      }, BACKGROUND_CONTEXT);

    await select("checkout", primary, "main");
    await select("attach", secondary, "develop");
    await select("checkout", primary);
    const original = await snapshot();
    const branch = `dolly/session-${id}`;
    expect(original).toMatchObject({
      activeRepository: primary,
      config: { repository: primary, ref: "main", branch },
      attached: [{ repository: secondary, ref: "develop", branch }],
    });

    for (const ref of ["develop", branch]) {
      await select("attach", secondary, ref);
      expect(await snapshot()).toEqual({ ...original, activeRepository: secondary });
      await select("checkout", primary);
      expect(await snapshot()).toEqual(original);
    }

    let refusal: string | undefined;

    try {
      await select("attach", secondary, "main");
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refusal = error.message;
    }

    expect(refusal).toContain('Configured base ref: "develop"');
    expect(refusal).toContain(`configured working branch: "${branch}"`);
    expect(refusal).toContain("checkout/attach without ref or with either configured name");
    expect(refusal).toContain("not switch, resolve or verify HEAD or refresh a remote branch");
    expect(refusal).toContain("git rev-parse HEAD");
    expect(refusal).toContain("git fetch origin <full sha>");
    expect(refusal).toContain("git fetch origin refs/pull/<N>/head");
    expect(refusal).toContain("git rev-parse 'FETCH_HEAD^{commit}'");
    expect(refusal).toContain("git show <sha>:<path>");
    expect(refusal).toContain("git diff <base sha>...<sha> if a merge base is available");
    expect(refusal).toContain("To test trusted code, use git worktree add --detach <path> <sha>");
    expect(refusal).toContain("fresh sibling path outside the checkout");
    expect(refusal).toContain("Install dependencies there from scratch");
    expect(refusal).toContain("never symlink or copy node_modules");
    expect(refusal).toContain("git worktree remove <path>");
    expect(await snapshot()).toEqual(original);
  });
});

it("treats a session from before workspaces as a workspace keyed by its own ID", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];

    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await state.storage.put("session:legacy-id", conversation.id);
    await harness.commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, conversation.id);
      workspace.config = workspaceConfig(
        { repository: "octocat/legacy", ref: "trunk" },
        String(conversation.id),
      );
      await tx.appendEntry(conversation.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Old work", timestamp: 100 }],
      });
    }, BACKGROUND_CONTEXT);
  });

  expect((await list()).find((session) => session.id === "legacy-id")?.workspaceId).toBe(
    "legacy-id",
  );

  const joined = await create({ workspaceId: "legacy-id" });
  expect(joined.status).toBe(201);
  const session = await joined.json<{ id: string; workspaceId: string }>();
  expect(session.workspaceId).toBe("legacy-id");
  expect((await selection(session.id)).config).toMatchObject({
    repository: "octocat/legacy",
    ref: "trunk",
  });
});

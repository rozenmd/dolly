import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi, beforeEach } from "vite-plus/test";
import { DIRECTORY, Projects, projectObjectName } from "../src/projects";
import { issuesOtherProjectRefusal } from "../src/issues-tool";
import { transferBeforeProjectWrite } from "./project-owner-gate";
import { mintPublicId } from "../src/session-id";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { Home, prepare, scripted } from "./parity";
import "./meta";

/**
 * `spawn_task` may name an issue, and the spawn links the new session to it. The link is metadata
 * on a task that already exists: a wrong key, the tracker being off, a read-only session or an old
 * directory all answer `linked: false` in the tool result and never lose the child. Only a spawn
 * that names an issue pays a tracker call.
 */

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName(DIRECTORY);

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

async function newProject(code: string, ownerSession?: string) {
  await directory().createProject(Date.now(), {
    code,
    title: `${code} work`,
    requestId: uuid(),
    ...(ownerSession !== undefined && { ownerSession }),
  });
}

async function newIssue(code: string, title: string) {
  return (
    await projectObject(code).createIssue(Date.now(), {
      title,
      author: "owner",
      requestId: uuid(),
    })
  ).issue;
}

/** One spawn call with an issue, and the tool result the model saw. */
async function spawnWithIssue(home: Home, issue: string | undefined) {
  // A unique final answer: a repeated one would satisfy `settled` from an earlier spawn's answer
  // before this model round had run.
  const answer = `Spawned ${crypto.randomUUID()}`;

  home.script(
    scripted([
      {
        call: {
          name: "spawn_task",
          arguments: () => ({
            prompt: "Do the thing",
            ...(issue !== undefined && { issue }),
          }),
        },
      },
      { say: answer },
    ]),
  );

  await home.prompt(issue === undefined ? "Spawn it" : `Spawn ${issue}`, { answer });

  const result = (await home.toolResults()).filter((entry) => entry.tool === "spawn_task").at(-1);

  if (result === undefined) throw new Error("the model saw no spawn_task result");

  return {
    isError: result.isError,
    text: result.text,
    child: /Spawned task `([^`]+)`/.exec(result.text)?.[1],
  };
}

/** Call the spawn-link path directly; no child, model round or tool text is needed for a refusal. */
function linkIssue(home: Home, issue: string) {
  return runInDurableObject(home.stub, (agent) =>
    agent["linkSpawnIssue"]({
      // SAFETY: `localId` is the conversation id the object hosting this session adopted.
      parent: Number(home.localId) as ConversationId,
      issue,
      child: mintPublicId(),
      requestId: uuid(),
    }),
  );
}

async function readOnly(home: Home) {
  await runInDurableObject(home.stub, async (agent) => {
    await agent["harness"].commit(async (tx) => {
      // SAFETY: `localId` is the conversation id the object hosting this session adopted.
      const id = Number(home.localId) as ConversationId;
      const state = await tx.doc(ConversationWorkspace, id);

      state.config = workspaceConfig({ repository: "rozenmd/dolly" }, String(id), {
        readOnly: true,
      });
    }, BACKGROUND_CONTEXT);
  });
}

beforeEach(async () => {
  await prepare("owner");
});

it("links a spawned session to the issue its spawn names", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject("ACME", home.publicId);

    const issue = await newIssue("ACME", "Spawn from here");
    const read = vi.spyOn(Projects.prototype, "getIssue");
    const announced = vi.spyOn(Projects.prototype, "announceProjects");
    const spawned = await spawnWithIssue(home, "ACME-1");

    expect(read).toHaveBeenCalledTimes(1);
    expect(spawned.isError).toBe(false);
    expect(spawned.child).toBeTruthy();
    expect(spawned.text).toContain("is linked to this session");
    await expect
      .poll(() => announced.mock.calls.some((call) => call[0]?.codes?.includes("ACME")))
      .toBe(true);

    await expect(projectObject("ACME").getIssue({ number: issue.number })).resolves.toMatchObject({
      issue: { number: 1, sessionId: spawned.child },
    });

    // The write claim is the same one the issues tool makes: one member row, via ownership.
    const members = await runInDurableObject(directory(), (_instance, state) =>
      state.storage.sql
        .exec<{ public_id: string; project: string; via: string }>(
          "SELECT public_id, project, via FROM member",
        )
        .toArray(),
    );

    expect(members).toEqual([{ public_id: home.publicId, project: "ACME", via: "owner" }]);

    // A spawn that names no issue costs no tracker call at all.
    const access = vi.spyOn(Projects.prototype, "issuesAccess");
    const plain = await spawnWithIssue(home, undefined);

    expect(plain.isError).toBe(false);
    expect(plain.text).not.toContain("Issue:");
    expect(access).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("keeps the spawned child but refuses its link when ownership moves before authorization", async () => {
  const home = new Home("owner");

  home.script(scripted([{ say: "Ready" }]));
  await home.startWeb("Ready?", { answer: "Ready" });
  await directory().setSettings({ enabled: true });
  await newProject("ACME", home.publicId);
  await newIssue("ACME", "Keep this unlinked");

  const access = transferBeforeProjectWrite("ACME", mintPublicId());
  const spawned = await spawnWithIssue(home, "ACME-1");

  expect(access.mock.calls.map(([call]) => call.write)).toEqual([false, true]);
  access.mockRestore();

  expect(spawned.isError).toBe(false);
  expect(spawned.child).toBeTruthy();
  expect(spawned.text).toContain("was not linked");
  expect(spawned.text).toContain(issuesOtherProjectRefusal("GEN"));
  expect(await projectObject("ACME").getIssue({ number: 1 })).toMatchObject({
    issue: { sessionId: null },
  });
});

it("redacts a spawn link's project mismatch reason", async () => {
  const home = new Home("owner");
  const secret = "ABCDEF";

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject(secret, home.publicId);
    await newProject("OTHER");

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
      agent["redaction"]?.invalidate();
    });

    const spawned = await spawnWithIssue(home, "OTHER-1");

    expect(spawned.isError).toBe(false);
    expect(spawned.text).toContain("was not linked");
    expect(spawned.text).not.toContain(secret);
    expect(spawned.text).toContain("[redacted]");
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 30_000);

it("redacts a spawn link's unknown-project reason", async () => {
  const home = new Home("owner");
  const secret = "ABCDEF";

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject("OTHER", home.publicId);

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
      agent["redaction"]?.invalidate();
    });

    const linked = await linkIssue(home, `${secret}-1`);

    expect(linked.linked).toBe(false);
    expect(linked.reason).not.toContain(secret);
    expect(linked.reason).toContain("[redacted]");
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("checks the tracker switch before resolving any spawn issue code", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: false });
    await newProject("ACME", home.publicId);
    await newProject("OTHER");
    await directory().archiveProject(Date.now(), { code: "ACME", requestId: uuid() });

    const access = vi.spyOn(Projects.prototype, "issuesAccess");
    const resolve = vi.spyOn(Projects.prototype, "resolve");
    const list = vi.spyOn(Projects.prototype, "listProjects");
    const read = vi.spyOn(Projects.prototype, "getIssue");

    const unknown = await linkIssue(home, "NOPE-1");
    const archived = await linkIssue(home, "ACME-1");
    const active = await linkIssue(home, "OTHER-1");

    for (const linked of [unknown, archived, active]) {
      expect(linked.linked).toBe(false);
      expect(linked.reason).toBe("The issue tracker is off.");
    }

    expect(access).toHaveBeenCalledTimes(3);
    expect(resolve).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 30_000);

it("lets the chief link an issue in another project", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject("ACME", home.publicId);
    await newProject("OTHER");

    const issue = await newIssue("OTHER", "Link across projects");

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("chief:session", {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      });
    });

    const spawned = await spawnWithIssue(home, "OTHER-1");

    expect(spawned.isError).toBe(false);
    expect(spawned.child).toBeTruthy();
    expect(spawned.text).toContain("is linked to this session");

    await expect(projectObject("OTHER").getIssue({ number: issue.number })).resolves.toMatchObject({
      issue: { number: 1, sessionId: spawned.child },
    });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("keeps the spawn when the issue cannot be linked, and says why", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject("ACME", home.publicId);
    await newIssue("ACME", "Spawn from here");

    const wrong = await spawnWithIssue(home, "OTHER-1");

    expect(wrong.isError).toBe(false);
    expect(wrong.child).toBeTruthy();
    expect(wrong.text).toContain("was not linked");
    await expect(projectObject("ACME").getIssue({ number: 1 })).resolves.toMatchObject({
      issue: { sessionId: null },
    });

    await directory().setSettings({ enabled: false });

    const off = await spawnWithIssue(home, "ACME-1");

    expect(off.isError).toBe(false);
    expect(off.child).toBeTruthy();
    expect(off.text).toContain("was not linked");
    expect(off.text).toContain("off");

    await directory().setSettings({ enabled: true });
    await readOnly(home);

    const ro = await spawnWithIssue(home, "ACME-1");

    expect(ro.isError).toBe(false);
    expect(ro.child).toBeTruthy();
    expect(ro.text).toContain("was not linked");
    expect(ro.text).toContain("read-only");

    await expect(projectObject("ACME").getIssue({ number: 1 })).resolves.toMatchObject({
      issue: { sessionId: null },
    });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("says an issue number does not exist, rather than the tracker being unavailable", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: true });
    await newProject("ACME", home.publicId);
    await newIssue("ACME", "Spawn from here");

    const missing = await spawnWithIssue(home, "ACME-99");

    expect(missing.isError).toBe(false);
    expect(missing.child).toBeTruthy();
    expect(missing.text).toContain("was not found");
    expect(missing.text).not.toContain("unavailable");
    await expect(projectObject("ACME").getIssue({ number: 1 })).resolves.toMatchObject({
      issue: { sessionId: null },
    });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

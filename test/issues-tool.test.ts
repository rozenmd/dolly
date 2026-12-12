import { env } from "cloudflare:workers";
import { olderProjectCreates } from "./older-project";
import { Agent } from "../src/agent";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { issuesOtherProjectRefusal } from "../src/issues-tool";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { DIRECTORY, Projects, projectObjectName } from "../src/projects";
import { mintPublicId, type PublicSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers } from "./session";
import { forEachHome, Home, prepare, scripted, type ToolArguments } from "./parity";
import "./meta";

/**
 * The `issues` tool through the real paths (agent.ts, src/issues-tool.ts, src/projects.ts): a
 * session's model asks for it, the object hosting the session resolves the session's own identity
 * from its own record, and the tracker's directory resolves the project from that identity.
 *
 * The scenarios cover each actor the membership rule names — a worker whose parent owns a project,
 * an orchestrator that owns its own, a depth-2 worker resolving through the chain, an unbound web
 * session and the chief (GEN by default, or any named project), a GitHub-started session
 * (refused with no tracker call) and a
 * read-only session (reads yes, writes refused) — plus the storage rules that come with them:
 * member rows are written once by a write and never by a read, a secret never reaches a project
 * object, the switch is read once per call and off refuses, and an older directory or an existing
 * conversation is handled without a stack or a missing tool.
 */

/**
 * Every scenario starts from a full reset, but the reset is setup, not the test: it runs here, in
 * the hook's own 10 s budget, so a loaded CI machine cannot spend a test's 5 s budget on storage
 * alone. A scenario whose spawns are hosted by the session's own object says so with `meta.home`;
 * the parity harness prepares each home itself and marks its tests `prepared`.
 */
beforeEach(async (context) => {
  if (context.task.meta.prepared === true) return;

  await prepare(context.task.meta.home === "session-object" ? "session-object" : "owner");
});

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName(DIRECTORY);

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

async function newProject(code: string, ownerSession?: string) {
  return (
    await directory().createProject(Date.now(), {
      code,
      title: `${code} work`,
      requestId: uuid(),
      ...(ownerSession !== undefined && { ownerSession }),
    })
  ).project;
}

/** The directory's member rows: one small row per session that has written through the tool. */
function members() {
  return runInDurableObject(directory(), (_instance, state) =>
    state.storage.sql
      .exec<{ public_id: string; project: string; via: string }>(
        "SELECT public_id, project, via FROM member ORDER BY public_id",
      )
      .toArray(),
  );
}

/** One scripted model round that asks for `issues` with `args`, then answers. */
function issueCall(args: ToolArguments, answer: string) {
  return scripted([{ call: { name: "issues", arguments: () => args } }, { say: answer }]);
}

/** The last `issues` tool result a session's model saw, decoded. */
async function issueResult(home: Home) {
  const results = await home.toolResults();
  const result = results.filter((entry) => entry.tool === "issues").at(-1);

  if (result === undefined) throw new Error("the model saw no issues tool result");

  const text = result.isError
    ? result.text.replace(/^<harness>\n\[error\] /, "").replace(/\n<\/harness>$/, "")
    : result.text;

  return {
    isError: result.isError,
    text,
    // SAFETY: a successful answer is one JSON object (agent.ts stringifies the tracker's answer),
    // and an error is the refusal text above, which this test reads, never parses.
    body: (result.isError ? {} : JSON.parse(text)) as { readonly [key: string]: Schema.Json },
  };
}

forEachHome(
  "a worker's issues tool writes its orchestrator's project with its own identity",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    // The worker's parent is an orchestrator: a worker of each home's orchestrator is the case.
    await home.start("Wait for the project", { answer: "Ready", orchestrator: true });
    await trackerOn();
    await newProject("ACME", home.parent);

    home.script(
      issueCall({ action: "create", title: "From the worker", requestId: uuid() }, "Made"),
    );

    await home.prompt("File it", { answer: "Made" });

    const result = await issueResult(home);
    const rows = await members();
    const issues = (await projectObject("ACME").listIssues({})).issues;
    const stored = issues[0];

    const memberId = rows[0]?.public_id;

    // SAFETY: the create answer's `issue` is the issue record `src/projects.ts` describes.
    const created = result.body.issue as { number: number; title: string; author: string };

    return {
      isError: result.isError,
      project: result.body.project,
      number: created.number,
      title: created.title,
      authorIsSelf: created.author === memberId,
      members: rows.map((row) => ({ project: row.project, via: row.via })),
      stored: issues.map((issue) => ({ number: issue.number, title: issue.title })),
      storedAuthorIsSelf: stored !== undefined && stored.author === memberId,
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({
        isError: false,
        project: "ACME",
        number: 1,
        title: "From the worker",
        authorIsSelf: true,
        members: [{ project: "ACME", via: "parent" }],
        stored: [{ number: 1, title: "From the worker" }],
        storedAuthorIsSelf: true,
      });
    },
  },
);

forEachHome(
  "an orchestrator's issues tool writes the project it owns",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Own the area", { orchestrator: true, answer: "Ready" });
    await trackerOn();
    await newProject("ORCH", home.publicId);

    // Fields the schema does not offer: decoded input is the tool's own record, and nothing a model
    // chooses can name the actor (the stored author is the orchestrator's own id below).
    home.script(
      issueCall(
        {
          action: "create",
          title: "From the orchestrator",
          requestId: uuid(),
          actor: "someone-else",
          author: "someone-else",
          by: "someone-else",
          session: "someone-else",
          parent: "someone-else",
        },
        "Made",
      ),
    );

    await home.prompt("File it", { answer: "Made" });

    const result = await issueResult(home);
    const rows = await members();
    const issues = (await projectObject("ORCH").listIssues({})).issues;

    // SAFETY: the create answer's `issue` is the issue record `src/projects.ts` describes.
    const created = result.body.issue as { number: number; title: string };

    return {
      isError: result.isError,
      project: result.body.project,
      number: created.number,
      title: created.title,
      members: rows.map((row) => ({ project: row.project, via: row.via })),
      stored: issues.map((issue) => ({
        number: issue.number,
        author: issue.author === home.publicId,
      })),
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({
        isError: false,
        project: "ORCH",
        number: 1,
        title: "From the orchestrator",
        members: [{ project: "ORCH", via: "owner" }],
        stored: [{ number: 1, author: true }],
      });
    },
  },
);

forEachHome(
  "a read-only session reads the tracker and is refused a write before any tracker call",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    // The session is read-only from here on, as an `ask` worker or a read-only automation is.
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

    home.script(issueCall({ action: "projects" }, "Listed"));

    await home.prompt("What is there?", { answer: "Listed" });

    const read = await issueResult(home);
    expect(read.isError).toBe(false);

    // A read wrote no member row: only a write claims one.
    expect(await members()).toEqual([]);

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    home.script(
      issueCall({ action: "create", title: "Not allowed", requestId: uuid() }, "Refused"),
    );

    await home.prompt("File it", { answer: "Refused" });

    const refused = await issueResult(home);

    expect(access).not.toHaveBeenCalled();
    expect(await members()).toEqual([]);

    return {
      read: read.body.projects,
      refused: refused.isError,
      refusedText: refused.text,
    };
  },
  {
    baseline: (observation) => {
      expect(observation.refused).toBe(true);
      expect(observation.refusedText).toContain("read-only");
    },
  },
);

it("the chief may write GEN by default and ACME by name", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    // The session is the chief of staff: its record names this conversation.
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(CHIEF_KEY, {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      } satisfies ChiefRecord);
    });

    home.script(
      issueCall({ action: "create", title: "Default GEN", requestId: uuid() }, "Made default"),
    );

    await home.prompt("File it", { answer: "Made default" });

    const fallback = await issueResult(home);

    expect(fallback.isError).toBe(false);
    expect(fallback.body.project).toBe("GEN");

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Named ACME", requestId: uuid() },
        "Made ACME",
      ),
    );

    await home.prompt("File it there", { answer: "Made ACME" });

    const named = await issueResult(home);

    expect(named.isError).toBe(false);
    expect(named.body.project).toBe("ACME");

    expect((await projectObject("GEN").listIssues({})).issues.map((issue) => issue.title)).toEqual([
      "Default GEN",
    ]);
    expect((await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title)).toEqual(
      ["Named ACME"],
    );

    // The chief's named write claims no member row in ACME; its default GEN write did.
    expect(await members()).toEqual([{ public_id: home.publicId, project: "GEN", via: "general" }]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a non-chief naming another project, before any tracker write", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);
    await newProject("OTHER");

    const create = vi.spyOn(Projects.prototype, "createIssue");

    home.script(
      issueCall(
        {
          action: "create",
          project: "OTHER",
          title: "Not mine",
          requestId: uuid(),
          // Fields no schema offers cannot turn this into a chief call.
          actor: "chief",
          author: "chief",
          by: "chief",
        },
        "Refused",
      ),
    );

    await home.prompt("File it elsewhere", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toBe(issuesOtherProjectRefusal("ACME"));
    expect(create).not.toHaveBeenCalled();
    expect((await projectObject("OTHER").listIssues({})).issues).toEqual([]);
    expect(await members()).toEqual([]);

    // Naming the project the session already resolves to is allowed, and is still a write.
    home.script(
      issueCall({ action: "create", project: "ACME", title: "Mine", requestId: uuid() }, "Allowed"),
    );
    await home.prompt("File it at home", { answer: "Allowed" });

    const allowed = await issueResult(home);

    expect(allowed.isError).toBe(false);
    expect(allowed.body.project).toBe("ACME");
    expect((await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title)).toEqual(
      ["Mine"],
    );
    expect(await members()).toEqual([{ public_id: home.publicId, project: "ACME", via: "owner" }]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it(
  "does not treat a worker of the chief as the chief",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));

      await home.start("Wait for the project", { answer: "Ready" });
      await trackerOn();
      await newProject("OTHER");

      await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
        await state.storage.put(CHIEF_KEY, { session: home.parent } satisfies ChiefRecord);
      });

      home.script(
        issueCall(
          { action: "create", project: "OTHER", title: "Not the chief", requestId: uuid() },
          "Refused",
        ),
      );

      await home.prompt("File it elsewhere", { answer: "Refused" });

      const result = await issueResult(home);

      expect(result.isError).toBe(true);
      expect(result.text).toBe(issuesOtherProjectRefusal("GEN"));
      expect((await projectObject("OTHER").listIssues({})).issues).toEqual([]);
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it(
  "a chief in its own object may name a project, but a stale chief answer is never cached",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));

      await home.start("Wait for the project", { answer: "Ready" });
      await trackerOn();
      await newProject("ACME");

      // The conversation-less record is the shape a chief in an object of its own has.
      await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
        await state.storage.put(CHIEF_KEY, { session: home.publicId } satisfies ChiefRecord);
      });

      const origin = vi.spyOn(Agent.prototype, "issuesOrigin");

      home.script(
        issueCall(
          { action: "create", project: "ACME", title: "From the chief object", requestId: uuid() },
          "Made",
        ),
      );

      await home.prompt("File it in ACME", { answer: "Made" });

      const made = await issueResult(home);

      expect(made.isError).toBe(false);
      expect(made.body.project).toBe("ACME");
      expect((await projectObject("ACME").listIssues({})).issues).toHaveLength(1);

      // A chief answer is never cached: the object holds only canRead/id/ancestors for a non-chief.
      expect(
        await runInDurableObject(home.stub, (agent) => agent["issuesActorCache"]),
      ).toBeUndefined();

      // A new chief is created: this session is no longer the chief. The next write is scoped again;
      // a cached `chief: true` would still have let it write ACME.
      const successor = mintPublicId();

      await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
        await state.storage.put(CHIEF_KEY, { session: successor } satisfies ChiefRecord);
      });

      home.script(
        issueCall(
          { action: "create", project: "ACME", title: "After replacement", requestId: uuid() },
          "Refused",
        ),
      );

      await home.prompt("File it after replacement", { answer: "Refused" });

      const refused = await issueResult(home);

      expect(refused.isError).toBe(true);
      expect(refused.text).toBe(issuesOtherProjectRefusal("GEN"));
      expect(origin).toHaveBeenCalledTimes(2);
      expect((await projectObject("ACME").listIssues({})).issues).toHaveLength(1);
      expect(await members()).toEqual([]);
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it("lets a chief created in its own object write another project", async () => {
  try {
    await trackerOn();
    await newProject("ACME");

    const owner = env.AGENT.getByName("owner");

    await owner.setSessionObjects(true, undefined, { chief: true });

    const record = await runInDurableObject(owner, (agent) => agent["ensureChief"]());

    expect(record?.session).toHaveLength(16);
    expect(record?.conversation).toBeUndefined();

    if (record === undefined) throw new Error("the chief was not created");

    const chief = env.AGENT.getByName(`session-${record.session}`);

    const answer = await runInDurableObject(chief, async (agent) => {
      // SAFETY: a session object's adoption record is its own `AdoptedSession` (agent.ts), which
      // names the conversation this object hosts; an undeclared object has none.
      const adopted = agent["adopted"] as { conversation: ConversationId } | undefined;

      if (adopted === undefined) throw new Error("the chief's object has no adoption record");

      return agent["runIssuesTool"](
        {
          action: "create",
          project: "ACME",
          title: "From the real chief object",
          requestId: uuid(),
        },
        adopted.conversation,
      );
    });

    expect(answer).toMatchObject({ project: "ACME" });
    expect((await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title)).toEqual(
      ["From the real chief object"],
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("accepts an older directory's resolve answer without an archive field", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(CHIEF_KEY, {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      } satisfies ChiefRecord);
    });

    // SAFETY: this is the previous build's resolve answer, which predates `archivedAt`; a rolling
    // deploy really answers this shape at runtime, and the new reader must treat it as unknown.
    const oldAnswer = {
      code: "ACME",
      objectName: "project-ACME",
      codeRevision: 0,
    } as Awaited<ReturnType<Projects["resolve"]>>;

    vi.spyOn(Projects.prototype, "resolve").mockResolvedValueOnce(oldAnswer);

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Skew write", requestId: uuid() },
        "Made",
      ),
    );

    await home.prompt("Write during a rolling deploy", { answer: "Made" });

    const result = await issueResult(home);

    expect(result.isError).toBe(false);
    expect(result.body.project).toBe("ACME");
    expect((await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title)).toEqual(
      ["Skew write"],
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a chief's archived target even when GEN is also archived", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    // Materialise GEN, then archive it directly: the API forbids archiving the tracker's home.
    await directory().listProjects({ includeArchived: true });

    await runInDurableObject(directory(), (_instance, state) =>
      state.storage.sql.exec(
        "UPDATE project SET archived_at = ? WHERE code IN ('GEN', 'ACME')",
        Date.now(),
      ),
    );

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(CHIEF_KEY, {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      } satisfies ChiefRecord);
    });

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Archived target", requestId: uuid() },
        "Refused",
      ),
    );

    await home.prompt("Name the archived target", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("is archived");
    expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);
    expect(await members()).toEqual([]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("treats a non-chief's named own project exactly like an unnamed write", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    await directory().archiveProject(Date.now(), { code: "ACME", requestId: uuid() });

    home.script(
      issueCall({ action: "create", title: "Unnamed ordinary", requestId: uuid() }, "Made unnamed"),
    );
    await home.prompt("Write without a code", { answer: "Made unnamed" });

    const unnamed = await issueResult(home);

    expect(unnamed.isError).toBe(false);
    expect(unnamed.body.project).toBe("ACME");

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Named ordinary", requestId: uuid() },
        "Made named",
      ),
    );
    await home.prompt("Write with the same code", { answer: "Made named" });

    const named = await issueResult(home);

    expect(named.isError).toBe(false);
    expect(named.body.project).toBe("ACME");
    expect((await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title)).toEqual(
      ["Named ordinary", "Unnamed ordinary"],
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("masks a new project refusal with the current secrets", async () => {
  const home = new Home("owner");
  const secret = "ABCDEF";

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject(secret, home.publicId);
    await newProject("OTHER");

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
      agent["redaction"]?.invalidate();
    });

    home.script(
      issueCall(
        { action: "create", project: "OTHER", title: "Not mine", requestId: uuid() },
        "Refused",
      ),
    );

    await home.prompt("Name another project", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain("[redacted]");
    expect((await projectObject("OTHER").listIssues({})).issues).toEqual([]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a read-only chief before any tracker call", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(CHIEF_KEY, {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      } satisfies ChiefRecord);
    });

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

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Chief cannot", requestId: uuid() },
        "Refused",
      ),
    );

    await home.prompt("File it read-only", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("read-only");
    expect(access).not.toHaveBeenCalled();
    expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a chief's archived or unknown project name and resolves renamed aliases", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(CHIEF_KEY, {
        session: home.publicId,
        // SAFETY: `localId` is the chief conversation's canonical id in `owner`.
        conversation: Number(home.localId) as ConversationId,
      } satisfies ChiefRecord);
    });

    home.script(
      issueCall(
        { action: "create", project: "NOPE", title: "Unknown", requestId: uuid() },
        "Refused",
      ),
    );
    await home.prompt("Name an unknown project", { answer: "Refused" });

    const unknown = await issueResult(home);

    expect(unknown.isError).toBe(true);
    expect(unknown.text).toBe("Project `NOPE` was not found.");

    await directory().archiveProject(Date.now(), { code: "ACME", requestId: uuid() });

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Archived", requestId: uuid() },
        "Refused archived",
      ),
    );
    await home.prompt("Name an archived project", { answer: "Refused archived" });

    const archived = await issueResult(home);

    expect(archived.isError).toBe(true);
    expect(archived.text).toContain("is archived");
    expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);

    await directory().unarchiveProject(Date.now(), { code: "ACME", requestId: uuid() });
    await directory().renameProjectCode(Date.now(), {
      code: "ACME",
      newCode: "ZENO",
      requestId: uuid(),
    });

    home.script(
      issueCall(
        { action: "create", project: "ACME", title: "Through the alias", requestId: uuid() },
        "Made alias",
      ),
    );
    await home.prompt("Name the old code", { answer: "Made alias" });

    const aliased = await issueResult(home);

    expect(aliased.isError).toBe(false);
    expect(aliased.body.project).toBe("ZENO");
    expect((await projectObject("ACME").listIssues({})).issues).toHaveLength(1);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a GitHub-started session with no tracker call at all", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    // The session's root is a GitHub thread that is not an automatic review: the same gate that
    // refuses the `dolly` tool's session reads refuses the tracker.
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const threads = await tx.doc(GitHubThreads);

        // SAFETY: `localId` is the conversation id `owner` hosts for this session.
        threads.threads["github:42"] = {
          id: Number(home.localId) as ConversationId,
          events: {},
        };
      }, BACKGROUND_CONTEXT);
    });

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    home.script(issueCall({ action: "projects" }, "Refused"));

    await home.prompt("What is there?", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("may not use the issue tracker");
    expect(access).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it(
  "lets an automation run use the tracker, and a read-only automation read but not write",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));

      await home.startWeb("Ready?", { answer: "Ready" });
      await trackerOn();

      // The object was started as a web session; its owner record is what makes it an automation
      // run, exactly the record an automation creation writes.
      await runInDurableObject(env.AGENT.getByName("owner"), async (_agent, state) => {
        // SAFETY: `home.publicId` is the public id the web start decoded from the create answer.
        await state.storage.put(sessionOriginKey(home.publicId as PublicSessionId), {
          kind: "automation",
          automationId: "nightly",
          at: Date.now(),
        });
      });

      const worker = mintPublicId();

      await runInDurableObject(env.AGENT.getByName("owner"), (_agent, state) =>
        state.storage.put(remoteParentKey(worker), home.publicId),
      );

      await expect(env.AGENT.getByName("owner").issuesOrigin(worker)).resolves.toMatchObject({
        canRead: true,
        ancestors: [worker, home.publicId],
      });

      home.script(issueCall({ action: "projects" }, "Listed"));
      await home.prompt("Projects?", { answer: "Listed" });

      const read = await issueResult(home);

      expect(read.isError).toBe(false);
      expect(read.body.projects).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "GEN" })]),
      );

      home.script(
        issueCall({ action: "create", title: "From automation", requestId: uuid() }, "Wrote"),
      );
      await home.prompt("File it", { answer: "Wrote" });

      const write = await issueResult(home);

      expect(write.isError).toBe(false);
      expect(write.body.project).toBe("GEN");
      expect((await projectObject("GEN").listIssues({})).issues).toHaveLength(1);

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

      const access = vi.spyOn(Projects.prototype, "issuesAccess");

      home.script(issueCall({ action: "list", project: "GEN" }, "Still read"));
      await home.prompt("Read it", { answer: "Still read" });

      const readOnlyRead = await issueResult(home);

      expect(readOnlyRead.isError).toBe(false);

      home.script(issueCall({ action: "create", title: "No", requestId: uuid() }, "Refused"));
      await home.prompt("Write it", { answer: "Refused" });

      const readOnlyWrite = await issueResult(home);

      expect(readOnlyWrite.isError).toBe(true);
      expect(readOnlyWrite.text).toContain("read-only");
      expect(access).toHaveBeenCalledTimes(1);
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it("refuses a worker spawned from a GitHub, Slack or review root", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));
    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    const worker = mintPublicId();

    await runInDurableObject(env.AGENT.getByName("owner"), (_agent, state) =>
      state.storage.put(remoteParentKey(worker), home.publicId),
    );

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    const setThreads = (
      github: Record<string, { id: ConversationId; events: Record<string, never> }>,
      slack: Record<string, { id: ConversationId; events: Record<string, never> }>,
    ) =>
      runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
        agent["harness"].commit(async (tx) => {
          const githubDoc = await tx.doc(GitHubThreads);
          const slackDoc = await tx.doc(SlackThreads);

          githubDoc.threads = github;
          slackDoc.threads = slack;
        }, BACKGROUND_CONTEXT),
      );

    // SAFETY: `localId` is the conversation id owner hosts this web session under.
    const root = Number(home.localId) as ConversationId;

    await setThreads({ "github:42": { id: root, events: {} } }, {});
    await expect(env.AGENT.getByName("owner").issuesOrigin(worker)).resolves.toMatchObject({
      canRead: false,
    });

    await setThreads({}, { "C123:1700000000.000100": { id: root, events: {} } });
    await expect(env.AGENT.getByName("owner").issuesOrigin(worker)).resolves.toMatchObject({
      canRead: false,
    });

    await setThreads({ "review:owner/repo#1@sha": { id: root, events: {} } }, {});
    await expect(env.AGENT.getByName("owner").issuesOrigin(worker)).resolves.toMatchObject({
      canRead: false,
    });
    expect(access).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a Slack-started session with no tracker call", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const threads = await tx.doc(SlackThreads);

        // SAFETY: `localId` is the conversation id `owner` hosts for this session.
        threads.threads["C123:1700000000.000100"] = {
          id: Number(home.localId) as ConversationId,
          events: {},
        };
      }, BACKGROUND_CONTEXT);
    });

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    home.script(issueCall({ action: "projects" }, "Refused"));
    await home.prompt("What is there?", { answer: "Refused" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("only sessions started from the web app or an automation may");
    expect(access).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses an automatic review for reads and writes with no tracker call", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const threads = await tx.doc(GitHubThreads);

        // SAFETY: `localId` is the conversation id `owner` hosts for this session.
        threads.threads["review:rozenmd/dolly#1@deadbeef"] = {
          id: Number(home.localId) as ConversationId,
          events: {},
        };
      }, BACKGROUND_CONTEXT);
    });

    const access = vi.spyOn(Projects.prototype, "issuesAccess");

    home.script(issueCall({ action: "projects" }, "Refused"));
    await home.prompt("What is there?", { answer: "Refused" });

    const read = await issueResult(home);

    expect(read.isError).toBe(true);
    expect(read.text).toContain("only sessions started from the web app or an automation may");
    expect(access).not.toHaveBeenCalled();

    home.script(issueCall({ action: "create", title: "Review", requestId: uuid() }, "Refused"));
    await home.prompt("File it", { answer: "Refused" });

    const write = await issueResult(home);

    expect(write.isError).toBe(true);
    expect(write.text).toContain("only sessions started from the web app or an automation may");
    expect(access).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("resolves an owned project before a member row written under GEN", async () => {
  await trackerOn();

  const orchestrator = mintPublicId();
  const worker = mintPublicId();

  const chiefWorker = await directory().issuesAccess({
    actor: mintPublicId(),
    ancestors: [mintPublicId()],
    write: false,
  });

  expect(chiefWorker).toMatchObject({ enabled: true, code: "GEN" });

  const first = await directory().issuesAccess({
    actor: worker,
    ancestors: [orchestrator],
    write: true,
  });

  expect(first).toMatchObject({ enabled: true, code: "GEN" });

  await newProject("ORCH", orchestrator);

  const second = await directory().issuesAccess({
    actor: worker,
    ancestors: [orchestrator],
    write: false,
  });

  expect(second).toMatchObject({ enabled: true, code: "ORCH" });
  expect(await members()).toEqual([{ public_id: worker, project: "GEN", via: "general" }]);
});

forEachHome(
  "a session made owner over HTTP files its next issue there, and its worker follows it",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Own the area", { orchestrator: true, answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    // The session has written before, and its first write had no owned or member project: it landed
    // in GEN and claimed its one member row there. That is the state in which the owner is set.
    home.script(issueCall({ action: "create", title: "Before", requestId: uuid() }, "Made"));
    await home.prompt("File it", { answer: "Made" });

    const before = await issueResult(home);

    // The signed-in owner makes this EXISTING session the owner of the EXISTING project, through the
    // tracker's own route: the session itself has no way to do it.
    const owned = await SELF.fetch("https://worker/api/projects/ACME/owner", {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ session: home.publicId, requestId: uuid() }),
    });
    // SAFETY: the route answers a project view, whose id and owner are the fields read here.

    const ownerAnswer = (await owned.json()) as {
      project: { code: string; ownerSession: string | null };
    };

    // The NEXT write resolves through the owner path: no member row moved and none had to.
    home.script(issueCall({ action: "create", title: "After", requestId: uuid() }, "Made after"));
    await home.prompt("File it again", { answer: "Made after" });

    const after = await issueResult(home);

    // A worker it SPAWNS, through the real route and the object that hosts the orchestrator, then
    // runs the tool itself: the owner of the orchestrator is the project of the worker.
    home.script(
      issueCall({ action: "create", title: "From the worker", requestId: uuid() }, "Filed"),
    );

    const spawned = await home.route("POST", `/api/sessions/${home.publicId}/children`, {
      content: "File it",
      requestId: uuid(),
    });

    // SAFETY: the spawn route answers `{ id, model, url }` for a child it started.
    const spawnedBody = (await spawned.json()) as { id?: string };
    const worker = spawnedBody.id ?? "";

    // The worker's write lands in ACME, authored by the worker's own id (never the orchestrator's).
    await expect
      .poll(
        async () =>
          (await projectObject("ACME").listIssues({})).issues.map((issue) => [
            issue.title,
            issue.author,
          ]),
        { timeout: 30_000 },
      )
      .toContainEqual(["From the worker", worker]);

    return {
      ownerStatus: owned.status,
      ownerCode: ownerAnswer.project.code,
      ownerIsSelf: ownerAnswer.project.ownerSession === home.publicId,
      before: before.body.project,
      after: after.body.project,
      members: (await members())
        .map((row) => ({ project: row.project, via: row.via }))
        .sort((left, right) =>
          left.project === right.project
            ? left.via.localeCompare(right.via)
            : left.project.localeCompare(right.project),
        ),
      gen: (await projectObject("GEN").listIssues({})).issues.map((issue) => issue.title),
      acme: (await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title).sort(),
      spawned: spawned.status,
      workerWrote: worker.length > 0,
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({
        ownerStatus: 200,
        ownerCode: "ACME",
        ownerIsSelf: true,
        before: "GEN",
        after: "ACME",
        // The orchestrator's own row was written while it had no project (GEN); the worker's is the
        // family row its write through the orchestrator's ownership claimed (ACME, via parent).
        members: [
          { project: "ACME", via: "parent" },
          { project: "GEN", via: "general" },
        ],
        gen: ["Before"],
        acme: ["After", "From the worker"],
        spawned: 202,
        workerWrote: true,
      });
    },
  },
);

forEachHome(
  "keeps the comment given on create for every status, and requires one for needs you",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("File work", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    const cases: {
      status: string;
      comment: boolean;
      isError: boolean;
      comments: number;
      refusal: string;
    }[] = [];

    // Each round answers with its own words: `settled` waits for that answer, so two rounds cannot
    // be read as each other.
    for (const status of ["needs you", "in review", "done"] as const)
      for (const withComment of [false, true]) {
        const label = `${status} ${withComment ? "with a comment" : "with none"}`;

        home.script(
          issueCall(
            {
              action: "create",
              title: label,
              status,
              ...(withComment && { comment: "What needs doing" }),
              requestId: uuid(),
            },
            `Made ${label}`,
          ),
        );
        await home.prompt("File it", { answer: `Made ${label}` });

        const created = await issueResult(home);
        // SAFETY: a create answer's `issue` is the issue record src/projects.ts describes; an error
        // answer carries none, which is exactly what this reads.
        const number = (created.body.issue as { number?: number } | undefined)?.number;
        let comments = -1;

        if (number !== undefined) {
          home.script(issueCall({ action: "get", number }, `Got ${label}`));
          await home.prompt("Get it", { answer: `Got ${label}` });

          const got = await issueResult(home);

          // SAFETY: a get answer's `comments` is the array of comment records src/projects.ts
          // describes; this test counts them.
          comments = (got.body.comments as unknown[] | undefined)?.length ?? 0;
        }

        const at = created.text.indexOf("(failed:");

        cases.push({
          status,
          comment: withComment,
          isError: created.isError,
          comments,
          refusal: at === -1 ? "" : created.text.slice(at),
        });
      }

    // A retried create is one issue and one comment: the same request id replays the answer, and
    // never writes the comment a second time.
    const requestId = uuid();

    for (let attempt = 0; attempt < 2; attempt++) {
      home.script(
        issueCall(
          {
            action: "create",
            title: "Retried",
            comment: "Said once",
            requestId,
          },
          `Made the retry ${attempt}`,
        ),
      );
      await home.prompt("File it again", { answer: `Made the retry ${attempt}` });
    }

    const retried = await issueResult(home);
    // SAFETY: as above: the create answer's `issue` is that record, or absent on a refusal.
    const retriedNumber = (retried.body.issue as { number?: number } | undefined)?.number;

    home.script(issueCall({ action: "get", number: retriedNumber ?? 0 }, "Got the retry"));
    await home.prompt("Get the retry", { answer: "Got the retry" });

    const retriedGet = await issueResult(home);

    // SAFETY: a get answer's `comments` is the array of comment records src/projects.ts describes.
    const retryComments = (retriedGet.body.comments as unknown[] | undefined)?.length ?? 0;

    return {
      cases,
      retryComments,
      issues: (await projectObject("ACME").listIssues({})).issues.length,
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({
        cases: [
          {
            status: "needs you",
            comment: false,
            isError: true,
            comments: -1,
            refusal:
              "(failed: comment): creating a `needs you` issue needs a comment in the same call",
          },
          { status: "needs you", comment: true, isError: false, comments: 1, refusal: "" },
          { status: "in review", comment: false, isError: false, comments: 0, refusal: "" },
          { status: "in review", comment: true, isError: false, comments: 1, refusal: "" },
          { status: "done", comment: false, isError: false, comments: 0, refusal: "" },
          { status: "done", comment: true, isError: false, comments: 1, refusal: "" },
        ],
        retryComments: 1,
        issues: 6,
      });
    },
  },
);

it("refuses a non-chief's write to a project another session owns", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    // Another session owns another project, and this one has a project of its own.
    await newProject("OTHER");
    await newProject("MINE", home.publicId);

    const owned = await SELF.fetch("https://worker/api/projects/OTHER/owner", {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ session: mintPublicId(), requestId: uuid() }),
    });

    expect(owned.status).toBe(200);

    const create = vi.spyOn(Projects.prototype, "createIssue");

    home.script(
      issueCall({ action: "create", project: "OTHER", title: "Not mine", requestId: uuid() }, "No"),
    );
    await home.prompt("File it there", { answer: "No" });

    const refused = await issueResult(home);

    // The owner of another project is not a grant: the refusal is the same one as before, it names
    // this session's own project, and no tracker write happened.
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe(issuesOtherProjectRefusal("MINE"));
    expect(create).not.toHaveBeenCalled();
    expect((await projectObject("OTHER").listIssues({})).issues).toEqual([]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("resolves a depth-2 worker through its stored family chain, not through tool input", async () => {
  try {
    await trackerOn();

    const orchestrator = mintPublicId();
    const first = mintPublicId();
    const second = mintPublicId();

    await newProject("ORCH", orchestrator);

    await runInDurableObject(env.AGENT.getByName("owner"), (_agent, state) =>
      state.storage.put({
        [remoteParentKey(first)]: orchestrator,
        [remoteParentKey(second)]: first,
        // The root was started from the web app, the origin that may read sessions.
        [sessionOriginKey(orchestrator)]: sessionOriginRecord({
          kind: "web",
          at: Date.now(),
        }),
      }),
    );

    // `owner`'s own walk: the session, its parent and its orchestrator, bounded.
    await expect(env.AGENT.getByName("owner").issuesOrigin(second)).resolves.toEqual({
      canRead: true,
      ancestors: [second, first, orchestrator],
      chief: false,
    });

    // The directory resolves the chain to the orchestrator's project, and records the worker's one
    // member row when it writes.
    await expect(
      directory().issuesAccess({ actor: second, ancestors: [first, orchestrator], write: true }),
    ).resolves.toMatchObject({ enabled: true, code: "ORCH" });

    expect(await members()).toEqual([{ public_id: second, project: "ORCH", via: "parent" }]);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses one sentence when the directory is older and has no issuesAccess", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();

    vi.spyOn(Projects.prototype, "issuesAccess").mockImplementationOnce(() => {
      throw new Error('The RPC receiver does not implement "issuesAccess".');
    });

    home.script(issueCall({ action: "projects" }, "Unavailable"));

    await home.prompt("What is there?", { answer: "Unavailable" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toBe("The issue tracker is unavailable right now.");
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("stops a family walk at an older session object that has no adoptedParent", async () => {
  try {
    const worker = mintPublicId();

    await runInDurableObject(env.AGENT.getByName("owner"), (_agent, state) =>
      state.storage.put(homeKey(worker), `session-${worker}`),
    );

    // An older session object answers no parent for itself (it has no `adoptedParent`); the walk
    // stops rather than throwing or inventing one.
    vi.spyOn(Agent.prototype, "adoptedParent").mockResolvedValueOnce(undefined);

    await expect(env.AGENT.getByName("owner").issuesOrigin(worker)).resolves.toEqual({
      canRead: false,
      ancestors: [worker],
      chief: false,
    });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a bounded family walk that did not reach a parentless root", async () => {
  try {
    const ids = Array.from({ length: 10 }, () => mintPublicId());

    const parents = Object.fromEntries(
      ids.slice(0, -1).map((id, index) => [remoteParentKey(id), ids[index + 1]!]),
    );

    await runInDurableObject(env.AGENT.getByName("owner"), (_agent, state) =>
      state.storage.put(parents),
    );

    const result = await env.AGENT.getByName("owner").issuesOrigin(ids[0]!);

    expect(result.canRead).toBe(false);
    expect(result.ancestors).toEqual(ids.slice(0, 9));
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("refuses a family gate whose thread records cannot be read", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));
    await home.startWeb("Ready?", { answer: "Ready" });

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const original = agent["sessionOrigin"];

      agent["sessionOrigin"] = async () => {
        throw new Error("thread record unreadable");
      };

      try {
        // SAFETY: `localId` is the conversation id `owner` hosts this web session under.
        await expect(agent["trackerMayRead"](Number(home.localId) as ConversationId)).resolves.toBe(
          false,
        );
      } finally {
        agent["sessionOrigin"] = original;
      }
    });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it(
  "re-asks a refused family answer and caches only a positive one",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));
      await home.startWeb("Ready?", { answer: "Ready" });
      await trackerOn();

      const origin = vi
        .spyOn(Agent.prototype, "issuesOrigin")
        .mockResolvedValueOnce({ canRead: false, ancestors: [home.publicId], chief: false });

      home.script(issueCall({ action: "projects" }, "Refused"));
      await home.prompt("First", { answer: "Refused" });

      const refused = await issueResult(home);

      expect(refused.isError).toBe(true);
      expect(origin).toHaveBeenCalledTimes(1);

      home.script(issueCall({ action: "projects" }, "Allowed"));
      await home.prompt("Second", { answer: "Allowed" });

      const allowed = await issueResult(home);

      expect(allowed.isError).toBe(false);
      expect(origin).toHaveBeenCalledTimes(2);
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it("refuses while the tracker is off, with the one directory call that says so", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await directory().setSettings({ enabled: false });

    const access = vi.spyOn(Projects.prototype, "issuesAccess");
    const list = vi.spyOn(Projects.prototype, "listProjects");

    home.script(issueCall({ action: "projects" }, "Off"));

    await home.prompt("What is there?", { answer: "Off" });

    const result = await issueResult(home);

    expect(result.isError).toBe(true);
    expect(result.text).toBe("The issue tracker is off.");
    expect(access).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("redacts a configured secret before it reaches a project object", async () => {
  const home = new Home("owner");
  const secret = "sk-ant-issues-secret-0123456789";

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
      agent["redaction"]?.invalidate();
    });

    home.script(
      issueCall({ action: "create", title: `Leak ${secret}`, requestId: uuid() }, "Made"),
    );

    await home.prompt("File it", { answer: "Made" });

    const stored = await runInDurableObject(projectObject("ACME"), (_instance, state) =>
      state.storage.sql
        .exec<{ title: string }>("SELECT title FROM issue")
        .toArray()
        .map((row) => row.title),
    );

    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toContain(secret);
    expect(stored[0]).toContain("[redacted");
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("masks every string in every tool answer, including text stored over HTTP", async () => {
  const home = new Home("owner");
  const secret = "sk-ant-answer-secret-0123456789";

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME");

    // Written through the HTTP route before the credential existed: the tool must mask it on the
    // way out, because the stored text cannot have been redacted then.
    const created = await SELF.fetch("https://worker/api/projects/ACME/issues", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        title: `HTTP ${secret}`,
        description: `${"a".repeat(180)}${secret} ZQX after the cut`,
        requestId: uuid(),
      }),
    });

    expect(created.status).toBe(201);

    const described = await SELF.fetch("https://worker/api/projects/ACME", {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ description: `Project ${secret}`, requestId: uuid() }),
    });

    expect(described.status).toBe(200);

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
      agent["redaction"]?.invalidate();
    });

    home.script(issueCall({ action: "list", project: "ACME" }, "Listed"));
    await home.prompt("List it", { answer: "Listed" });

    const list = await issueResult(home);
    const listText = list.text;

    // SAFETY: the list answer's `issues` is the array of issue records src/projects.ts describes.
    const listed = list.body.issues as { description: string | null }[];
    const listDescription = listed[0]?.description ?? "";

    expect(listText).not.toContain(secret);
    expect(listText).not.toContain("ZQX");
    expect(listDescription).toContain("[redacted");
    expect(listDescription.length).toBeLessThanOrEqual(200);

    home.script(issueCall({ action: "get", project: "ACME", number: 1 }, "Got"));
    await home.prompt("Get it", { answer: "Got" });

    const got = await issueResult(home);

    expect(got.text).not.toContain(secret);
    expect(got.text).toContain("[redacted");
    // SAFETY: the get answer's `issue` is the issue record src/projects.ts describes.
    const issue = got.body.issue as { description: string | null };
    expect(issue.description).toContain("[redacted");

    home.script(issueCall({ action: "projects" }, "Projects"));
    await home.prompt("Projects?", { answer: "Projects" });

    const projects = await issueResult(home);

    expect(projects.text).not.toContain(secret);
    expect(projects.text).toContain("[redacted");

    home.script(
      issueCall(
        {
          action: "create",
          title: `Echo ${secret}`,
          description: `Echo body ${secret}`,
          requestId: uuid(),
        },
        "Created",
      ),
    );
    await home.prompt("Create it", { answer: "Created" });

    const echo = await issueResult(home);

    expect(echo.text).not.toContain(secret);
    expect(echo.text).toContain("[redacted");
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("pages list with the answer's own nextAfter and clips descriptions after masking", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    for (const [index, title] of ["First", "Second", "Third"].entries())
      await projectObject("ACME").createIssue(Date.now() + index, {
        title,
        description: index === 2 ? "x".repeat(400) : `${title} description`,
        author: "owner",
        requestId: uuid(),
      });

    home.script(issueCall({ action: "list", project: "ACME", limit: 1 }, "First page"));
    await home.prompt("Page one", { answer: "First page" });

    const first = await issueResult(home);

    // SAFETY: the list answer's `issues` is the array of issue records src/projects.ts describes.
    const firstPage = first.body.issues as {
      number: number;
      description: string | null;
      descriptionClipped?: boolean;
    }[];

    // SAFETY: `nextAfter` is the cursor object listIssues returns for the next page.
    const cursor = first.body.nextAfter as { updatedAt: number; number: number };

    expect(firstPage).toHaveLength(1);
    expect(firstPage[0]?.description).toHaveLength(200);
    expect(firstPage[0]?.descriptionClipped).toBe(true);
    expect(cursor).toMatchObject({ updatedAt: expect.any(Number), number: firstPage[0]?.number });

    home.script(
      issueCall({ action: "list", project: "ACME", limit: 1, after: cursor }, "Second page"),
    );
    await home.prompt("Page two", { answer: "Second page" });

    const second = await issueResult(home);

    // SAFETY: the second page has the same list answer shape as the first.
    const secondPage = second.body.issues as { number: number }[];

    expect(secondPage).toHaveLength(1);
    expect(secondPage[0]?.number).not.toBe(firstPage[0]?.number);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it("writes one member row per session and one issue per requestId, announcing the project", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    const announced = vi.spyOn(Projects.prototype, "announceProjects");
    const requestId = uuid();
    const args = { action: "create", title: "Once", requestId } as const;

    home.script(issueCall(args, "Made"));
    await home.prompt("File it", { answer: "Made" });

    home.script(issueCall({ ...args, title: "Again" }, "Made again"));
    await home.prompt("File it again", { answer: "Made again" });

    const issues = (await projectObject("ACME").listIssues({})).issues;

    expect(issues.map((issue) => issue.number)).toEqual([1]);
    expect(issues[0]?.title).toBe("Once");
    expect(await members()).toEqual([{ public_id: home.publicId, project: "ACME", via: "owner" }]);

    await expect.poll(() => announced.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(announced.mock.calls.every((call) => call[0]?.codes?.includes("ACME"))).toBe(true);

    // A directory from before the live feed still stores the write; announcing is best effort.
    announced.mockResolvedValueOnce(undefined);

    home.script(
      issueCall({ action: "create", title: "Despite the feed", requestId: uuid() }, "Made anyway"),
    );
    await home.prompt("File it once more", { answer: "Made anyway" });

    expect((await projectObject("ACME").listIssues({})).issues).toHaveLength(2);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

it(
  "asks owner for a session object's family once per object instance",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));

      // The worker's parent is an orchestrator: a worker of each home's orchestrator is the case.
      await home.start("Wait for the project", { answer: "Ready", orchestrator: true });
      await trackerOn();
      await newProject("ACME", home.parent);

      const origin = vi.spyOn(Agent.prototype, "issuesOrigin");

      home.script(issueCall({ action: "projects" }, "Listed"));
      await home.prompt("What is there?", { answer: "Listed" });

      home.script(
        issueCall({ action: "create", title: "From the worker", requestId: uuid() }, "Made"),
      );
      await home.prompt("File it", { answer: "Made" });

      expect(origin).toHaveBeenCalledTimes(1);
      expect(await members()).toEqual([
        { public_id: home.publicId, project: "ACME", via: "parent" },
      ]);
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it("adds the tool to an existing conversation through the migration block", async () => {
  const home = new Home("owner");

  try {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Ready?", { answer: "Ready" });

    const conversation = Number(home.localId);

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      await agent["harness"].commit(async (tx) => {
        // SAFETY: `conversation` is `localId`, the id `owner` hosts this web session under.
        const doc = await tx.doc(AgentDoc, conversation as ConversationId);

        if (Array.isArray(doc.tools))
          doc.tools = doc.tools.filter((name: string) => name !== "issues");

        if (Array.isArray(doc.modelTools))
          doc.modelTools = doc.modelTools.filter((name: string) => name !== "issues");
      }, BACKGROUND_CONTEXT);
      await state.storage.delete("migration:issues-tool");
    });

    await abortAllDurableObjects();

    await SELF.fetch(`https://worker/api/sessions/${home.publicId}`, { headers });

    await expect
      .poll(
        () =>
          runInDurableObject(env.AGENT.getByName("owner"), async (agent) =>
            agent["harness"].commit(async (tx) => {
              // SAFETY: the same `localId` conversation the tools were removed from above.
              const doc = await tx.doc(AgentDoc, conversation as ConversationId);

              return Array.isArray(doc.tools) && doc.tools.includes("issues");
            }, BACKGROUND_CONTEXT),
          ),
        { timeout: 20_000, interval: 100 },
      )
      .toBe(true);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
});

forEachHome(
  "keeps a create's comment when an older project object drops the field",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("File work", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    const older = olderProjectCreates();

    home.script(
      issueCall(
        {
          action: "create",
          title: "Opened by an older object",
          comment: "Kept anyway",
          requestId: uuid(),
        },
        "Opened it",
      ),
    );
    await home.prompt("Open it", { answer: "Opened it" });

    older.issue.mockRestore();
    older.epic.mockRestore();

    const created = await issueResult(home);
    expect(created.body.comment).toMatchObject({
      body: "Kept anyway",
      author: home.publicId,
      authorTitle: null,
    });
    // SAFETY: the create answer's `issue` is the issue record src/projects.ts describes.
    const number = (created.body.issue as { number?: number } | undefined)?.number ?? 0;

    home.script(issueCall({ action: "get", number }, "Got it"));
    await home.prompt("Get it", { answer: "Got it" });

    const got = await issueResult(home);

    return {
      comments:
        // SAFETY: a get answer's `comments` is the array of comment records src/projects.ts describes.
        ((got.body.comments as { body: string }[] | undefined) ?? []).map((entry) => entry.body),
      issues: (await projectObject("ACME").listIssues({})).issues.length,
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({ comments: ["Kept anyway"], issues: 1 });
    },
  },
);

forEachHome(
  "keeps the comment an epic is created with, and a replay adds no second",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("File work", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    // The same request id twice: the second call answers the epic the first wrote.
    const requestId = uuid();

    for (let attempt = 0; attempt < 2; attempt++) {
      home.script(
        issueCall(
          {
            action: "epic_create",
            title: "An epic with a comment",
            comment: "Said once",
            requestId,
          },
          `Opened the epic ${attempt}`,
        ),
      );
      await home.prompt("Open the epic", { answer: `Opened the epic ${attempt}` });
    }

    const created = await issueResult(home);
    // SAFETY: an `epic_create` answer's `epic` is the epic record src/projects.ts describes.
    const number = (created.body.epic as { number?: number } | undefined)?.number ?? 0;
    const thread = await projectObject("ACME").getEpic({ number });

    return {
      number,
      comments: thread.comments.map((comment) => comment.body),
      epics: (await projectObject("ACME").listEpics({})).epics.length,
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({ number: 1, comments: ["Said once"], epics: 1 });
    },
  },
);

it("does not publish changed-payload retries or send invalid creates to an older object", async () => {
  const home = new Home("owner");

  home.script(scripted([{ say: "Ready" }]));
  await home.startWeb("File work", { answer: "Ready" });
  await trackerOn();
  await newProject("ACME", home.publicId);

  const run = async (input: Parameters<typeof issueCall>[0], answer: string) => {
    home.script(issueCall(input, answer));
    await home.prompt(answer, { answer });

    return issueResult(home);
  };

  for (const action of ["create", "epic_create"] as const) {
    const original = { action, title: "No comment", requestId: uuid() };
    const created = await run(original, `Opened ${action}`);
    const replayed = await run({ ...original, comment: "Do not publish" }, `Retried ${action}`);

    expect(created.isError).toBe(false);
    expect(created.body.comment).toBeNull();
    expect(replayed).toEqual(created);
  }

  expect((await projectObject("ACME").getIssue({ number: 1 })).comments).toEqual([]);
  expect((await projectObject("ACME").getEpic({ number: 2 })).comments).toEqual([]);

  const older = olderProjectCreates();

  for (const action of ["create", "epic_create"] as const) {
    const missing = await run(
      { action, title: "Missing comment", status: "needs you", requestId: uuid() },
      `Refused missing ${action}`,
    );

    const invalid = await run(
      { action, title: "Invalid comment", comment: "a".repeat(20_001), requestId: uuid() },
      `Refused invalid ${action}`,
    );

    expect(missing.isError).toBe(true);
    expect(missing.text).toContain(
      "(failed: comment): creating a `needs you` issue needs a comment in the same call",
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toContain("1 to 20,000 characters");
  }

  expect(older.issue).not.toHaveBeenCalled();
  expect(older.epic).not.toHaveBeenCalled();
});

forEachHome(
  "stops a cleared owner resolving there through the tool, and leaves what it filed",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Own the area", { answer: "Ready" });
    await trackerOn();
    await newProject("ACME", home.publicId);

    // Its first write resolves through the ownership and claims the one member row (`via owner`).
    home.script(
      issueCall(
        { action: "create", title: "While owning", requestId: uuid() },
        "Filed while owning",
      ),
    );
    await home.prompt("File it", { answer: "Filed while owning" });

    const owned = await issueResult(home);

    // The signed-in owner clears the owner over HTTP: it is not a tool action.
    const cleared = await SELF.fetch("https://worker/api/projects/ACME/owner", {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ session: null, requestId: uuid() }),
    });

    // The next tool write no longer resolves into the project: it lands in GEN, as every session
    // with no owned or member project does.
    home.script(
      issueCall(
        { action: "create", title: "After clearing", requestId: uuid() },
        "Filed after clearing",
      ),
    );
    await home.prompt("File it again", { answer: "Filed after clearing" });

    const after = await issueResult(home);

    return {
      clearedStatus: cleared.status,
      ownedIn: owned.body.project,
      afterIn: after.body.project,
      acme: (await projectObject("ACME").listIssues({})).issues.map((issue) => issue.title),
      members: (await members()).map((row) => ({ project: row.project, via: row.via })),
    };
  },
  {
    baseline: (observation) => {
      expect(observation).toEqual({
        clearedStatus: 200,
        ownedIn: "ACME",
        afterIn: "GEN",
        acme: ["While owning"],
        members: [{ project: "GEN", via: "general" }],
      });
    },
  },
);

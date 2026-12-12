import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { OwnerServices } from "../src/owner-services";
import { mintPublicId } from "../src/session-id";
import { GitHubThreads, type GitHubThreadRecord } from "../src/github-inbox";
import { IssuesToolInput } from "../src/issues-tool";
import { Snapshot } from "../src/transcript";
import { sessionObjectNameOf } from "./session-id";
import { answer, messageText, prepare, toolCall, type ToolArguments } from "./parity";
import { mockFetch } from "./titles";
import { Agent } from "../src/agent";

/**
 * The caller-identity rule, as a rule: on every call between Durable Objects, the value that says
 * which session is calling comes from the calling object's own stored identity
 * (`this.adopted.publicId` / `this.callerName()`), never from tool input or any value a model can
 * choose, and `owner` trusts its own records about that id rather than the caller's word for who
 * it is. Durable Object RPC carries no caller identity, so nothing but the rule keeps one session
 * object from acting as another.
 *
 * `ownerOnly()` and `sessionOnly()` cannot help: each checks the callee's own role. The audit that
 * prompted this file found the rule holding at every call site on main and nothing pinning it, so a
 * new call site taking the id from tool input would have stayed green. These tests make that fail:
 *
 * - the typed inventory below lists every RPC a session object makes to `owner` and where the
 *   caller's identity sits in its arguments, and the seam's method list must match it exactly, so a
 *   NEW seam method fails until it is listed and positioned;
 * - a whole run of the real tools drives those calls from a session object with another session's
 *   id in every input that accepts one, and asserts nothing marshalled carries that other id;
 * - an object refuses to adopt as a session it is not, and writes nothing;
 * - scripts/session-identity.test.mjs is the cheap static complement CI's `node` suite runs.
 */

/**
 * Where the session a call speaks for sits in an `owner`-side RPC's arguments.
 *
 * - `argument`: the caller's public id is that positional argument;
 * - `field`: it is that field of the single object argument (an RPC whose shape is one struct);
 * - `none`: nothing in the call names a caller — either the answer is account-wide, or the id it
 *   carries names a target (`publishRemote`'s session, whose parent `owner` looks up itself).
 */
type CallerIdentity =
  | { readonly at: "argument"; readonly index: number }
  | { readonly at: "field"; readonly field: string }
  | { readonly at: "none" };

/** One RPC a session object makes to `owner`, and where (if anywhere) it names the caller. */
type OwnerCall = {
  /** The `owner`-side RPC method, exactly as the calling object invokes it. */
  readonly rpc: string;
  /** The `OwnerServices` method that reaches it, when the call goes through the seam. */
  readonly seam?: string;
  readonly caller: CallerIdentity;
  /**
   * True for a call no session tool makes: the chief's object makes it while delivering a Slack
   * message, so the tool drive below never reaches it. Its caller identity is proved by
   * test/slack-chief-remote.test.ts, which drives the real object and asserts that a session that
   * is not the chief is refused and no Slack request is made.
   */
  readonly slackOnly?: boolean;
};

/**
 * Every RPC a session object makes to `owner`, found by grepping `getByName("owner")` and `.owner`
 * in src/ and reading each call site. The seam's own methods are all of `OwnerServices`
 * (owner-services.ts): the four that used to take a public id (`mcp`, `mcpRefresh`, `rowOrigin`,
 * `rowPull`) now take none, and `remoteOwnerServices` names `this.callerName()` itself.
 */
const OWNER_CALLS: readonly OwnerCall[] = [
  // The seam: `remoteOwnerServices` in a session object, `localOwnerServices` in `owner`.
  { rpc: "ownerCredential", seam: "credential", caller: { at: "none" } },
  { rpc: "ownerRefreshCredential", seam: "refresh", caller: { at: "none" } },
  { rpc: "ownerConnected", seam: "connected", caller: { at: "none" } },
  { rpc: "ownerDefaults", seam: "defaults", caller: { at: "none" } },
  { rpc: "ownerClaudeTransport", seam: "claudeTransport", caller: { at: "none" } },
  { rpc: "ownerSecrets", seam: "secrets", caller: { at: "none" } },
  // The chief of staff's display name, for the object that hosts a chief in an object of its own:
  // one ask per instance, and the setting is the owner's, so nothing in the call names a session.
  { rpc: "chiefSettings", caller: { at: "none" } },
  { rpc: "ownerGitHub", seam: "github", caller: { at: "none" } },
  { rpc: "ownerAutomations", seam: "automations", caller: { at: "argument", index: 0 } },
  { rpc: "ownerMcp", seam: "mcp", caller: { at: "argument", index: 0 } },
  { rpc: "ownerMcpRefresh", seam: "mcpRefresh", caller: { at: "argument", index: 0 } },
  { rpc: "ownerCoauthor", seam: "coauthor", caller: { at: "none" } },
  { rpc: "ownerRowOrigin", seam: "rowOrigin", caller: { at: "argument", index: 0 } },
  { rpc: "ownerRowPull", seam: "rowPull", caller: { at: "argument", index: 0 } },
  // The draft-state gate's cross-object half: the caller's public id, checked against `owner`'s
  // `pr-owner:`, `child-parent:` and `home:` records.
  { rpc: "ownerPullAuthority", caller: { at: "argument", index: 0 } },
  // Slack on behalf of a chief in an object of its own: every call names the object's own id, and
  // `owner` grants it only when its `chief:session` and `home:` records both name that session.
  { rpc: "ownerSlackReply", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackWorking", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackPrepare", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackEnabled", caller: { at: "argument", index: 0 }, slackOnly: true },
  // The explicit call sites: one per `getByName("owner")` in a session object's own code.
  { rpc: "ownsChild", caller: { at: "argument", index: 0 } },
  // Names the session to publish, never the publisher: `owner` reads that session's own records
  // (`recordsChild`, `ownedOrigin`) to decide whether it may.
  { rpc: "publishRemote", caller: { at: "none" } },
  { rpc: "childReport", caller: { at: "field", field: "childPublicId" } },
  { rpc: "createChildForSessionObject", caller: { at: "field", field: "parentPublicId" } },
  { rpc: "remoteChildDeliver", caller: { at: "argument", index: 0 } },
  { rpc: "deliverFrom", caller: { at: "argument", index: 0 } },
  { rpc: "remoteChildStatus", caller: { at: "argument", index: 0 } },
  { rpc: "remoteChildStop", caller: { at: "argument", index: 0 } },
  // The general form of the read above: any target `owner`'s records say the caller may read, not
  // only a child of its own (statusFrom in agent.ts).
  { rpc: "statusFrom", caller: { at: "argument", index: 0 } },
  // The same decision, for a wait: the caller is the waiter the registration is written for
  // (waitFrom in agent.ts).
  { rpc: "waitFrom", caller: { at: "argument", index: 0 } },
  // The same session, for a stop: `owner` checks the target's recorded parent against it before
  // anything is stopped (cancelFrom in agent.ts).
  { rpc: "cancelFrom", caller: { at: "argument", index: 0 } },
  { rpc: "recordsChild", caller: { at: "argument", index: 0 } },
  { rpc: "sessionFacts", caller: { at: "field", field: "publicId" } },
  // A GitHub delivery's session asking `owner` for its prompt, and handing a posted review back
  // (githubPrompt / githubHandoff in agent.ts): the caller is the session `owner`'s thread record
  // names, and nothing else in the call says who it is.
  { rpc: "githubPrompt", caller: { at: "argument", index: 0 } },
  { rpc: "githubHandoff", caller: { at: "argument", index: 0 } },
  // A review's own object telling `owner` its delivery ended, so the reviews its record says were
  // waiting on it are nudged (notifyReviewEnded in agent.ts): the caller is the thread's session.
  { rpc: "githubReviewEnded", caller: { at: "argument", index: 0 } },
  { rpc: "childRunFailed", caller: { at: "field", field: "childPublicId" } },
  { rpc: "pullOwned", caller: { at: "field", field: "sessionPublicId" } },
  // A write is attributed to the caller's session; a read carries no id at all.
  { rpc: "ownerPapercut", caller: { at: "field", field: "worker" } },
  { rpc: "selfQueryFor", caller: { at: "field", field: "caller" } },
];

/**
 * Every call a session makes on a tracker object, and where (if anywhere) the acting session's id
 * sits. This is the tracker half of the same rule, kept separate from the `owner` inventory above
 * on purpose: the tracker is not `owner`, and the lists must not be mixed.
 *
 * The tool schema has no actor, session, parent, author or by field, so no value a model chooses can
 * reach one of these; `scripts/session-identity.test.mjs` checks each call site's expression is
 * `actor.id`, bound from `issuesActor` (the object's own adoption record in a session object, or
 * `owner`'s own family records in `owner`).
 */
type TrackerCall = {
  /** The tracker RPC, exactly as the calling code invokes it. */
  readonly rpc: string;
  readonly caller: { readonly at: "field"; readonly field: string } | { readonly at: "none" };
};

const TRACKER_CALLS: readonly TrackerCall[] = [
  // One call resolves the switch and the session's project; the caller is the field it names.
  { rpc: "issuesAccess", caller: { at: "field", field: "actor" } },
  // Writes are attributed to the actor; the field is the object's own `author`/`by` slot.
  { rpc: "createIssue", caller: { at: "field", field: "author" } },
  { rpc: "updateIssue", caller: { at: "field", field: "by" } },
  { rpc: "addComment", caller: { at: "field", field: "author" } },
  { rpc: "createEpic", caller: { at: "field", field: "author" } },
  { rpc: "updateEpic", caller: { at: "field", field: "by" } },
  // Reads and links name a project, an issue or a pull request, never a caller.
  { rpc: "settings", caller: { at: "none" } },
  { rpc: "listProjects", caller: { at: "none" } },
  { rpc: "resolve", caller: { at: "none" } },
  { rpc: "announceProjects", caller: { at: "none" } },
  { rpc: "getIssue", caller: { at: "none" } },
  { rpc: "listIssues", caller: { at: "none" } },
  { rpc: "linkPull", caller: { at: "none" } },
  { rpc: "unlinkPull", caller: { at: "none" } },
  // A spawn link names the child it created, never the session that spawned it.
  { rpc: "linkSession", caller: { at: "none" } },
];

/** The tracker calls that carry a caller identity, sorted by RPC. */
const TRACKER_IDENTITY_CALLS = TRACKER_CALLS.filter((call) => call.caller.at === "field");

/** The identity fields the tracker calls name, which the tool input must not offer. */
const TRACKER_IDENTITY_FIELDS = TRACKER_IDENTITY_CALLS.map((call) =>
  call.caller.at === "field" ? call.caller.field : "",
);

/** The seam part of the inventory: every `OwnerServices` method, and the RPC behind each. */
const SEAM_CALLS = OWNER_CALLS.filter((call) => call.seam !== undefined);

/** The seam's methods, sorted: what `OwnerServices` must offer in either role. */
const SEAM_METHODS = SEAM_CALLS.map((call) => call.seam).sort();

/**
 * The RPCs the child A spawned makes for itself while it is live, so its own id is a legitimate
 * caller there — and only there: the A-only window below requires A on every call to these too,
 * so an A-side call made with the child's id still fails.
 */
const CHILD_CALLS = new Set(["sessionFacts", "ownerMcp", "recordsChild"]);

/**
 * The inventory's RPCs no run of this test can reach: a GitHub delivery's session is the only caller
 * of these three, and each needs a webhook admission and a session in an object of its own. They are
 * watched like the rest (a call naming another session would be seen here), and
 * test/session-github-rpc.test.ts calls `githubPrompt` and `githubHandoff` with the thread's own
 * session and with a stranger, while the review-end test below drives `githubReviewEnded` from the
 * thread's own session and from a stranger.
 */
const GITHUB_ONLY = new Set(["githubPrompt", "githubHandoff", "githubReviewEnded"]);

/** The inventory's RPCs that carry a caller identity, sorted: one watcher per entry. */
const CALLER_RPCS = OWNER_CALLS.flatMap((call) =>
  call.caller.at === "none" || call.slackOnly === true ? [] : [call.rpc],
).sort();

/** The seam's methods actually built by one object, sorted. */
function seamMethods(services: OwnerServices) {
  return Object.keys(services).sort();
}

/** A model a spawn names; an adoption this object refuses never reaches it. */
const MODEL = "gpt-6-luna";

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("lists every RPC a session object makes to owner, and the seam is exactly that list", async () => {
  // A fresh session object, before it adopts anything: building the seam needs no storage and no
  // session, and a method added to `OwnerServices` shows up here whoever implements it.
  const publicId = mintPublicId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  expect(
    await runInDurableObject(stub, (agent: Agent) => seamMethods(agent["remoteOwnerServices"]())),
  ).toEqual(SEAM_METHODS);

  // The other role builds the same seam, from its own records (`localOwnerServices`): a method
  // implemented in one role only is a call that fails in the other.
  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (agent: Agent) =>
      seamMethods(agent["localOwnerServices"]()),
    ),
  ).toEqual(SEAM_METHODS);

  // Nothing is listed twice, and the seam covers the four calls that used to take a public id.
  expect(new Set(SEAM_METHODS).size).toBe(SEAM_METHODS.length);

  for (const seam of ["mcp", "mcpRefresh", "rowOrigin", "rowPull", "automations"]) {
    expect(SEAM_METHODS).toContain(seam);
  }
});

it("offers no issues tool field a model could use to name a session or its parent", () => {
  const fields = Object.keys(IssuesToolInput.fields);

  for (const field of TRACKER_IDENTITY_FIELDS) expect(fields).not.toContain(field);

  for (const field of ["session", "sessionId", "parent", "parentId", "actor", "author", "by"])
    expect(fields).not.toContain(field);
});

it("refuses to adopt as a session the object is not, and writes nothing", async () => {
  const publicId = mintPublicId();
  const name = sessionObjectNameOf(publicId);
  const other = mintPublicId();
  const stub = env.AGENT.getByName(name);

  // The object is `session-<publicId>`, so an adoption naming any other session is refused. This is
  // the one check that makes an object's name and the id it hosts the same thing, and it runs
  // before anything is written: no intent, no adoption record, no conversation.
  expect(
    await stub.adopt({ publicId: other, spawnKey: crypto.randomUUID(), model: MODEL }),
  ).toEqual({ error: `This object is ${name}, not session-${other}` });

  expect(await keys(name)).toEqual([]);
  expect(await conversations(name)).toEqual([]);

  // The same for an id that is not a public id at all: nothing about it is written either.
  expect(
    await stub.adopt({ publicId: "not-an-id", spawnKey: crypto.randomUUID(), model: MODEL }),
  ).toEqual({ error: `This object is ${name}, not session-not-an-id` });
  expect(await keys(name)).toEqual([]);
  expect(await conversations(name)).toEqual([]);
});

/**
 * The review-end RPC a GitHub delivery's session makes at its turn end: `owner` authorises it from
 * its own `GitHubThreads` record (`threads[threadKey].publicId`), and nothing in the call can say
 * otherwise. Both calls below are made from real session objects, each with the identity it reads
 * from its own adoption record, which is how `notifyReviewEnded` writes the call: the thread's own
 * session is accepted and wakes the review waiting on it, a stranger is refused and wakes nobody.
 */
it("refuses a review end from a session object its thread record does not name", async () => {
  // One reviewed head's thread key, the form `githubThreadKey` writes: `review:<repo>#<n>@<sha>`.
  const thread = `review:octo/app#7@${"a".repeat(40)}`;

  const host = await adoptedSession();
  const stranger = await adoptedSession();

  await recordReviewThread(thread, host.publicId);

  // The review waiting on this one: `owner`'s own record of the same pull request's next head, whose
  // object is what an accepted review end nudges — and what a stranger's end must not reach.
  await recordReviewThread(`review:octo/app#7@${"b".repeat(40)}`, mintPublicId(), thread);

  const rpc = vi.spyOn(Agent.prototype, "githubReviewEnded");
  const nudged = vi.spyOn(Agent.prototype, "nudgeReview");

  // The stranger's own object asks with the identity it stores, exactly as its turn end would: the
  // thread's record names another session, so `owner` refuses before it reads a waiting review and
  // wakes nobody — an object cannot end another session's review whatever it says about itself.
  const strangerCaller = await runInDurableObject(stranger.stub, async (agent: Agent) => {
    const own = agent["callerName"]();

    return {
      caller: own,
      refused: await agent["env"].AGENT.getByName("owner").githubReviewEnded(own, thread),
    };
  });

  expect(strangerCaller.refused).toEqual({ ok: false });
  expect(nudged.mock.calls).toEqual([]);

  // The host's own object, through the call site itself: the value that travels as the caller is
  // that object's own record, never a name the call is handed.
  const hostCaller = await runInDurableObject(host.stub, async (agent: Agent) => {
    await agent["notifyReviewEnded"](thread, "identity-review-ended");

    return agent["callerName"]();
  });

  expect(rpc.mock.calls.map(([caller]) => caller)).toEqual([strangerCaller.caller, hostCaller]);

  // And the host's end was accepted, not merely sent: `owner` nudged the waiting review's object. A
  // call it refuses nudges nobody, so this is what says the authorisation above can say yes — the
  // refusal test alone would also pass if `owner` refused everyone.
  expect(nudged.mock.calls).toHaveLength(1);
});

/**
 * The tools, one call each, in the order they run. First the one that spawns A's own child in its
 * own object: that child is the only session A may reach, so the calls about a child carry its id.
 * Then the stranger's id, B's, where a tool takes one regardless — including `spawn_task`, whose
 * only id-shaped input is its prompt. A call that let either id reach a caller position is what
 * this run has to catch.
 */
const DRIVE = "Identity drive: pass another session's id to every tool that takes one";

/** The answer the fake provider gives every session that is not driving the tools. */
const NOTED = "Noted";

it("names its own id, never another session's, on every call its tools make to owner", async () => {
  await prepare("session-object");

  const owner = env.AGENT.getByName("owner");

  // The App the drive's one `github` call reads before it reaches the draft-state gate. The call is
  // refused on authority, so no token is minted and no GitHub request is made.
  await runInDurableObject(owner, (_, state) =>
    state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem: "test-pem", owner: { login: "example" } },
    }),
  );

  // A session of its own object that A did not spawn and cannot reach: the stranger whose id every
  // tool is handed, so a call site that took a caller from tool input would marshal B.
  const bId = await sibling(owner);

  // The spies go in only once B has settled and pushed its row: B's own calls (its facts push names
  // itself, as it must) are not A's, and this test is about what A's tools marshal.
  await settled(home(bId), bId);
  await expect
    .poll(async () => (await owner.remoteFact(bId))?.running, { timeout: 20_000 })
    .toBe(false);

  const observed = watch();

  const aId = await drive(owner, DRIVE, bId);

  // A's own row is stored by a push from its object: the one RPC every session object sends.
  await expect
    .poll(async () => (await owner.remoteFact(aId))?.running, { timeout: 20_000 })
    .toBe(false);

  // The child A spawned through spawn_task: the one session its tools may reach, and the second
  // session whose own calls (its facts push) can appear below.
  const childId = (await spawnedBy(home(aId)))[0];

  if (childId === undefined) throw new Error("A spawned no child, so its spawn path did not run");

  // The child was live while A's tools ran, so its own calls legitimately name itself there; the
  // rest of this test drives A alone. Wait for the child's run to end and its row to be stored, so
  // no call after this line can be the child's — every one is A's, whichever session an id names.
  await settled(home(childId), childId);
  await expect
    .poll(async () => (await owner.remoteFact(childId))?.running, { timeout: 20_000 })
    .toBe(false);

  const beforeAlone = observed.counts();
  const factsSeq = (await owner.remoteFact(aId))?.seq ?? 0;

  // `wait_for`: driven at the entry point its tool calls, with the child's id, as
  // session-parent.test.ts drives it — the tool itself ends the turn, which would cut this run's
  // scripted steps short. Its status read is attributed on its own below: it is a second read of
  // the RPC `task_status` uses, so one satisfying the rule must not answer for the other.
  const beforeWait = observed.remoteChildStatus().length;

  await runInDurableObject(home(aId), async (agent: Agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("A adopted no session");

    await agent["ciWaiter"].waitFor(
      adopted.conversation,
      { kind: "session_turn", session_id: childId, timeout_minutes: 5 },
      BACKGROUND_CONTEXT,
    );
  });

  // The wait's other resolve path: a session in an object of its own that A did not spawn, which
  // `reach` cannot place and `owner` decides through the same records (waitFrom). A is web-rooted
  // and B has already gone quiet, so the wait answers at once and registers nothing.
  await runInDurableObject(home(aId), async (agent: Agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("A adopted no session");

    await agent["ciWaiter"].waitFor(
      adopted.conversation,
      { kind: "session_turn", session_id: bId, timeout_minutes: 5 },
      BACKGROUND_CONTEXT,
    );
  });

  const waited = observed.remoteChildStatus().slice(beforeWait);

  // The wait really read the child through `owner`, and that read named A. Had the wait path sent
  // its own `session_id` as the caller, this is the assertion that fails — `task_status`'s earlier
  // call cannot stand in for it, and the child's id is otherwise a legitimate caller of its own
  // facts push.
  expect(waited.some((call) => call.target === childId)).toBe(true);
  expect(waited.filter((call) => call.caller !== aId)).toEqual([]);

  const local = await runInDurableObject(home(aId), async (agent: Agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("A adopted no session");

    // A's own facts push, inside the window: the one RPC every session object sends, and the only
    // way the rule below can be asserted for it once the child is quiet.
    agent["remoteFactsChanged"]();

    // `ownsChild`: A did not spawn B, so this asks `owner` about its own edge and answers false.
    const ownsB = await agent["spawnedByThis"](bId);

    // `recordsChild`: the crash window `healPublication` covers (published, begun mark lost).
    agent["adopted"] = { ...adopted, begun: false };
    await agent["healPublication"]();

    // `childRunFailed`: a run that ended in error with nothing reported.
    await agent["reportRunFailed"]("identity-run", "the run failed");

    // `pullOwned`: a claim queued as the github tool queues it, flushed as the alarm would.
    agent["pullOwnedClaims"].set("example/project#8", {
      repository: "example/project",
      number: 8,
      branch: "dolly/session-a",
      attempts: 0,
      at: Date.now(),
    });
    await agent["flushPullOwned"]();

    // The seam's four former id arguments: none can be passed, and A's own record is what travels.
    await agent["ownerServices"].mcp();
    await agent["ownerServices"].mcpRefresh("linear", {
      serverId: "server-1",
      epoch: 1,
      serverUrl: "https://mcp.example/sse",
    });
    // A worker's automations call is refused by `owner`, and the seam raises it as the tool's own
    // failure: the RPC still went out, with A's id, which is what this run is watching.
    await agent["ownerServices"].automations({ action: "list" }).catch(() => undefined);
    await agent["ownerServices"].rowOrigin();
    await agent["ownerServices"].rowPull({ repository: "example/project", number: 8 });

    return { ownsB };
  });

  await expect
    .poll(async () => (await owner.remoteFact(aId))?.seq ?? 0, { timeout: 10_000 })
    .toBeGreaterThan(factsSeq);

  // The row routes: a URL naming B is answered without an RPC about B, and A's own row is built
  // from `owner`'s record about A.
  expect(await home(aId).sessionRow(bId)).toBeUndefined();
  expect((await home(aId).sessionRow(aId))?.id).toBe(aId);

  // The stranger's id really reached the tools, rather than being dropped by a schema: the calls
  // that take it were made and answered, and still nothing about B travelled as a caller.
  const results = await toolResults(home(aId), aId);

  expect(
    results.some((result) => result.tool === "send_to_session" && result.text.includes(bId)),
  ).toBe(true);
  expect(results.some((result) => result.tool === "dolly" && result.text.includes(bId))).toBe(true);

  // The rule: another session's id never reaches a caller position, whatever the tool input said.
  expect(observed.with(bId)).toEqual([]);

  // And it is not merely absent: every explicit site and the four former-id seam methods really ran
  // with A's id, so the assertion above has something to be about — except the GitHub-only calls,
  // which need a delivery session (their own test makes both).
  expect(observed.with(aId).sort()).toEqual(CALLER_RPCS.filter((rpc) => !GITHUB_ONLY.has(rpc)));

  // The rule over the whole run: every call of every watched RPC names A, except the three the
  // child makes for itself — its facts push, the MCP scope it reads, and `owner`'s own publication
  // reads of it. No exemption by id beyond those, so a `task_status` read that sent its target as
  // the caller fails here: the `wait_for` read that comes later cannot answer for it.
  for (const [rpc, seen] of Object.entries(observed.byRpc()))
    if (!CHILD_CALLS.has(rpc))
      expect({ rpc, named: seen.filter((caller) => caller !== aId) }).toEqual({ rpc, named: [] });

  // ... and the same over the window in which the child is quiet and only A can call, for every
  // RPC including those three: whatever the child legitimately said while it was live, A may not
  // say here with its id either.
  for (const [rpc, seen] of Object.entries(observed.byRpc()))
    expect({
      rpc,
      since: seen.slice(beforeAlone[rpc] ?? 0).filter((caller) => caller !== aId),
    }).toEqual({ rpc, since: [] });

  // The three the child may name itself in are exercised in that window too, so the exemption above
  // cannot hide an A-side call made with the child's id: each of them has a call after the child
  // went quiet, and every one of those named A.
  expect(
    [...CHILD_CALLS]
      .filter((rpc) => (observed.byRpc()[rpc]?.length ?? 0) > (beforeAlone[rpc] ?? 0))
      .sort(),
  ).toEqual([...CHILD_CALLS].sort());

  // A third party is impossible too: over the whole run the only sessions named as callers are A
  // and the child A spawned, whose own calls name itself as any session does while it is live.
  expect(new Set(observed.callers())).toEqual(new Set([aId, childId]));

  expect(local.ownsB).toBe(false);
}, 180_000);

/** A session of its own object that A did not spawn: the stranger every tool is handed. */
async function sibling(owner: DurableObjectStub<Agent>) {
  const parent = await owner.createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a session");

  const spawned = await owner.spawnChild(parent.id, {
    content: "Sibling task, hosted on its own",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

/**
 * Spawn A, a worker in its own object, and let its first turn run: the scripted provider answers
 * each round with the next tool call, and with a plain answer once the queue is empty. A step is a
 * function of what the run has produced so far, because the child it spawns in its first round is
 * what the rounds after it name.
 */
async function drive(owner: DurableObjectStub<Agent>, content: string, bId: string) {
  const parent = await owner.createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a session");

  // The address a session hosted in `owner` answers to: the conversation id its spawn recorded as
  // A's parent, which is what a report to it must name.
  const parentAddress = String(
    await runInDurableObject(owner, (_, state) => state.storage.get(`session:${parent.id}`)),
  );

  const queue: ((ids: { readonly childId: string }) => {
    readonly name: string;
    readonly arguments: ToolArguments;
  })[] = [
    // spawn_task's only id-shaped input is its prompt: it must not become a caller either.
    () => ({
      name: "spawn_task",
      arguments: { prompt: `Say hi. This text names ${bId}.`, mode: "ask" },
    }),
    ({ childId }) => ({
      name: "send_to_session",
      arguments: { id: childId, message: "Go on" },
    }),
    ({ childId }) => ({ name: "task_status", arguments: { taskId: childId } }),
    ({ childId }) => ({ name: "cancel_task", arguments: { taskId: childId } }),
    // A stranger in an object of its own. A's root is the web app, so a status read of it is
    // allowed ("if every session were hosted in owner") and reaches `owner`'s general rung, made
    // with A's own id and never with the target's; a stop of it is main's refusal, and asks `owner`
    // nothing at all — a session in an object of its own is not one `owner` hosts.
    () => ({ name: "task_status", arguments: { taskId: bId } }),
    () => ({ name: "cancel_task", arguments: { taskId: bId } }),
    // A target `owner` could host as a conversation, which it does not: the one shape a stop from
    // here asks about, refused from `owner`'s own records and made with A's own id.
    () => ({ name: "cancel_task", arguments: { taskId: mintPublicId() } }),
    () => ({
      name: "send_to_session",
      arguments: { id: parentAddress, message: "Report to my parent" },
    }),
    // A stranger's id: refused before anything is forwarded, and never a caller.
    () => ({ name: "send_to_session", arguments: { id: bId, message: "Reach the other session" } }),
    () => ({ name: "dolly", arguments: { action: "read_session", session: bId } }),
    () => ({ name: "papercuts", arguments: { action: "log", message: "Identity drive papercut" } }),
    // The draft-state gate's cross-object authority: this session did not open this pull request,
    // so its own records refuse and `owner` is asked whether it is the opener's parent. It is not,
    // so the answer is today's refusal.
    () => ({
      name: "github",
      arguments: {
        operation: {
          action: "mark_pull_request_ready",
          repository: "example/project",
          number: 1,
        },
      },
    }),
  ];

  let next = 0;
  // The child the spawn round created, learned from its own answer and carried to later rounds:
  // each round's last tool output is its own, so it is remembered rather than re-read.
  let childId = "";

  mockFetch(async (_input, init) => {
    const { lastUser, lastOutput } = await modelRequest(init);

    if (!lastUser.includes(content)) return answer(NOTED);

    childId = /Spawned task `([^`]+)`/.exec(lastOutput ?? "")?.[1] ?? childId;

    const step = queue[next];

    next += 1;

    if (step === undefined) return answer("All done");

    const { name, arguments: args } = step({ childId });

    return toolCall(name, args);
  });

  const spawned = await owner.spawnChild(parent.id, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  await settled(home(spawned.id), spawned.id);

  return spawned.id;
}

/**
 * Every caller-carrying `owner`-side RPC of the inventory, spied on with its own signature, and
 * read for the caller identity it carries: the positional ones take it as their first argument,
 * the others in a named field of their single object argument. A method added to the inventory
 * fails here until it is watched, so the two lists cannot drift.
 */
function watch() {
  const first = {
    ownerAutomations: vi.spyOn(Agent.prototype, "ownerAutomations"),
    ownerMcp: vi.spyOn(Agent.prototype, "ownerMcp"),
    ownerMcpRefresh: vi.spyOn(Agent.prototype, "ownerMcpRefresh"),
    ownerRowOrigin: vi.spyOn(Agent.prototype, "ownerRowOrigin"),
    ownerRowPull: vi.spyOn(Agent.prototype, "ownerRowPull"),
    ownerPullAuthority: vi.spyOn(Agent.prototype, "ownerPullAuthority"),
    ownsChild: vi.spyOn(Agent.prototype, "ownsChild"),
    recordsChild: vi.spyOn(Agent.prototype, "recordsChild"),
    deliverFrom: vi.spyOn(Agent.prototype, "deliverFrom"),
    remoteChildDeliver: vi.spyOn(Agent.prototype, "remoteChildDeliver"),
    remoteChildStatus: vi.spyOn(Agent.prototype, "remoteChildStatus"),
    remoteChildStop: vi.spyOn(Agent.prototype, "remoteChildStop"),
    statusFrom: vi.spyOn(Agent.prototype, "statusFrom"),
    waitFrom: vi.spyOn(Agent.prototype, "waitFrom"),
    cancelFrom: vi.spyOn(Agent.prototype, "cancelFrom"),
    githubPrompt: vi.spyOn(Agent.prototype, "githubPrompt"),
    githubHandoff: vi.spyOn(Agent.prototype, "githubHandoff"),
    githubReviewEnded: vi.spyOn(Agent.prototype, "githubReviewEnded"),
  };

  const childReport = vi.spyOn(Agent.prototype, "childReport");
  const createChild = vi.spyOn(Agent.prototype, "createChildForSessionObject");
  const sessionFacts = vi.spyOn(Agent.prototype, "sessionFacts");
  const childRunFailed = vi.spyOn(Agent.prototype, "childRunFailed");
  const pullOwned = vi.spyOn(Agent.prototype, "pullOwned");
  const ownerPapercut = vi.spyOn(Agent.prototype, "ownerPapercut");
  const selfQueryFor = vi.spyOn(Agent.prototype, "selfQueryFor");

  const field = {
    childReport: () => childReport.mock.calls.map(([input]) => input.childPublicId),
    createChildForSessionObject: () =>
      createChild.mock.calls.map(([input]) => input.parentPublicId),
    sessionFacts: () => sessionFacts.mock.calls.map(([input]) => input.publicId),
    childRunFailed: () => childRunFailed.mock.calls.map(([input]) => input.childPublicId),
    pullOwned: () => pullOwned.mock.calls.map(([input]) => input.sessionPublicId),
    // Only a write is attributed to the caller's session; a read names no session at all.
    ownerPapercut: () =>
      ownerPapercut.mock.calls.flatMap(([call]) =>
        call.action === "log" || call.action === "logOnce" || call.action === "recordToolFailure"
          ? [call.worker]
          : [],
      ),
    selfQueryFor: () => selfQueryFor.mock.calls.map(([input]) => input.caller),
  };

  const positional = () =>
    Object.fromEntries(
      Object.entries(first).map(([rpc, spy]) => [rpc, spy.mock.calls.map(([value]) => value)]),
    );

  expect([...Object.keys(first), ...Object.keys(field)].sort()).toEqual(CALLER_RPCS);

  /** Every caller value each watched RPC was given, by RPC name. */
  const byRpc = () => ({
    ...positional(),
    ...Object.fromEntries(Object.entries(field).map(([rpc, read]) => [rpc, read()])),
  });

  return {
    /** Every caller value each watched RPC was given, by RPC name. */
    byRpc,
    /** How many calls each watched RPC had received, to slice a window out of `byRpc`. */
    counts: () =>
      Object.fromEntries(Object.entries(byRpc()).map(([rpc, seen]) => [rpc, seen.length])),
    /**
     * Every `remoteChildStatus` call seen so far, as the caller and the child it named: the one RPC
     * several tools share, so its calls are attributed one by one.
     */
    remoteChildStatus: () =>
      first.remoteChildStatus.mock.calls.map(([caller, target]) => ({ caller, target })),
    /** The RPCs of the inventory that carried `id` where the caller identity goes. */
    with: (id: string) =>
      Object.entries(byRpc()).flatMap(([rpc, seen]) => (seen.includes(id) ? [rpc] : [])),
    /** Every caller value a watched call carried, in no particular order. */
    callers: () => Object.values(byRpc()).flat(),
  };
}

/**
 * The sessions A spawned, read from the edges A wrote in its own storage (`child-parent:`): the
 * only other sessions whose own calls can appear in this run, each naming itself as any session
 * does.
 */
async function spawnedBy(stub: DurableObjectStub<Agent>) {
  const keys = await runInDurableObject(stub, async (_, state) => [
    ...(await state.storage.list({ prefix: "child-parent:" })).keys(),
  ]);

  return keys.map((key) => key.slice("child-parent:".length));
}

/** The object that hosts a session: its home, named by the public id `owner` minted. */
function home(publicId: string) {
  return env.AGENT.getByName(sessionObjectNameOf(publicId));
}

/**
 * A real session object that has adopted: its own stored identity is what `callerName()` reads, and
 * what a call site hands `owner` as the caller. It runs nothing, so no model is reached: the
 * review-end RPC answers from `owner`'s own records alone.
 */
async function adoptedSession() {
  const publicId = mintPublicId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
  const adopted = await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  if ("error" in adopted) throw new Error(`adoption refused: ${adopted.error}`);

  return { publicId, stub };
}

/**
 * Record that `thread`'s session lives in an object of its own, as the creation path does before its
 * publication: the `GitHubThreads` record with `publicId` and no conversation. It is the only thing
 * `owner` authorises a review end by; `waitingOn` names the thread whose end this review waits for,
 * the record an accepted end nudges that session's object by.
 */
function recordReviewThread(thread: string, publicId: string, waitingOn?: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), (agent: Agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);
      const record: GitHubThreadRecord = { publicId, events: {} };

      if (waitingOn !== undefined) record.previous = waitingOn;

      state.threads[thread] = record;
    }, BACKGROUND_CONTEXT),
  );
}

/** The tool results a session's run was handed, as the model read them. */
async function toolResults(stub: DurableObjectStub<Agent>, publicId: string) {
  const text = await stub.transcript(publicId);

  if (text === undefined) throw new Error(`no transcript for ${publicId}`);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));

  return snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) =>
      message.role === "toolResult"
        ? [{ tool: message.toolName ?? "", text: messageText(message) }]
        : [],
    );
}

/** Wait until a session's run has ended, having answered: its last model message is an assistant's. */
async function settled(stub: DurableObjectStub<Agent>, publicId: string) {
  await expect
    .poll(
      async () => {
        const text = await stub.transcript(publicId);

        if (text === undefined) return "no transcript";

        const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));
        const model = snapshot.entries.flatMap((entry) => entry.model ?? []);

        return model.at(-1)?.role ?? "empty";
      },
      { timeout: 60_000, interval: 100 },
    )
    .toBe("assistant");
}

/** A Codex Responses request's latest user message and tool result, as the script reads them. */
async function modelRequest(init: RequestInit | undefined) {
  const request = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(await new Response(init?.body).text());

  const users = request.input.flatMap((item) =>
    Option.toArray(
      Schema.decodeUnknownOption(
        Schema.Struct({ role: Schema.Literal("user"), content: Schema.Unknown }),
      )(item),
    ),
  );

  const outputs = request.input.flatMap((item) =>
    Option.toArray(
      Schema.decodeUnknownOption(
        Schema.Struct({ type: Schema.Literal("function_call_output"), output: Schema.String }),
      )(item),
    ),
  );

  return {
    lastUser: JSON.stringify(users.at(-1)?.content ?? ""),
    lastOutput: outputs.at(-1)?.output,
  };
}

/** This object's key-value storage: its adoption records, settings and marks. */
function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** The conversations one object's storage holds, through the same store Pi reads. */
function conversations(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent: Agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

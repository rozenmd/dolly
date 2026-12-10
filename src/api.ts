import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { rpc } from "./operations";
import { agentFor, routedRead, routedWrite, sessionHasHome } from "./session-home";
import type { ChildRequest, ChildMessage, NewSession, SessionSettings } from "./models";
import type { SessionUpdate } from "./session-contracts";
import type { PromptDocument } from "./documents";
import type { PromptFile } from "./files";
import type { PromptImage } from "./images";
import type { Env } from "./env";
import type { LoginCallback } from "./chatgpt-login";
import type { WorkspaceRequest } from "./workspace";

function makeAgentApi(env: Env) {
  const agent = env.AGENT.getByName("owner");

  // Only what a session object can serve from its own storage is routed to the object that serves
  // that session (session-home.ts): its transcript, history, prompts, a new message and abort; the
  // sidebar choices it owns (archive, "keep in sidebar", pin, seen, a title, its model settings),
  // which it writes to its own metadata and pushes back as fresh facts; its child registry, which is
  // the parent's own document; and the queue and its order, the scheduler, the CI wait and the
  // workspace. The reads retry once on the home when a stale cached "no homes" made `owner` answer
  // not-found. A message, an abort, those setters and every queue, schedule, wait, workspace and
  // child change are writes: they must reach the object that hosts the session, so they never trust
  // the per-session "no home". `sessionRow` is the exception that stays on `owner`: a homed
  // session's row is the one its own object pushed there, so `owner` answers it from those facts
  // instead of its own records (see `sessionRow` below). Nothing per-session is left on `owner` for
  // a homed session to be refused from: `index.ts`'s `refusedRoutes` is empty.
  return {
    startLogin: rpc("agent.login.start", async () => await agent.startLogin()),
    loginStatus: rpc("agent.login.status", async () => await agent.loginStatus()),
    completeLogin: Effect.fn("AgentApi.completeLogin")((input: typeof LoginCallback.Type) =>
      rpc("agent.login.complete", async () => await agent.completeLogin(input)),
    ),
    logout: rpc("agent.logout", async () => await agent.logout()),
    createSession: Effect.fn("AgentApi.createSession")((input: typeof NewSession.Type) =>
      rpc("agent.session.create", async () => await agent.createSession(input)),
    ),
    // The sidebar's per-session choices (archive, "keep in sidebar", pin, seen) and a rename are
    // the session's own metadata: the object that hosts it writes them and pushes fresh facts, so a
    // homed session's choice is applied where its row is built, never in a second copy here. Each is
    // a setter, so a retry after a stale "no homes" is safe (session-home.ts `routedWrite`).
    updateSession: Effect.fn("AgentApi.updateSession")(
      (id: string, input: typeof SessionUpdate.Type) =>
        rpc(
          "agent.sessions.update",
          async () => await routedWrite(env, id, (agent) => agent.updateSession(id, input)),
        ),
    ),
    renameSession: Effect.fn("AgentApi.renameSession")((id: string, title: string) =>
      rpc(
        "agent.sessions.rename",
        async () => await routedWrite(env, id, (agent) => agent.renameSession(id, title)),
      ),
    ),
    configureSession: Effect.fn("AgentApi.configureSession")(
      (id: string, settings: typeof SessionSettings.Type) =>
        rpc(
          "agent.session.configure",
          async () => await routedWrite(env, id, (agent) => agent.configureSession(id, settings)),
        ),
    ),
    // The child registry is the parent's own document: it lives in the object that hosts the
    // parent, so a session with a home answers these from its own object instead of `owner` (which
    // would describe a different, colliding local conversation). A spawn and a follow-up are
    // writes: they must reach the object that hosts the parent, never a cached "no homes".
    children: Effect.fn("AgentApi.children")((id: string) =>
      rpc("agent.children", async () => await routedRead(env, id, (agent) => agent.children(id))),
    ),
    spawnChild: Effect.fn("AgentApi.spawnChild")((id: string, input: typeof ChildRequest.Type) =>
      rpc(
        "agent.child.spawn",
        async () => await (await agentFor(env, id, { write: true })).spawnChild(id, input),
      ),
    ),
    sendChild: Effect.fn("AgentApi.sendChild")(
      (id: string, childId: string, input: typeof ChildMessage.Type) =>
        rpc(
          "agent.child.send",
          async () =>
            await (await agentFor(env, id, { write: true })).sendChild(id, childId, input),
        ),
    ),
    childStatus: Effect.fn("AgentApi.childStatus")((id: string, childId: string) =>
      rpc(
        "agent.child.status",
        async () => await routedRead(env, id, (agent) => agent.childStatus(id, childId)),
      ),
    ),
    transcript: Effect.fn("AgentApi.transcript")((id: string) =>
      rpc(
        "agent.transcript",
        async () => await routedRead(env, id, (agent) => agent.transcript(id)),
      ),
    ),
    sessionRow: Effect.fn("AgentApi.sessionRow")((id: string) =>
      rpc("agent.session.row", async () =>
        // A session that has a home reads the row its own object pushed to `owner`
        // (`remoteSessionRow`), never `owner`'s row for the local conversation that shares its id;
        // a homed session with no facts yet is not-found, not somebody else's row. A session
        // without a home is unchanged. The gate is the same one the refusal middleware makes.
        (await sessionHasHome(env, id))
          ? await agent.remoteSessionRow(id)
          : await agent.sessionRow(id),
      ),
    ),
    history: Effect.fn("AgentApi.history")((id: string, through: number, limit: number) =>
      rpc(
        "agent.history",
        async () => await routedRead(env, id, (agent) => agent.history(id, through, limit)),
      ),
    ),
    prompts: Effect.fn("AgentApi.prompts")((id: string, through: number) =>
      rpc(
        "agent.prompts",
        async () => await routedRead(env, id, (agent) => agent.prompts(id, through)),
      ),
    ),
    prompt: Effect.fn("AgentApi.prompt")(
      (
        id: string,
        content: string,
        requestId: string,
        images?: readonly PromptImage[],
        documents?: readonly PromptDocument[],
        files?: readonly PromptFile[],
      ) =>
        rpc(
          "agent.prompt",
          async () =>
            await (
              await agentFor(env, id, { write: true })
            ).prompt(id, content, requestId, images, documents, files),
        ),
    ),
    scheduledPrompts: Effect.fn("AgentApi.scheduledPrompts")((id: string) =>
      rpc(
        "agent.schedule.list",
        async () => await routedRead(env, id, (agent) => agent.scheduledPrompts(id)),
      ),
    ),
    schedulePrompt: Effect.fn("AgentApi.schedulePrompt")(
      (id: string, input: { content: string; at: string; requestId: string }) =>
        rpc(
          "agent.schedule.create",
          async () => await (await agentFor(env, id, { write: true })).schedulePrompt(id, input),
        ),
    ),
    cancelScheduledPrompt: Effect.fn("AgentApi.cancelScheduledPrompt")(
      (id: string, scheduleId: string) =>
        rpc(
          "agent.schedule.cancel",
          async () =>
            await (await agentFor(env, id, { write: true })).cancelScheduledPrompt(id, scheduleId),
        ),
    ),
    ciWait: Effect.fn("AgentApi.ciWait")((id: string) =>
      rpc("agent.ci-wait.read", async () => await routedRead(env, id, (agent) => agent.ciWait(id))),
    ),
    cancelCiWait: Effect.fn("AgentApi.cancelCiWait")((id: string) =>
      rpc(
        "agent.ci-wait.cancel",
        async () => await (await agentFor(env, id, { write: true })).cancelCiWait(id),
      ),
    ),
    abort: Effect.fn("AgentApi.abort")((id: string) =>
      rpc("agent.abort", async () => await (await agentFor(env, id, { write: true })).abort(id)),
    ),
    steerQueued: Effect.fn("AgentApi.steerQueued")((id: string, submissionId: number) =>
      rpc(
        "agent.queue.steer",
        async () => await (await agentFor(env, id, { write: true })).steerQueued(id, submissionId),
      ),
    ),
    interruptQueued: Effect.fn("AgentApi.interruptQueued")((id: string, submissionId: number) =>
      rpc(
        "agent.queue.interrupt",
        async () =>
          await (await agentFor(env, id, { write: true })).interruptQueued(id, submissionId),
      ),
    ),
    withdrawQueued: Effect.fn("AgentApi.withdrawQueued")((id: string, submissionId: number) =>
      rpc(
        "agent.queue.withdraw",
        async () =>
          await (await agentFor(env, id, { write: true })).withdrawQueued(id, submissionId),
      ),
    ),
    editQueued: Effect.fn("AgentApi.editQueued")((id: string, submissionId: number) =>
      rpc(
        "agent.queue.edit",
        async () => await (await agentFor(env, id, { write: true })).editQueued(id, submissionId),
      ),
    ),
    reorderQueue: Effect.fn("AgentApi.reorderQueue")((id: string, order: readonly number[]) =>
      rpc(
        "agent.queue.reorder",
        async () => await (await agentFor(env, id, { write: true })).reorderQueue(id, order),
      ),
    ),
    workspace: Effect.fn("AgentApi.workspace")((id: string, input: typeof WorkspaceRequest.Type) =>
      rpc(
        "agent.workspace",
        async () => await (await agentFor(env, id, { write: true })).workspace(id, input),
      ),
    ),
  };
}

export class AgentApi extends Context.Service<AgentApi, ReturnType<typeof makeAgentApi>>()(
  "dolly/AgentApi",
) {
  static readonly layer = (env: Env) => Layer.sync(AgentApi, () => makeAgentApi(env));
}

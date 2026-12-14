import { Hono, type Context } from "hono";
import { INSTRUCTION_CONTEXT_VERSION, instructionRpcMissing } from "./instruction-context";
import { routedRead, routedWrite } from "./session-home";
import { isLocalConversationId, parsePublicId } from "./session-id";
import type { Env } from "./env";

export const instructionContextRoutes = new Hono<{ Bindings: Env }>();

type RouteContext = Context<{ Bindings: Env }>;

const version = INSTRUCTION_CONTEXT_VERSION;

const notApplied = {
  status: "not-applied",
  sections: [],
  reason: "The hosting build does not apply owner instruction files.",
};

const unsupportedReset = {
  status: "not-applied",
  error: "The hosting build does not support instruction context reset.",
};

const valid = (id: string) => isLocalConversationId(id) || parsePublicId(id) !== undefined;

instructionContextRoutes.get("/api/instructions/effective", async (c) => {
  const id = c.req.query("session");

  if (id === undefined || !valid(id)) return c.json({ error: "A valid session is required" }, 400);
  c.header("Cache-Control", "no-store");

  try {
    const answer = await routedRead(c.env, id, (agent) =>
      agent.effectiveInstructionContext(id, version),
    );

    if (answer === undefined) return c.json({ error: "Session not found" }, 404);

    return c.json(answer.status === "not-applied" && !("sections" in answer) ? notApplied : answer);
  } catch (error) {
    if (error instanceof Error && instructionRpcMissing(error)) return c.json(notApplied);

    return c.json({ error: "Instruction context unavailable" }, 503);
  }
});

async function scopeAddress(c: RouteContext, scope: string) {
  if (scope === "global") return undefined;

  const key =
    scope === "chief" ? await c.env.AGENT.getByName("owner").instructionScopeKey(scope) : scope;

  const id = key?.replace(/^(?:orchestrator:|local-|object-)/, "");

  return id !== undefined && valid(id) ? id : undefined;
}

async function contextRoute(c: RouteContext, reset: boolean) {
  c.header("Cache-Control", "no-store");

  try {
    const id = await scopeAddress(c, c.req.param("scope") ?? "");

    if (id === undefined) return c.json({ error: "No session for this scope" }, 404);

    const answer = await (reset ? routedWrite : routedRead)(c.env, id, (agent) =>
      agent.instructionContext(id, version, reset),
    );

    if (answer === undefined) return c.json({ error: "Session not found" }, 404);

    return answer.status === "not-applied" ? c.json(unsupportedReset, 409) : c.json(answer);
  } catch (error) {
    if (error instanceof Error && instructionRpcMissing(error))
      return c.json(unsupportedReset, 409);

    return c.json({ error: "Instruction context unavailable" }, 503);
  }
}

instructionContextRoutes.post("/api/instructions/:scope/reset", (c) => contextRoute(c, true));

instructionContextRoutes.get("/api/instructions/:scope/context", (c) => contextRoute(c, false));

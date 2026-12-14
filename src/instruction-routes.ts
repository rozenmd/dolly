import { Hono, type Context } from "hono";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import {
  GLOBAL_SCOPE_KEY,
  InstructionFile,
  InstructionRevisionId,
  InstructionScope,
  RestoreInstruction,
  WriteInstruction,
  filesForScopeKey,
  readFile,
  readRevision,
  restoreFile,
  revisionPage,
  textLimit,
  writeFile,
  type InstructionDirectory,
  type InstructionScopeKey,
} from "./instructions";
import { canonicalSessionId } from "./session-id";

export const instructionRoutes = new Hono<{ Bindings: Env }>();

export const isInstructionPath = (path: string) =>
  path === "/api/instructions" || path.startsWith("/api/instructions/");

type EditorContext = Context<{ Bindings: Env }>;

type Target = { scopeKey: InstructionScopeKey; file: InstructionFile };

type Answer = {
  kind: "not-found" | "unavailable" | "invalid" | "too-large";
};

const owner = (c: EditorContext) => c.env.AGENT.getByName("owner");

function errorResponse(c: EditorContext, error: Answer, file?: InstructionFile) {
  switch (error.kind) {
    case "not-found":
      return c.json({ error: "Instruction file or revision not found" }, 404);
    case "unavailable":
      return c.json({ error: "Instruction storage unavailable" }, 503);
    case "invalid":
      return c.json({ error: "Invalid instruction input" }, 400);
    case "too-large":
      return c.json(
        { error: `Instruction text exceeds ${textLimit(file ?? "AGENTS")} UTF-8 bytes` },
        413,
      );
  }
}

instructionRoutes.get("/api/instructions", async (c) => {
  try {
    const scopes: (typeof InstructionDirectory.Type.scopes)[number][] = [];

    const directory = [
      {
        scope: "global",
        kind: "global",
        title: "Global",
        archived: false,
        scopeKey: GLOBAL_SCOPE_KEY,
      } as const,
      ...(await owner(c).instructionLeaders()),
    ];

    for (const { scopeKey, ...entry } of directory) {
      const files: Partial<Record<InstructionFile, { revisionId: string | null }>> = {};

      const results = await Promise.all(
        filesForScopeKey(scopeKey).map(async (file) => ({
          file,
          result: await readFile(c.env, scopeKey, file),
        })),
      );

      for (const { file, result } of results) {
        if (result.kind !== "ok") return errorResponse(c, result);

        files[file] = { revisionId: result.head?.revisionId ?? null };
      }

      scopes.push({ ...entry, files });
    }

    return c.json({ scopes });
  } catch {
    return errorResponse(c, { kind: "unavailable" });
  }
});

async function target(c: EditorContext): Promise<Target | Answer> {
  const scope = c.req.param("scope");
  const file = c.req.param("file");

  if (!Schema.is(InstructionFile)(file) || !Schema.is(InstructionScope)(scope))
    return { kind: "not-found" };

  try {
    const canonical = scope.startsWith("orchestrator:")
      ? `orchestrator:${canonicalSessionId(scope.slice("orchestrator:".length))}`
      : scope;

    const scopeKey =
      canonical === "global"
        ? GLOBAL_SCOPE_KEY
        : (await owner(c).instructionLeaders(canonical)).find(
            (leader) => leader.scope === canonical,
          )?.scopeKey;

    if (scopeKey === undefined || !filesForScopeKey(scopeKey).includes(file))
      return { kind: "not-found" };

    return { scopeKey, file };
  } catch {
    return { kind: "unavailable" };
  }
}

const fileRoute = "/api/instructions/:scope/:file";

instructionRoutes.get(fileRoute, async (c) => {
  const resolved = await target(c);

  if ("kind" in resolved) return errorResponse(c, resolved);

  const result = await readFile(c.env, resolved.scopeKey, resolved.file);

  return result.kind === "ok" ? c.json({ head: result.head }) : errorResponse(c, result);
});

const actor = { kind: "owner" } as const;

instructionRoutes.put(fileRoute, async (c) => {
  const resolved = await target(c);

  if ("kind" in resolved) return errorResponse(c, resolved);

  const input = Schema.decodeUnknownOption(WriteInstruction, { onExcessProperty: "error" })(
    await c.req.json().catch(() => undefined),
  );

  if (Option.isNone(input)) return errorResponse(c, { kind: "invalid" });

  const result = await writeFile(c.env, resolved.scopeKey, resolved.file, {
    ...input.value,
    actor,
  });

  if (result.kind === "ok" || result.kind === "conflict")
    return c.json({ head: result.head }, result.kind === "ok" ? 200 : 409);

  return errorResponse(c, result, resolved.file);
});

instructionRoutes.get(`${fileRoute}/revisions`, async (c) => {
  const resolved = await target(c);

  if ("kind" in resolved) return errorResponse(c, resolved);

  const cursor = c.req.query("cursor");

  if (cursor !== undefined && !Schema.is(InstructionRevisionId)(cursor))
    return errorResponse(c, { kind: "invalid" });

  const result = await revisionPage(c.env, resolved.scopeKey, resolved.file, cursor);

  return result.kind === "ok"
    ? c.json({ revisions: result.revisions, next: result.next })
    : errorResponse(c, result);
});

instructionRoutes.get(`${fileRoute}/revisions/:revision`, async (c) => {
  const resolved = await target(c);

  if ("kind" in resolved) return errorResponse(c, resolved);

  const revision = c.req.param("revision");

  if (!Schema.is(InstructionRevisionId)(revision)) return errorResponse(c, { kind: "not-found" });

  const result = await readRevision(c.env, resolved.scopeKey, resolved.file, revision);

  return result.kind === "ok" ? c.json(result.revision) : errorResponse(c, result);
});

instructionRoutes.post(`${fileRoute}/restore`, async (c) => {
  const resolved = await target(c);

  if ("kind" in resolved) return errorResponse(c, resolved);

  const input = Schema.decodeUnknownOption(RestoreInstruction, { onExcessProperty: "error" })(
    await c.req.json().catch(() => undefined),
  );

  if (Option.isNone(input)) return errorResponse(c, { kind: "invalid" });

  const result = await restoreFile(c.env, resolved.scopeKey, resolved.file, {
    ...input.value,
    actor,
  });

  if (result.kind === "ok" || result.kind === "conflict")
    return c.json({ head: result.head }, result.kind === "ok" ? 200 : 409);

  return errorResponse(c, result, resolved.file);
});

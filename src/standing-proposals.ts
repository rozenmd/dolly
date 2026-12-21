import * as Schema from "effect/Schema";
import {
  chatConnection,
  connectionProposalProblem,
  type ConnectionsToolInput,
} from "./connections-tool";
import type { McpConnection } from "./mcp";
import { redact } from "./diagnostics";
import { readFile, readRevision, scopeKeyForAddress, textLimit, writeFile } from "./instructions";
import type { SessionMetadata } from "./model-defaults";
import type { ScopeOperation } from "./self-query";
import {
  SCOPE_DESCRIPTION_MAX,
  ScopeDescription,
  type ProposalDecision,
} from "./session-contracts";

type Proposal = NonNullable<NonNullable<SessionMetadata["standingProposals"]>["scope"]>;

type Input = {
  env: Parameters<typeof readFile>[0];
  storage: DurableObjectStorage;
  key: string;
  metadata: SessionMetadata | undefined;
  target: string;
  operation: ScopeOperation | undefined;
  proposedBy: string | undefined;
  decision: typeof ProposalDecision.Type | undefined;
  secrets: readonly string[];
};

const stale = {
  error: "This proposal is no longer current. Reopen the review and try again.",
} as const;

const unchanged = { unchanged: true, message: "Nothing changed or was written." } as const;

function status(metadata: SessionMetadata | undefined, kind: Proposal["kind"]) {
  const pending = metadata?.standingProposals?.[kind];

  return pending?.kind === kind
    ? { status: "pending", at: pending.proposedAt }
    : (metadata?.proposalOutcomes?.[kind] ?? null);
}

function preview(proposal: Proposal, text: string, current: string | null) {
  const { id, kind, mode, proposedBy, proposedAt } = proposal;

  return { proposal: { id, kind, mode, proposedBy, proposedAt, text, current } };
}

function pending(proposal: Proposal, replaced: Proposal | undefined) {
  return {
    message: [
      "Pending the owner's Apply in Settings or on the session banner. Changes take effect on the target's next model request assembled after Apply.",
      ...(replaced
        ? [
            `This replaced the pending ${replaced.kind === "scope" ? "scope" : "AGENTS"} proposal for this session.`,
          ]
        : []),
    ].join(" "),
    proposalStatus: { status: "pending", at: proposal.proposedAt },
    ...(replaced && { replacedProposal: { kind: replaced.kind, proposedAt: replaced.proposedAt } }),
  };
}

function outcome(
  metadata: SessionMetadata,
  proposal: Pick<Proposal, "id"> & { kind: (typeof ProposalDecision.Type)["kind"] },
  status: "dismissed" | "applied",
  at = Date.now(),
) {
  const standingProposals = { ...metadata.standingProposals };

  delete standingProposals[proposal.kind];

  return {
    ...metadata,
    standingProposals,
    proposalOutcomes: { ...metadata.proposalOutcomes, [proposal.kind]: { status, at } },
  };
}

export function scopeSaveResult(metadata: SessionMetadata, secrets: readonly string[]) {
  const { scopeDescription, scopeChange } = metadata;

  return {
    scopeDescription: scopeDescription ?? "",
    scopeChange:
      scopeChange && scopeChange.current === scopeDescription
        ? {
            previous: scopeChange.previous === null ? null : redact(scopeChange.previous, secrets),
            updatedBy: scopeChange.updatedBy,
            updatedAt: scopeChange.updatedAt,
          }
        : null,
  };
}

export function standingProposal(input: Input) {
  switch (input.operation?.kind ?? input.decision?.kind ?? "scope") {
    case "scope":
      return scopeProposal(input);
    case "instructions":
      return instructionProposal(input);
    default:
      return { error: "Unsupported standing proposal kind." } as const;
  }
}

function currentProposal(
  metadata: SessionMetadata | undefined,
  kind: Proposal["kind"],
  target: string,
) {
  const proposed = metadata?.standingProposals?.[kind];

  return proposed?.kind === kind && proposed.target === target ? proposed : undefined;
}

function makeProposal(
  target: string,
  kind: Proposal["kind"],
  mode: Proposal["mode"],
  base: string | null,
  text: string,
  proposedBy: string,
): Proposal {
  return {
    id: crypto.randomUUID(),
    kind,
    mode,
    target,
    base,
    text,
    proposedBy,
    proposedAt: Date.now(),
  };
}

async function scopeProposal({
  storage,
  key,
  target,
  operation,
  proposedBy,
  decision,
  secrets,
}: Input) {
  return storage.transaction(async (tx) => {
    const metadata = await tx.get<SessionMetadata>(key);
    const base = metadata?.scopeDescription ?? null;
    const current = base === null ? null : redact(base, secrets);
    const proposal = currentProposal(metadata, "scope", target);

    if (operation?.operation === "read")
      return { scopeDescription: current, proposalStatus: status(metadata, "scope") };

    if (operation?.operation === "update" && proposedBy) {
      const text = operation.text.trim();
      const prefix = operation.mode === "append" && base !== null ? `${base} ` : "";
      const candidate = prefix + text;
      const masked = redact(prefix + redact(text, secrets), secrets);

      if (!masked.startsWith(prefix))
        return {
          error: "Appending would redact the existing scope. Propose a replacement instead.",
        } as const;

      if (!text || !Schema.is(ScopeDescription)(candidate) || !Schema.is(ScopeDescription)(masked))
        return {
          error: `Scope must be a non-empty single line of at most ${SCOPE_DESCRIPTION_MAX} characters.`,
        } as const;

      if (masked === current || (proposal?.base === base && proposal.text === masked))
        return unchanged;

      const standingProposal = makeProposal(
        target,
        "scope",
        operation.mode,
        base,
        masked,
        proposedBy,
      );

      await tx.put(key, {
        archived: false,
        ...metadata,
        standingProposals: { ...metadata?.standingProposals, scope: standingProposal },
      });

      return pending(standingProposal, proposal);
    }

    if (decision?.action === "read")
      return proposal
        ? preview(proposal, redact(proposal.text, secrets), current)
        : { proposal: null };

    if (
      !decision ||
      !metadata ||
      !proposal ||
      proposal.id !== decision.id ||
      decision.text !== redact(proposal.text, secrets)
    )
      return stale;

    if (decision.action === "dismiss") {
      await tx.put(key, outcome(metadata, proposal, "dismissed"));

      return { proposal: null };
    }

    if (base !== proposal.base || decision.text !== proposal.text) return stale;
    const at = Math.max(Date.now(), (metadata.scopeChange?.updatedAt ?? 0) + 1);

    const next: SessionMetadata = {
      ...outcome(metadata, proposal, "applied", at),
      scopeDescription: proposal.text,
      ...(!base && { legacyScope: true }),
      scopeChange: {
        previous: current,
        current: proposal.text,
        updatedAt: at,
        updatedBy: proposal.proposedBy,
      },
    };

    await tx.put(key, next);

    return { proposal: null, ...scopeSaveResult(next, secrets) };
  });
}

async function instructionProposal({
  env,
  storage,
  key,
  metadata,
  target,
  operation,
  proposedBy,
  decision,
  secrets,
}: Input) {
  const scope = scopeKeyForAddress(target);
  const proposal = currentProposal(metadata, "instructions", target);

  if (scope === undefined)
    return { error: "The target does not have AGENTS instructions." } as const;

  if (decision?.action === "read" && !proposal) return { proposal: null };

  if (decision && decision.action !== "read" && proposal?.id !== decision.id) return stale;
  const result = await readFile(env, scope, "AGENTS");

  if (result.kind !== "ok") return { error: "AGENTS could not be read. Try again." } as const;
  const base = result.head?.revisionId ?? null;
  const current = result.head?.text ?? null;
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

  const tooLarge = {
    error: `The resulting AGENTS file exceeds ${textLimit("AGENTS")} UTF-8 bytes.`,
  } as const;

  const append = (before: string | null, section: string) =>
    before ? `${before}\n\n${section}` : section;

  if (operation?.operation === "read")
    return {
      revisionId: base,
      exists: base !== null,
      bytes: bytes(current ?? ""),
      proposalStatus: status(metadata, "instructions"),
    };

  if (operation?.operation === "update" && proposedBy) {
    if (operation.mode !== "append")
      return {
        error:
          "The chief can only propose appending to AGENTS. Edit or remove existing instructions in Settings.",
      } as const;
    const section = redact(operation.text.trim(), secrets);

    if (!section || (proposal?.base === base && proposal.text === section)) return unchanged;

    if (bytes(append(current, section)) > textLimit("AGENTS")) return tooLarge;

    const standingProposal = makeProposal(
      target,
      "instructions",
      "append",
      base,
      section,
      proposedBy,
    );

    return storage.transaction(async (tx) => {
      const latest = await tx.get<SessionMetadata>(key);

      await tx.put(key, {
        archived: false,
        ...latest,
        standingProposals: { ...latest?.standingProposals, instructions: standingProposal },
      });

      return pending(standingProposal, latest?.standingProposals?.instructions);
    });
  }

  if (!proposal || !decision) return stale;

  const finish = (state: "dismissed" | "applied") =>
    storage.transaction(async (tx) => {
      const latest = await tx.get<SessionMetadata>(key);

      if (latest?.standingProposals?.instructions?.id === proposal.id)
        await tx.put(key, outcome(latest, proposal, state));
    });

  const section = redact(proposal.text, secrets);

  const former =
    base !== proposal.base && proposal.base !== null
      ? await readRevision(env, scope, "AGENTS", proposal.base)
      : undefined;

  if (former && former.kind !== "ok")
    return { error: "The base AGENTS revision could not be read. Try again." } as const;
  const before = former?.revision.text ?? (base === proposal.base ? current : null);
  const after = append(before, section);

  if (decision.action === "read") return preview(proposal, after, current);

  if (decision.text !== after) return stale;

  if (decision.action === "dismiss") {
    await finish(base === proposal.id ? "applied" : "dismissed");

    return { proposal: null };
  }

  if (section !== proposal.text) return stale;

  if (base !== proposal.id) {
    if (base !== proposal.base) return stale;

    if (bytes(after) > textLimit("AGENTS")) return tooLarge;

    const saved = await writeFile(env, scope, "AGENTS", {
      base,
      text: after,
      revisionId: proposal.id,
      actor: { kind: "agent", session: proposal.proposedBy },
      reason: "Owner applied chief's AGENTS append proposal",
    });

    if (saved.kind === "conflict") return stale;

    if (saved.kind !== "ok") return { error: "AGENTS could not be saved. Try again." } as const;
  }

  await finish("applied");

  return { proposal: null };
}

export function dismissConnectionProposal(metadata: SessionMetadata) {
  const pending = metadata.standingProposals?.connection;

  return pending ? outcome(metadata, pending, "dismissed") : metadata;
}

export async function proposeConnection({
  storage,
  key,
  input,
  proposedBy,
  secrets,
  check,
}: Pick<Input, "storage" | "key" | "secrets"> & {
  input: ConnectionsToolInput;
  proposedBy: string;
  check: (name: string, url: string) => Promise<{ error: string } | undefined>;
}) {
  const candidate = chatConnection(input);

  if ("error" in candidate) return candidate;
  const { name, url } = candidate;
  const error = connectionProposalProblem(name, url, secrets);

  if (error) return { error };

  const refused = await check(name, url);

  if (refused) return refused;

  return storage.transaction(async (tx) => {
    const metadata = await tx.get<SessionMetadata>(key);

    if (metadata?.archived) return { error: "Archived sessions cannot propose connections." };
    const replaced = metadata?.standingProposals?.connection;

    const proposal = {
      id: crypto.randomUUID(),
      kind: "connection",
      name,
      url,
      proposedBy,
      proposedAt: Date.now(),
    } as const;

    await tx.put(key, {
      archived: false,
      ...metadata,
      standingProposals: { ...metadata?.standingProposals, connection: proposal },
    });

    return {
      message: `Pending the owner's Apply on this session's banner. No server was saved or contacted.${replaced ? " This replaced the pending connection proposal for this session." : ""}`,
      proposalStatus: { status: "pending", at: proposal.proposedAt },
      ...(replaced && {
        replacedProposal: { kind: replaced.kind, proposedAt: replaced.proposedAt },
      }),
    };
  });
}

export async function decideConnection({
  storage,
  key,
  metadata,
  decision,
  secrets,
  save,
}: Pick<Input, "storage" | "key" | "metadata" | "secrets"> & {
  decision: typeof ProposalDecision.Type;
  save: (
    name: string,
    url: string,
  ) => Promise<
    | { error: string }
    | { ok: true; alreadySaved?: true; server?: McpConnection; next?: string }
    | undefined
  >;
}) {
  const proposal = metadata?.standingProposals?.connection;

  if (
    !proposal ||
    (decision.action !== "read" && (decision.id !== proposal.id || decision.text !== proposal.url))
  )
    return decision.action === "read" ? { proposal: null } : stale;

  const finish = (state: "dismissed" | "applied") =>
    storage.transaction(async (tx) => {
      const latest = await tx.get<SessionMetadata>(key);

      if (latest?.standingProposals?.connection?.id === proposal.id)
        await tx.put(key, outcome(latest, proposal, state));
    });

  if (decision.action === "dismiss") {
    await finish("dismissed");

    return { proposal: null };
  }

  if (metadata?.archived) return decision.action === "read" ? { proposal: null } : stale;
  const { name, url } = proposal;
  const candidate = chatConnection({ action: "add", name, url });

  if (
    "error" in candidate ||
    candidate.name !== name ||
    candidate.url !== url ||
    connectionProposalProblem(name, url, secrets)
  )
    return stale;

  if (decision.action === "read") return { proposal: { ...proposal, host: new URL(url).host } };

  const saved = await save(name, url);

  if (!saved) return { error: "The connection could not be saved." };

  if ("error" in saved) return saved;
  await finish("applied");

  return {
    proposal: null,
    connection: {
      name,
      alreadySaved: saved.alreadySaved,
      status: saved.server?.status,
      next: saved.next,
    },
  };
}

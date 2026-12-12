import type { PublicSessionId } from "./session-id";

export const SESSION_ORIGIN_PREFIX = "session-origin:";

export function sessionOriginKey(publicId: PublicSessionId): string {
  return `${SESSION_ORIGIN_PREFIX}${publicId}`;
}

export type SessionOriginRecord =
  | {
      kind: "web";

      orchestrator?: true;

      at: number;
    }
  | {
      kind: "automation";

      automationId: string;

      at: number;
    }
  | {
      kind: "github";
      review: boolean;
      at: number;
    };

export type SessionOriginEntry =
  | {
      kind: "web";

      orchestrator?: boolean;
      at: number;
    }
  | {
      kind: "automation";

      automationId: string;
      at: number;
    }
  | {
      kind: "github";
      review: boolean;
      at: number;
    };

export function sessionOriginRecord(entry: SessionOriginEntry): SessionOriginRecord {
  if (entry.kind === "automation")
    return { kind: "automation", automationId: entry.automationId, at: entry.at };

  if (entry.kind === "github")
    return { kind: "github", review: entry.review === true, at: entry.at };

  return {
    kind: "web",
    ...(entry.orchestrator === true && { orchestrator: true }),
    at: entry.at,
  };
}

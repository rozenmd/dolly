
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type Related = {
  id: string;
  parentId?: string;
  sidebarParentId?: string;
  kept?: boolean;
  automation?: "review";
                                                                                                    
  chief?: boolean;
};

type Thread = Related & {
  updatedAt: number;
  running?: boolean;
  pullRequest?: { number: number; state?: "open" | "draft" | "merged" | "closed" };
};

export type ThreadState = "ready" | "working" | "idle" | "shipped";

export const THREAD_STATE_ORDER: readonly ThreadState[] = ["ready", "working", "idle", "shipped"];

export const THREAD_STATE_LABEL: Record<ThreadState, string> = {
  ready: "Ready to ship",
  working: "Working",
  idle: "Idle",
  shipped: "Shipped",
};

export function sidebarSessions<T extends Related>(sessions: readonly T[]): T[] {
  const chiefs = new Set(sessions.flatMap((session) => (session.chief ? [session.id] : [])));

  return sessions.filter(
    (session) =>
      !automated(session) &&
      (!session.parentId || Boolean(session.kept) || chiefs.has(session.parentId)),
  );
}

export function automated(session: Pick<Related, "automation">) {
  return session.automation !== undefined;
}

export function rootSession(sessions: readonly Related[], id: string) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const seen = new Set([id]);
  let root = byId.get(id);

  while (root) {
    const parentId = root.sidebarParentId ?? root.parentId;

    if (!parentId || seen.has(parentId)) break;

    const parent = byId.get(parentId);

    if (!parent || parent.chief) break;
    seen.add(parent.id);
    root = parent;
  }

  return root?.id ?? id;
}

export function sessionThreads<T extends Thread>(sessions: readonly T[], rootId: string): T[] {
  const inside = new Set([rootId]);
  const out: T[] = [];
  let grew = true;

  while (grew) {
    grew = false;

    for (const session of sessions)
      if (session.parentId && inside.has(session.parentId) && !inside.has(session.id)) {
        inside.add(session.id);
        out.push(session);
        grew = true;
      }
  }

  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function threadState(session: Thread): ThreadState {
  const pull = session.pullRequest;

  if (pull?.state === "merged") return "shipped";

  if (session.running) return "working";

  if (pull && (pull.state ?? "open") === "open") return "ready";

  return "idle";
}

export function threadStatusLine(session: Thread): string {
  const pull = session.pullRequest;
  const pr = pull ? `#${pull.number}` : "PR";

  switch (threadState(session)) {
    case "shipped":
      return `Merged ${pr}`;
    case "working":
      return "Working";
    case "ready":
      return `${pr} open`;
    case "idle":
      if (pull?.state === "draft") return `Draft ${pr}`;

      if (pull?.state === "closed") return `${pr} closed`;

      return "Idle";
  }
}

export function groupThreads<T extends Thread>(threads: readonly T[]) {
  return THREAD_STATE_ORDER.flatMap((state) => {
    const inState = threads.filter((thread) => threadState(thread) === state);

    return inState.length ? [{ state, threads: inState }] : [];
  });
}

const Spawned = Schema.fromJsonString(Schema.Struct({ id: Schema.String }));

const SPAWNED = /^Spawned task `([^`]+)`/;

export function spawnedThreadId(name: string, status: string, output: string): string | null {
  if (name !== "spawn_task" || status !== "done") return null;

  return (
    SPAWNED.exec(output)?.[1] ??
    Option.getOrNull(Schema.decodeUnknownOption(Spawned)(output))?.id ??
    null
  );
}

export function replyGist(markdown: string, max = 96): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const sentence = /^.+?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;

  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

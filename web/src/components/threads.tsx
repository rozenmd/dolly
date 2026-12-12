import { useEffect, useState, useSyncExternalStore } from "react";
import { ChevronRightIcon } from "@heroicons/react/16/solid";
import * as Schema from "effect/Schema";
import { request, Snapshot, turnsFromSnapshot, type SavedSession } from "../lib/api";
import {
  groupThreads,
  replyGist,
  THREAD_STATE_LABEL,
  threadState,
  threadStatusLine,
  type ThreadState,
} from "../lib/session-threads";
import { ago } from "../lib/time";

export type ThreadSession = {
  id: string;
  title: string;
  updatedAt: number;
  running: boolean;
  pullRequest?: SavedSession["pullRequest"];
                                                                                            
  activity?: string | undefined;
};

const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

async function readTurns(id: string) {
  return turnsFromSnapshot(decodeSnapshot(await request(`/sessions/${encodeURIComponent(id)}`)));
}

const phoneQuery = "(max-width: 760px)";

function subscribePhone(listener: () => void) {
  const query = window.matchMedia(phoneQuery);
  query.addEventListener("change", listener);

  return () => query.removeEventListener("change", listener);
}

export function usePhone() {
  return useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(phoneQuery).matches,
    () => false,
  );
}

const gists = new Map<string, Promise<string | null>>();

export function useThreadGist(thread: ThreadSession, state: ThreadState): string | null {

  const key = state === "working" || thread.running ? null : `${thread.id}:${thread.updatedAt}`;
  const [gist, setGist] = useState<{ key: string; text: string | null }>();

  useEffect(() => {
    if (!key) return;
    let pending = gists.get(key);

    if (!pending) {
      pending = readTurns(thread.id)
        .then((turns) => {
          const answer = turns.findLast((turn) => turn.answer)?.answer?.text;

          return answer ? replyGist(answer) : null;
        })
        .catch(() => null);
      gists.set(key, pending);
    }

    let live = true;

    void pending.then((text) => {
      if (live) setGist({ key, text });
    });

    return () => {
      live = false;
    };
  }, [key, thread.id]);

  return key && gist?.key === key ? gist.text : null;
}

function RobotIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 3.75v2.5M7.5 6.25h9a2.25 2.25 0 0 1 2.25 2.25v7.25a2.25 2.25 0 0 1-2.25 2.25h-9a2.25 2.25 0 0 1-2.25-2.25V8.5A2.25 2.25 0 0 1 7.5 6.25ZM9.75 14.5h4.5M3 11v3m18-3v3"
      />
      <circle cx="9.5" cy="10.75" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="10.75" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ThreadDot({ state }: { state?: ThreadState }) {
  return <span className={`thread-dot ${state ?? "pending"}`} aria-hidden="true" />;
}

function AgentMark({ state }: { state?: ThreadState }) {
  return (
    <span className="agent-mark" aria-hidden="true">
      <RobotIcon />
      <ThreadDot state={state} />
    </span>
  );
}

export function ThreadCards({
  ids,
  lookup,
  onOpen,
}: {
  ids: readonly string[];
  lookup?: (id: string) => ThreadSession | undefined;
  onOpen: (id: string) => void;
}) {
  return (
    <ul className="thread-cards" aria-label="Threads started here">
      {ids.map((id) => (
        <li key={id}>
          <ThreadCard id={id} session={lookup?.(id)} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

function ThreadCard({
  id,
  session,
  onOpen,
}: {
  id: string;
  session?: ThreadSession;
  onOpen: (id: string) => void;
}) {
  const state = session ? threadState(session) : undefined;
  const activity = state === "working" ? session?.activity : undefined;
  const title = session?.title || "Thread";
  const status = session ? threadStatusLine(session) : "Starting";

  return (
    <button
      type="button"
      className="thread-card"
      aria-label={`Open thread: ${title}, ${status}`}
      onClick={() => onOpen(id)}
    >
      <AgentMark state={state} />
      <span className="thread-text">
        <span className="thread-title">{title}</span>
        <span className="thread-status">
          {status}
          {activity && (
            <span className="thread-activity" title={activity}>
              {" "}
              · {activity}
            </span>
          )}
        </span>
      </span>
      <ChevronRightIcon className="thread-card-chevron" aria-hidden="true" />
    </button>
  );
}

const FOLDED_AT_FIRST: ReadonlySet<ThreadState> = new Set(["shipped"]);

export function ThreadGroups({
  threads,
  onOpen,
}: {
  threads: readonly ThreadSession[];
  onOpen: (id: string) => void;
}) {
  const [folded, setFolded] = useState(FOLDED_AT_FIRST);
  const now = Date.now();

  return (
    <div className="thread-groups">
      {groupThreads(threads).map((group) => {
        const open = !folded.has(group.state);

        return (
          <section
            key={group.state}
            className="thread-group"
            aria-label={THREAD_STATE_LABEL[group.state]}
          >
            <button
              type="button"
              className="thread-caption"
              aria-expanded={open}
              onClick={() =>
                setFolded((previous) => {
                  const next = new Set(previous);

                  if (!next.delete(group.state)) next.add(group.state);

                  return next;
                })
              }
            >
              {THREAD_STATE_LABEL[group.state]}
              <span className="thread-count">{group.threads.length}</span>
              <ChevronRightIcon
                className={`thread-fold ${open ? "open" : ""}`}
                aria-hidden="true"
              />
            </button>
            {open && (
              <ul className="thread-list">
                {group.threads.map((thread) => (
                  <li key={thread.id}>
                    <ThreadRow thread={thread} now={now} onOpen={onOpen} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function ThreadRow({
  thread,
  now,
  onOpen,
}: {
  thread: ThreadSession;
  now: number;
  onOpen: (id: string) => void;
}) {
  const state = threadState(thread);
  const gist = useThreadGist(thread, state);
  const pull = thread.pullRequest;

  const diff =
    pull && pull.state !== "merged" && (pull.additions || pull.deletions)
      ? { added: pull.additions ?? 0, removed: pull.deletions ?? 0 }
      : undefined;

  return (
    <button
      type="button"
      className="thread-row"
      title={gist ? `${thread.title}\n${gist}` : thread.title}
      onClick={() => onOpen(thread.id)}
    >
      <ThreadDot state={state} />
      <span className="thread-text">
        <span className="thread-title">{thread.title}</span>
        <span className="thread-status">
          {threadStatusLine(thread)}
          {diff && (
            <span className="thread-diff">
              {" · "}
              <span className="added">+{diff.added}</span>{" "}
              <span className="removed">−{diff.removed}</span>
            </span>
          )}
          {gist && <span className="thread-gist"> · {gist}</span>}
        </span>
      </span>
      <span className="thread-time">{ago(thread.updatedAt, now)}</span>
    </button>
  );
}

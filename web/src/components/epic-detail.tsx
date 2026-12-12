import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { PencilSquareIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  BODY_MAX,
  ISSUE_STATUSES,
  addEpicComment,
  epicDisplayKey,
  overLimit,
  parseEpicKey,
  readEpicThread,
  readIssuePage,
  stableRequest,
  statusClass,
  statusTitle,
  type EpicThread,
  type Issue,
  type IssueComment,
  type IssueStatus,
} from "../lib/issues";
import { ago } from "../lib/time";
import { IconButton } from "./ui";
import { IssueFormModal } from "./issue-forms";
import type { IssueTracker } from "./issues";

function errorText(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

function insertComment(comments: readonly IssueComment[], comment: IssueComment) {
  if (comments.some((entry) => entry.id === comment.id)) return comments;

  return [...comments, comment].sort((left, right) => left.id - right.id);
}

/**
 * One epic as the panel: its title, description, derived status, its issues with their statuses, and
 * its own comments. The status is derived from the issues by the server on every read, so this panel
 * shows it and never offers to set it.
 */
export function EpicDetail({
  epicKey,
  live,
  onChanged,
  onClose,
}: {
  epicKey: string;
  live?: IssueTracker["live"];
  onChanged: () => void;
  onClose: () => void;
}) {
  const [thread, setThread] = useState<EpicThread | null>(null);
  const [issues, setIssues] = useState<readonly Issue[]>([]);
  const [cursors, setCursors] = useState<Partial<Record<IssueStatus, string>>>({});
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState("");
  const [error, setError] = useState("");
  const [comment, setComment] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState("");
  const [editing, setEditing] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);
  const commentRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const parsed = parseEpicKey(epicKey);

  const load = useCallback(
    async (signal: AbortSignal) => {
      const target = parseEpicKey(epicKey);

      if (!target) return;

      try {
        const [nextThread, pages] = await Promise.all([
          readEpicThread(target.code, target.number, signal),
          Promise.all(
            ISSUE_STATUSES.map((status) =>
              readIssuePage(target.code, status, undefined, signal, 100),
            ),
          ),
        ]);

        if (signal.aborted) return;

        setThread(nextThread);
        setIssues(
          pages
            .flatMap((page) => page.issues)
            .filter((issue) => issue.epicNumber === target.number)
            .sort((left, right) => left.number - right.number),
        );
        setCursors(
          Object.fromEntries(
            pages.flatMap((page, index) =>
              page.nextCursor ? [[ISSUE_STATUSES[index], page.nextCursor] as const] : [],
            ),
          ),
        );
        setError("");
      } catch (cause) {
        if (!signal.aborted) setError(errorText(cause, "Could not load the epic."));
      }
    },
    [epicKey],
  );

  useEffect(() => {
    const controller = new AbortController();

    void load(controller.signal);

    return () => controller.abort();
  }, [load, reloadVersion]);

  const hasMore = ISSUE_STATUSES.some((status) => cursors[status]);

  const loadMore = async () => {
    const target = parseEpicKey(epicKey);

    const wanted = ISSUE_STATUSES.flatMap((status) => {
      const cursor = cursors[status];

      return cursor ? [{ status, cursor }] : [];
    });

    if (!target || wanted.length === 0 || moreBusy) return;

    setMoreBusy(true);
    setMoreError("");

    try {
      const pages = await Promise.all(
        wanted.map((entry) =>
          readIssuePage(target.code, entry.status, entry.cursor, undefined, 100),
        ),
      );

      setIssues((held) => {
        const known = new Set(held.map((issue) => issue.key));

        const added = pages
          .flatMap((page) => page.issues)
          .filter((issue) => issue.epicNumber === target.number && !known.has(issue.key));

        return [...held, ...added].sort((left, right) => left.number - right.number);
      });
      setCursors(
        Object.fromEntries(
          wanted.flatMap((entry, index) => {
            const next = pages[index]?.nextCursor;

            return next ? [[entry.status, next] as const] : [];
          }),
        ),
      );
    } catch (cause) {
      setMoreError(errorText(cause, "Could not load more issues."));
    } finally {
      setMoreBusy(false);
    }
  };

  const liveSequence = live?.sequence ?? 0;
  const liveCodes = live?.codes?.join(",") ?? "";

  useEffect(() => {
    if (liveSequence === 0) return;

    if (liveCodes && parsed && !liveCodes.split(",").includes(parsed.code)) return;

    setReloadVersion((held) => held + 1);
  }, [liveSequence, liveCodes, parsed?.code]);

  const addComment = async () => {
    const text = comment.trim();

    if (!text || !parsed) return;

    if (overLimit(text, BODY_MAX)) {
      setCommentError(`A comment is at most ${BODY_MAX.toLocaleString()} characters.`);

      return;
    }

    const request = stableRequest(
      commentRequest.current,
      `${parsed.code}-E${parsed.number}\u0000${text}`,
      () => crypto.randomUUID(),
    );

    commentRequest.current = request;
    setCommentBusy(true);
    setCommentError("");

    try {
      const added = await addEpicComment(parsed.code, parsed.number, text, request.id);

      commentRequest.current = undefined;
      setThread((held) =>
        held ? { ...held, comments: insertComment(held.comments, added) } : held,
      );
      setComment("");
      onChanged();
    } catch (cause) {
      setCommentError(errorText(cause, "Could not add the comment."));
    } finally {
      setCommentBusy(false);
    }
  };

  if (!parsed) {
    return (
      <aside className="issue-detail epic-detail" aria-label="Epic detail">
        <div className="issue-detail-header">
          <span className="issue-key">Epic</span>
          <IconButton label="Close epic" onClick={onClose}>
            <XMarkIcon />
          </IconButton>
        </div>
        <p className="inline-alert" role="alert">
          That epic address is not valid. Use a key like ACME-E12.
        </p>
      </aside>
    );
  }

  return (
    <>
      <aside className="issue-detail epic-detail" aria-label={`Epic ${epicKey}`}>
        <div className="issue-detail-header">
          <div className="issue-detail-heading">
            <span className="issue-key">{thread ? epicDisplayKey(thread.epic) : epicKey}</span>
            <h2>{thread?.epic.title ?? "Loading epic"}</h2>
          </div>
          <div className="issue-detail-actions">
            {thread && (
              <IconButton label="Edit epic" onClick={() => setEditing(true)}>
                <PencilSquareIcon />
              </IconButton>
            )}
            <IconButton label="Close epic" onClick={onClose}>
              <XMarkIcon />
            </IconButton>
          </div>
        </div>

        {error ? (
          <div className="inline-alert" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setReloadVersion((held) => held + 1)}
            >
              Retry
            </button>
          </div>
        ) : !thread ? (
          <div className="issue-detail-skeleton" role="status" aria-label="Loading epic">
            <span />
            <span />
            <span />
            <span />
          </div>
        ) : (
          <>
            <div className="epic-summary">
              <span className={`epic-status-pill ${statusClass(thread.epic.status)}`}>
                {statusTitle(thread.epic.status)}
              </span>
              <span className="epic-counts">
                {thread.epic.counts.done}/{thread.epic.counts.issues} done
              </span>
            </div>

            {thread.epic.description && (
              <p className="issue-description">{thread.epic.description}</p>
            )}

            <section className="epic-issues" aria-label="Issues in this epic">
              <h3>Issues</h3>
              {issues.length === 0 && !hasMore ? (
                <p className="issue-comments-empty">No issues in this epic yet.</p>
              ) : (
                <ul className="epic-issue-list">
                  {issues.map((issue) => (
                    <li key={issue.key}>
                      <Link
                        to="/issues/$key"
                        params={{ key: issue.key }}
                        search={{ project: issue.code }}
                        className="epic-issue-row"
                      >
                        <span className="issues-key">{issue.key}</span>
                        <span className="epic-issue-title">{issue.title}</span>
                        <span className={`epic-issue-status ${statusClass(issue.status)}`}>
                          {statusTitle(issue.status)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {hasMore && (
                <button
                  type="button"
                  className="secondary-button epic-more"
                  disabled={moreBusy}
                  onClick={() => void loadMore()}
                >
                  {moreBusy ? "Loading…" : "Load more issues"}
                </button>
              )}
              {moreError && (
                <p className="error-text" role="alert">
                  {moreError}
                </p>
              )}
            </section>

            <section className="issue-comments" aria-label="Comments">
              <h3>Comments</h3>
              {thread.comments.length === 0 ? (
                <p className="issue-comments-empty">No comments yet.</p>
              ) : (
                <ol className="issue-comment-list">
                  {thread.comments.map((entry) => (
                    <li key={entry.id} className="issue-comment">
                      <div className="issue-comment-meta">
                        <span>{entry.author}</span>
                        <span>{ago(entry.createdAt, Date.now())}</span>
                      </div>
                      <p>{entry.body}</p>
                    </li>
                  ))}
                </ol>
              )}
              <div className="issue-comment-box">
                <label className="sr-only" htmlFor="epic-comment">
                  Comment on this epic
                </label>
                <textarea
                  id="epic-comment"
                  className="input"
                  maxLength={BODY_MAX}
                  placeholder="Add a comment"
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                />
                <p className="field-count">
                  {comment.length.toLocaleString()} / {BODY_MAX.toLocaleString()}
                </p>
                <button
                  type="button"
                  className="primary-button"
                  disabled={commentBusy || comment.trim() === ""}
                  onClick={() => void addComment()}
                >
                  {commentBusy ? "Adding…" : "Add comment"}
                </button>
              </div>
              {commentError && (
                <p className="error-text" role="alert">
                  {commentError}
                </p>
              )}
            </section>
          </>
        )}
      </aside>
      {editing && thread && (
        <IssueFormModal
          form={{
            kind: "epic-edit",
            code: thread.epic.code,
            number: thread.epic.number,
            title: thread.epic.title,
            description: thread.epic.description ?? "",
          }}
          projects={[]}
          epics={[]}
          onClose={() => setEditing(false)}
          onSaved={(result) => {
            if (result.kind === "epic") {
              setReloadVersion((held) => held + 1);
              onChanged();
            }

            setEditing(false);
          }}
        />
      )}
    </>
  );
}

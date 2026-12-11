import { useCallback, useEffect, useRef, useState } from "react";
import { XMarkIcon } from "@heroicons/react/16/solid";
import {
  ISSUE_STATUSES,
  STATUS_TITLES,
  addIssueComment,
  applyComment,
  applyStatus,
  changeIssueStatus,
  linkIssuePull,
  parseIssueKey,
  readIssueThread,
  stableRequest,
  unlinkIssuePull,
  withPendingStatus,
  type IssuePull,
  type IssueStatus,
  type IssueThread,
} from "../lib/issues";
import { ago } from "../lib/time";
import { IconButton } from "./ui";
import type { IssueTracker } from "./issues";

function errorText(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/**
 * One issue beside the list (or as the whole page on a phone): its thread, a status move and the
 * comment that move to `needs you` needs. Writes are optimistic and roll back to the exact thread
 * the panel showed before, so a failed request never leaves a status the server did not take.
 */
export function IssueDetail({
  issueKey,
  live,
  onChanged,
  onClose,
}: {
  issueKey: string;
  /** The tracker's live feed: reread this issue when its project changed. */
  live?: IssueTracker["live"];
  /** A write landed: the list and the sidebar count can refetch. */
  onChanged: () => void;
  onClose: () => void;
}) {
  const [thread, setThread] = useState<IssueThread | null>(null);
  const [error, setError] = useState("");
  const [comment, setComment] = useState("");
  const [statusBusy, setStatusBusy] = useState<IssueStatus | null>(null);
  const [commentBusy, setCommentBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [commentError, setCommentError] = useState("");
  const [pullRepo, setPullRepo] = useState("");
  const [pullNumber, setPullNumber] = useState("");
  const [pullBusy, setPullBusy] = useState("");
  const [pullError, setPullError] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const loaded = useRef(false);
  const pendingStatus = useRef<IssueStatus | undefined>(undefined);
  const statusRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const commentRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const linkRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const unlinkRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const parsed = parseIssueKey(issueKey);

  const load = useCallback(
    async (signal: AbortSignal) => {
      const target = parseIssueKey(issueKey);

      if (!target) return;

      try {
        const next = await readIssueThread(target.code, target.number, signal);

        if (!signal.aborted) {
          loaded.current = true;
          setThread(withPendingStatus(next, pendingStatus.current));
        }
      } catch (cause) {
        if (!signal.aborted) setError(errorText(cause, "Could not read this issue."));
      }
    },
    [issueKey],
  );

  const loadedKey = useRef("");

  useEffect(() => {
    const controller = new AbortController();

    if (loadedKey.current !== issueKey) {
      loadedKey.current = issueKey;
      loaded.current = false;
      setThread(null);
    }

    setError("");
    void load(controller.signal);

    return () => controller.abort();
  }, [load, reloadVersion, issueKey]);

  const liveSequence = live?.sequence ?? 0;
  const liveKind = live?.kind;
  const liveCodes = live?.codes?.join(",") ?? "";

  useEffect(() => {
    if (liveSequence === 0) return;

    // The first open is covered by the load already on its way; a later open has a gap to close.

    if (liveKind === "open" && !loaded.current) return;

    const target = parseIssueKey(issueKey);

    if (!target) return;

    if (liveCodes && !liveCodes.split(",").includes(target.code)) return;

    setReloadVersion((held) => held + 1);
  }, [liveSequence, liveKind, liveCodes, issueKey]);

  const move = async (status: IssueStatus) => {
    if (!thread || !parsed || thread.issue.status === status) return;

    const text = comment.trim();

    if (status === "needs you" && !text) {
      setStatusError("Add a comment to move this issue to Needs you.");

      return;
    }

    const before = thread;

    setStatusBusy(status);
    setStatusError("");
    pendingStatus.current = status;
    setThread({ ...thread, issue: { ...thread.issue, status } });

    const request = stableRequest(
      statusRequest.current,
      `${parsed.code}-${parsed.number}\u0000${status}\u0000${text}`,
      () => crypto.randomUUID(),
    );

    statusRequest.current = request;

    try {
      const update = await changeIssueStatus(
        parsed.code,
        parsed.number,
        status,
        text || undefined,
        request.id,
      );

      statusRequest.current = undefined;
      pendingStatus.current = undefined;
      setThread((held) => (held ? applyStatus(held, update) : held));
      setComment("");
      onChanged();
    } catch (cause) {
      // The exact issue before the optimistic move, keeping any comment that landed meanwhile.
      pendingStatus.current = undefined;
      setThread((held) => (held ? { ...held, issue: before.issue } : before));
      setStatusError(errorText(cause, "Could not move this issue."));
    } finally {
      setStatusBusy(null);
    }
  };

  const send = async () => {
    if (!thread || !parsed) return;

    const text = comment.trim();

    if (!text) return;

    setCommentBusy(true);
    setCommentError("");

    const request = stableRequest(
      commentRequest.current,
      `${parsed.code}-${parsed.number}\u0000${text}`,
      () => crypto.randomUUID(),
    );

    commentRequest.current = request;

    try {
      const added = await addIssueComment(parsed.code, parsed.number, text, request.id);

      commentRequest.current = undefined;
      setThread((held) => (held ? applyComment(held, added.comment) : held));
      setComment("");
      onChanged();
    } catch (cause) {
      setCommentError(errorText(cause, "Could not add the comment."));
    } finally {
      setCommentBusy(false);
    }
  };

  const linkPull = async () => {
    if (!thread || !parsed) return;

    const repository = pullRepo.trim();
    const number = Number(pullNumber);

    if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
      setPullError("Use owner/repo, like acme/web.");

      return;
    }

    if (!Number.isSafeInteger(number) || number < 1) {
      setPullError("The pull request number must be a positive integer.");

      return;
    }

    const request = stableRequest(
      linkRequest.current,
      `${parsed.code}-${parsed.number}\u0000${repository}\u0000${number}`,
      () => crypto.randomUUID(),
    );

    linkRequest.current = request;
    setPullBusy("link");
    setPullError("");

    try {
      const pulls = await linkIssuePull(parsed.code, parsed.number, repository, number, request.id);

      linkRequest.current = undefined;
      setThread((held) => (held ? { ...held, pulls } : held));
      setPullRepo("");
      setPullNumber("");
      onChanged();
    } catch (cause) {
      setPullError(errorText(cause, "Could not link the pull request."));
    } finally {
      setPullBusy("");
    }
  };

  const unlinkPull = async (pull: IssuePull) => {
    if (!thread || !parsed) return;

    const request = stableRequest(
      unlinkRequest.current,
      `${parsed.code}-${parsed.number}\u0000${pull.repository}\u0000${pull.number}`,
      () => crypto.randomUUID(),
    );

    unlinkRequest.current = request;
    setPullBusy(`${pull.repository}#${pull.number}`);
    setPullError("");

    try {
      const pulls = await unlinkIssuePull(
        parsed.code,
        parsed.number,
        pull.repository,
        pull.number,
        request.id,
      );

      unlinkRequest.current = undefined;
      setThread((held) => (held ? { ...held, pulls } : held));
      onChanged();
    } catch (cause) {
      setPullError(errorText(cause, "Could not unlink the pull request."));
    } finally {
      setPullBusy("");
    }
  };

  if (!parsed) {
    return (
      <aside className="issue-detail" aria-label="Issue detail">
        <div className="issue-detail-header">
          <span className="issue-key">Issue</span>
          <IconButton label="Close issue" onClick={onClose}>
            <XMarkIcon />
          </IconButton>
        </div>
        <p className="inline-alert" role="alert">
          That issue address is not valid. Use a key like ACME-12.
        </p>
      </aside>
    );
  }

  return (
    <aside className="issue-detail" aria-label={`Issue ${issueKey}`}>
      <div className="issue-detail-header">
        <div className="issue-detail-heading">
          <span className="issue-key">{thread?.issue.key ?? issueKey}</span>
          <h2>{thread?.issue.title ?? "Loading issue"}</h2>
        </div>
        <IconButton label="Close issue" onClick={onClose}>
          <XMarkIcon />
        </IconButton>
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
        <div className="issue-detail-skeleton" role="status" aria-label="Loading issue">
          <span />
          <span />
          <span />
        </div>
      ) : (
        <>
          {thread.issue.description && (
            <p className="issue-description">{thread.issue.description}</p>
          )}

          {thread.issue.epicNumber && (
            <p className="issue-epic-line">
              Epic{" "}
              <span className="issue-project-pill">
                {thread.issue.code}-{thread.issue.epicNumber}
              </span>
            </p>
          )}

          <div className="issue-status" role="group" aria-label="Status">
            {ISSUE_STATUSES.map((status) => (
              <button
                key={status}
                type="button"
                className={`issue-status-button ${thread.issue.status === status ? "active" : ""}`}
                aria-pressed={thread.issue.status === status}
                disabled={statusBusy !== null}
                onClick={() => void move(status)}
              >
                {STATUS_TITLES[status]}
              </button>
            ))}
          </div>

          {statusError && (
            <p className="inline-alert" role="alert">
              {statusError}
            </p>
          )}

          <section className="issue-pulls" aria-label="Linked pull requests">
            <h3>Pull requests</h3>
            {thread.pulls.length === 0 ? (
              <p className="issue-pulls-empty">No pull requests linked.</p>
            ) : (
              <ul>
                {thread.pulls.map((pull) => (
                  <li key={`${pull.repository}#${pull.number}`}>
                    <span className="issue-pull-link">
                      <a
                        href={
                          pull.url ?? `https://github.com/${pull.repository}/pull/${pull.number}`
                        }
                        target="_blank"
                        rel="noreferrer"
                      >
                        {pull.repository}#{pull.number}
                      </a>
                      {pull.title && <span className="issue-pull-title">{pull.title}</span>}
                      {pull.state && <span className="issue-pull-state">{pull.state}</span>}
                    </span>
                    <button
                      type="button"
                      className="issue-pull-unlink"
                      aria-label={`Unlink ${pull.repository}#${pull.number}`}
                      disabled={pullBusy !== ""}
                      onClick={() => void unlinkPull(pull)}
                    >
                      Unlink
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="issue-pull-form">
              <input
                className="input issue-pull-repo"
                aria-label="Pull request repository"
                placeholder="owner/repo"
                value={pullRepo}
                onChange={(event) => setPullRepo(event.target.value)}
              />
              <input
                className="input issue-pull-number"
                aria-label="Pull request number"
                inputMode="numeric"
                placeholder="123"
                value={pullNumber}
                onChange={(event) => setPullNumber(event.target.value)}
              />
              <button
                type="button"
                className="secondary-button"
                disabled={pullBusy !== ""}
                onClick={() => void linkPull()}
              >
                {pullBusy === "link" ? "Linking…" : "Link"}
              </button>
            </div>
            {pullError && (
              <p className="error-text" role="alert">
                {pullError}
              </p>
            )}
          </section>

          <section className="issue-comments" aria-label="Comments">
            <h3>Comments</h3>
            {thread.comments.length === 0 ? (
              <p className="issue-comments-empty">No comments yet.</p>
            ) : (
              <ol>
                {thread.comments.map((entry) => (
                  <li key={entry.id} className="issue-comment">
                    <div className="issue-comment-meta">
                      <span>
                        {entry.authorTitle
                          ? `${entry.author} · ${entry.authorTitle}`
                          : entry.author}
                      </span>
                      <time dateTime={new Date(entry.createdAt).toISOString()}>
                        {ago(entry.createdAt)}
                      </time>
                    </div>
                    <p>{entry.body}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <div className="issue-comment-box">
            <label className="sr-only" htmlFor="issue-comment">
              Comment
            </label>
            <textarea
              id="issue-comment"
              aria-label="Comment"
              placeholder={
                thread.issue.status === "needs you"
                  ? "Add a comment, or move this issue"
                  : "Add a comment"
              }
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
            {commentError && (
              <p className="inline-alert" role="alert">
                {commentError}
              </p>
            )}
            <button
              type="button"
              className="primary-button"
              disabled={commentBusy || !comment.trim()}
              onClick={() => void send()}
            >
              {commentBusy ? "Adding…" : "Add comment"}
            </button>
          </div>
        </>
      )}
    </aside>
  );
}

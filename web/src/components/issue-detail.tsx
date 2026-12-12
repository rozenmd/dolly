import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { PencilSquareIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  BODY_MAX,
  ISSUE_STATUSES,
  STATUS_TITLES,
  PULL_LIMIT,
  addIssueComment,
  applyComment,
  applyStatus,
  changeIssueEpic,
  changeIssueStatus,
  epicDisplayKey,
  linkIssuePull,
  liveCodesMatch,
  overLimit,
  parseIssueKey,
  parsePullReference,
  readEpics,
  readIssueThread,
  rearmIssueReply,
  replyDeliveryLine,
  replyRetryOutcome,
  replyRetryRequest,
  replySentence,
  stableRequest,
  unlinkIssuePull,
  withPendingEpic,
  withPendingStatus,
  type Epic,
  type IssueComment,
  type IssuePull,
  type IssueStatus,
  type IssueThread,
  type Project,
  type ReplyProject,
} from "../lib/issues";
import { ago } from "../lib/time";
import { IconButton } from "./ui";
import { IssueFormModal } from "./issue-forms";
import { Picker } from "./picker";
import type { IssueTracker } from "./issues";

function errorText(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/** The id the comment box's sentence carries, so the textarea can describe itself with it. */
const REPLY_NOTICE_ID = "issue-reply-notice";

/**
 * The one sentence under the comment box: who an owner's reply wakes, if anyone. Nothing when the
 * project is not known yet; an epic has no such line at all (its own detail never renders this).
 */
export function ReplySentence({ project }: { project: ReplyProject | undefined }) {
  const sentence = replySentence(project);

  return sentence === null ? null : (
    <p className="issue-reply-notice" id={REPLY_NOTICE_ID}>
      {sentence}
    </p>
  );
}

/**
 * One comment's delivery line and its Retry button. Only a reply the tracker could not deliver has
 * one; `retrying` is its own Retry in flight, and `failed` is that Retry not landing, which keeps
 * the line and says so beside it.
 */
export function ReplyDelivery({
  comment,
  retrying,
  failed,
  onRetry,
}: {
  comment: Pick<IssueComment, "id" | "delivery">;
  retrying: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const line = replyDeliveryLine(comment.delivery);

  if (line === null) return null;

  return (
    <div className="issue-reply-delivery">
      <span className="error-text">{line}</span>
      <button type="button" className="secondary-button" disabled={retrying} onClick={onRetry}>
        {retrying ? "Retrying…" : "Retry"}
      </button>
      {failed && <span className="error-text">Could not retry. Try again.</span>}
    </div>
  );
}

/**
 * One issue beside the list (or as the whole page on a phone): its thread, a status move and the
 * comment that move to `needs you` needs. Writes are optimistic and roll back to the exact thread
 * the panel showed before, so a failed request never leaves a status the server did not take.
 */
export function IssueDetail({
  issueKey,
  projects = [],
  live,
  onChanged,
  onClose,
}: {
  issueKey: string;
  /** The tracker's projects, for the sentence that names who a reply wakes. */
  projects?: readonly Project[];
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
  const [pullRef, setPullRef] = useState("");
  const [pullBusy, setPullBusy] = useState("");
  const [pullError, setPullError] = useState("");
  const [epics, setEpics] = useState<readonly Epic[]>([]);
  const [epicBusy, setEpicBusy] = useState(false);
  const [epicError, setEpicError] = useState("");
  const epicRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [retrying, setRetrying] = useState<number | null>(null);
  const [retryFailed, setRetryFailed] = useState<number | null>(null);
  const loaded = useRef(false);
  const pendingStatus = useRef<IssueStatus | undefined>(undefined);
  const pendingEpic = useRef<number | null | undefined>(undefined);
  const statusRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const commentRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const retryRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const linkRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const unlinkRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const epicCode = thread?.code;
  const parsed = parseIssueKey(issueKey);
  const project = projects.find((entry) => entry.code === (thread?.code ?? parsed?.code));
  const replyNotice = replySentence(project);

  const epicOptions = [
    { value: "", label: "No epic" },
    ...epics.map((epic) => ({
      value: String(epic.number),
      label: `${epicDisplayKey(epic)} · ${epic.title}`,
    })),
    ...(thread?.issue.epicNumber != null &&
    !epics.some((epic) => epic.number === thread.issue.epicNumber)
      ? [
          {
            value: String(thread.issue.epicNumber),
            label: `${thread.issue.code}-E${thread.issue.epicNumber}`,
          },
        ]
      : []),
  ];

  const epicLabel =
    thread?.issue.epicNumber != null
      ? epics.find((epic) => epic.number === thread.issue.epicNumber)
        ? `${epicDisplayKey(
            epics.find((epic) => epic.number === thread.issue.epicNumber)!,
          )} · ${epics.find((epic) => epic.number === thread.issue.epicNumber)!.title}`
        : `${thread.issue.code}-E${thread.issue.epicNumber}`
      : "No epic";

  const load = useCallback(
    async (signal: AbortSignal) => {
      const target = parseIssueKey(issueKey);

      if (!target) return;

      try {
        const next = await readIssueThread(target.code, target.number, signal);

        if (!signal.aborted) {
          loaded.current = true;
          setThread(
            withPendingEpic(withPendingStatus(next, pendingStatus.current), pendingEpic.current),
          );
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

  useEffect(() => {
    if (!epicCode) return;

    let active = true;

    void readEpics(epicCode).then(
      (list) => {
        if (active) setEpics(list);
      },
      () => {},
    );

    return () => {
      active = false;
    };
  }, [epicCode, reloadVersion]);

  const liveSequence = live?.sequence ?? 0;
  const liveKind = live?.kind;
  const liveCodes = live?.codes?.join(",") ?? "";

  useEffect(() => {
    if (liveSequence === 0) return;

    // The first open is covered by the load already on its way; a later open has a gap to close.

    if (liveKind === "open" && !loaded.current) return;

    const target = parseIssueKey(issueKey);

    if (!target) return;

    if (liveCodes && !liveCodesMatch(liveCodes.split(","), target.code, thread?.issue.code)) return;

    setReloadVersion((held) => held + 1);
  }, [liveSequence, liveKind, liveCodes, issueKey, thread?.issue.code]);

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

    if (overLimit(text, BODY_MAX)) {
      setCommentError(`A comment is at most ${BODY_MAX.toLocaleString()} characters.`);

      return;
    }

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

  const retryReply = async (entry: IssueComment) => {
    if (!thread || !parsed || retrying !== null) return;

    const request = replyRetryRequest(retryRequest.current, parsed.code, parsed.number, entry, () =>
      crypto.randomUUID(),
    );

    retryRequest.current = request;
    setRetrying(entry.id);
    setRetryFailed(null);

    const outcome = await replyRetryOutcome(() =>
      rearmIssueReply(parsed.code, parsed.number, entry.id, request.id),
    );

    setRetrying(null);

    if (outcome === "pending") {
      // Pending again: its line has nothing left to say.
      retryRequest.current = undefined;
      setThread((held) =>
        held
          ? {
              ...held,
              comments: held.comments.map((comment) =>
                comment.id === entry.id ? { ...comment, delivery: undefined } : comment,
              ),
            }
          : held,
      );

      return;
    }

    if (outcome === "refetch") {
      // Not in a failed state any more: reread and show what the issue says now.
      retryRequest.current = undefined;
      setReloadVersion((held) => held + 1);

      return;
    }

    // The same click tried again replays this id; the line stays and says what happened.
    setRetryFailed(entry.id);
  };

  const changeEpic = async (next: string) => {
    if (!thread || !parsed || epicBusy) return;

    const epicNumber = next ? Number(next) : null;

    if (epicNumber !== null && (!Number.isSafeInteger(epicNumber) || epicNumber < 1)) return;

    const before = thread.issue.epicNumber;

    const request = stableRequest(
      epicRequest.current,
      `${parsed.code}-${parsed.number}\u0000${epicNumber ?? "none"}`,
      () => crypto.randomUUID(),
    );

    epicRequest.current = request;
    pendingEpic.current = epicNumber;
    setEpicBusy(true);
    setEpicError("");
    setThread((held) => (held ? { ...held, issue: { ...held.issue, epicNumber } } : held));

    try {
      const update = await changeIssueEpic(parsed.code, parsed.number, epicNumber, request.id);

      epicRequest.current = undefined;
      pendingEpic.current = undefined;
      setThread((held) => (held ? { ...held, issue: update.issue } : held));
      onChanged();
    } catch (cause) {
      pendingEpic.current = undefined;
      setThread((held) =>
        held ? { ...held, issue: { ...held.issue, epicNumber: before } } : held,
      );
      setEpicError(errorText(cause, "Could not change the epic."));
    } finally {
      setEpicBusy(false);
    }
  };

  const linkPull = async () => {
    if (!thread || !parsed) return;

    if (thread.pulls.length >= PULL_LIMIT) {
      setPullError(`An issue links at most ${PULL_LIMIT} pull requests.`);

      return;
    }

    const reference = parsePullReference(pullRef);

    if (!reference) {
      setPullError("Paste a pull request as owner/repo#41 or a GitHub pull request URL.");

      return;
    }

    const { repository, number } = reference;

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
      setPullRef("");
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
    <>
      <aside className="issue-detail" aria-label={`Issue ${issueKey}`}>
        <div className="issue-detail-header">
          <div className="issue-detail-heading">
            <span className="issue-key">{thread?.issue.key ?? issueKey}</span>
            <h2>
              {thread?.issue.title ?? (error ? "Could not load this issue" : "Loading issue")}
            </h2>
          </div>
          <div className="issue-detail-actions">
            {thread && (
              <IconButton label="Edit issue" onClick={() => setEditing(true)}>
                <PencilSquareIcon />
              </IconButton>
            )}
            <IconButton label="Close issue" onClick={onClose}>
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

            <div className="issue-epic-line">
              <span>Epic</span>
              <Picker
                id="issue-epic"
                label="Epic"
                className="issue-epic-picker"
                value={thread.issue.epicNumber === null ? "" : String(thread.issue.epicNumber)}
                options={epicOptions}
                disabled={epicBusy}
                onChange={(value) => void changeEpic(value)}
                trigger={<span>{epicLabel}</span>}
              />
              {thread.issue.epicNumber !== null && (
                <Link
                  className="issue-epic-open"
                  to="/issues/$key"
                  params={{ key: `${thread.issue.code}-E${thread.issue.epicNumber}` }}
                  search={{ project: thread.issue.code }}
                >
                  Open epic
                </Link>
              )}
            </div>
            {epicError && (
              <p className="error-text" role="alert">
                {epicError}
              </p>
            )}
            {thread.issue.sessionId && (
              <p className="issue-session">
                <Link to="/session/$sessionId" params={{ sessionId: thread.issue.sessionId }}>
                  Open worker session
                </Link>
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
              <div className="issue-pull-form">
                <input
                  className="input issue-pull-ref"
                  aria-label="Pull request"
                  placeholder="owner/repo#41 or a GitHub URL"
                  value={pullRef}
                  disabled={thread.pulls.length >= PULL_LIMIT}
                  onChange={(event) => setPullRef(event.target.value)}
                />
                <button
                  type="button"
                  className="secondary-button"
                  disabled={thread.pulls.length >= PULL_LIMIT || pullBusy !== ""}
                  onClick={() => void linkPull()}
                >
                  {pullBusy === "link" ? "Linking…" : "Link"}
                </button>
              </div>
              {thread.pulls.length >= PULL_LIMIT && (
                <p className="issue-pull-hint">
                  {PULL_LIMIT} linked pull requests is the limit. Unlink one to add another.
                </p>
              )}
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
                      <ReplyDelivery
                        comment={entry}
                        retrying={retrying === entry.id}
                        failed={retryFailed === entry.id}
                        onRetry={() => void retryReply(entry)}
                      />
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
                aria-describedby={replyNotice === null ? undefined : REPLY_NOTICE_ID}
                maxLength={BODY_MAX}
                placeholder={
                  thread.issue.status === "needs you"
                    ? "Add a comment, or move this issue"
                    : "Add a comment"
                }
                value={comment}
                onChange={(event) => setComment(event.target.value)}
              />
              <p className="field-count">
                {comment.length.toLocaleString()} / {BODY_MAX.toLocaleString()}
              </p>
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
              <ReplySentence project={project} />
            </div>
          </>
        )}
      </aside>
      {editing && thread && (
        <IssueFormModal
          form={{
            kind: "issue-edit",
            code: thread.code,
            number: thread.issue.number,
            title: thread.issue.title,
            description: thread.issue.description ?? "",
            epic: thread.issue.epicNumber ?? null,
          }}
          projects={[]}
          epics={epics}
          onClose={() => setEditing(false)}
          onSaved={(result) => {
            if (result.kind === "issue-updated") {
              setThread((held) => (held ? { ...held, issue: result.issue } : held));
              onChanged();
            }

            setEditing(false);
          }}
        />
      )}
    </>
  );
}

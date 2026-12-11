import { modelName } from "./model-select";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  ArrowUpIcon,
  ArrowsRightLeftIcon,
  BoltIcon,
  CheckIcon,
  ChevronRightIcon,
  ExclamationCircleIcon,
  StopIcon,
} from "@heroicons/react/16/solid";
import {
  CheckBadgeIcon,
  CheckCircleIcon,
  ClockIcon,
  CodeBracketIcon,
  CommandLineIcon,
  DocumentDuplicateIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  FolderIcon,
  PencilIcon,
  UsersIcon,
  WrenchIcon,
  XCircleIcon,
} from "@heroicons/react/24/outline";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { diffTotal, type DiffStats, type QueuedMessage, type Step, type Turn } from "../lib/api";
import { ago, duration } from "../lib/time";
import { formatToolOutput, oneLine } from "../lib/tool-output";
import { IconButton, Textarea } from "./ui";
import { TurnRail } from "./turn-rail";
import { markEntry, railMarks, wholeRail, type RailMark } from "../lib/turn-rail";
import {
  AttachButton,
  AttachmentTray,
  DocumentChip,
  FileChip,
  useAttachmentInput,
} from "./attachments";
import { ScheduleButton } from "./schedule";
import { CiWaitStrip } from "./ci-wait";
import { MessageQueue } from "./queue";
import { useDropTarget } from "../lib/drop-target";
import { closeImagePreview, openImagePreview, useImagePreview } from "../lib/image-preview";

import {
  attachmentsFull,
  localImageSize,
  type Attachment,
  type DocumentAttachment,
  type FileAttachment,
  type ImageAttachment,
} from "../lib/images";
import { spawnedThreadId } from "../lib/session-threads";
import { ThreadCards, type ThreadSession } from "./threads";
import type { Sending } from "../lib/pending-sends";

/** How long the first Escape of a run stays armed waiting for the second. */
const ESC_STOP_WINDOW_MS = 1500;

type ThreadLookup = {
  thread?: (id: string) => ThreadSession | undefined;
  onOpenThread?: (id: string) => void;
};

/**
 * Every link in a transcript message, markdown or autolinked by GFM, opens in a new tab,
 * same-origin session links included, so following one never navigates the chat away.
 * Fragment-only links (GFM footnote references and backlinks) stay in the current document:
 * their target is on this page, which a new tab would not show (a thread preview lives in state).
 */
const proseComponents: Components = {
  a: ({ node: _node, ...props }) =>
    props.href?.startsWith("#") ? (
      <a {...props} />
    ) : (
      <a {...props} target="_blank" rel="noopener noreferrer" />
    ),
};

function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      <Markdown remarkPlugins={[remarkGfm]} components={proseComponents}>
        {text}
      </Markdown>
    </div>
  );
}

/** Transcript entries older than those shown, loaded as the reader scrolls back. */
export type OlderHistory = {
  /** The entry just before the oldest one shown; absent once the conversation's start is shown. */
  before?: number;
  loading: boolean;
  error: string;
  /** Loads the next page back, or every page back to `until` (an entry ID) when given. */
  load: (until?: number) => void;
  /** Rail marks for the prompts not loaded yet, oldest first, when the server has indexed them. */
  index?: readonly RailMark[];
};

/** How close to the top, in pixels, scrolling back starts loading earlier messages. */
const OLDER_MARGIN = 600;

export function Conversation({
  turns,
  sessionId,
  loading,
  older,
  steering = [],
  sending = [],
  onInterrupt,
  interrupting = false,
  thread,
  onOpenThread,
}: {
  turns: readonly Turn[];
  sessionId: string;
  loading: boolean;
  older?: OlderHistory;
  /** Messages sent into the running turn that its next step boundary hasn't delivered yet. */
  steering?: readonly QueuedMessage[];
  /** Prompts just sent, shown until the conversation has them: quiet, and never a second copy. */
  sending?: readonly Sending[];
  /** Stop the running turn and send this steer now, rather than after the current step. */
  onInterrupt?: (id: number) => void;
  /** An interrupt or another queue change is in flight. */
  interrupting?: boolean;
} & ThreadLookup) {
  const scroll = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const reader = useRef(readerInput());
  const lastTop = useRef(0);
  // Scroll height before earlier messages are prepended, to keep the reader's place once they arrive.
  const anchor = useRef<{ before: number; height: number }>(undefined);
  const load = useRef(older?.load);
  const before = older?.before;
  const olderLoading = older?.loading ?? false;
  const olderError = Boolean(older?.error);

  function loadOlder(until?: number) {
    if (scroll.current && before !== undefined)
      anchor.current = { before, height: scroll.current.scrollHeight };
    load.current?.(until);
  }

  const [now, setNow] = useState(Date.now);
  const index = older?.index;

  const marks = useMemo(
    () => wholeRail(index ?? [], railMarks(turns), before),
    [index, turns, before],
  );

  /** A rail mark whose turn isn't loaded yet: earlier messages load until it is, then the rail jumps there. */
  const [seeking, setSeeking] = useState<string>();

  const running = turns.some((turn) => turn.running);
  const [sessions] = useState(() => new Map<string, Map<string, boolean>>());
  const choices = sessions.get(sessionId) ?? new Map<string, boolean>();

  sessions.set(sessionId, choices);

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);

    return () => clearInterval(timer);
  }, [running, sessionId]);

  useLayoutEffect(() => {
    pinned.current = true;
    setSeeking(undefined);
  }, [sessionId]);

  // Fetch back to the turn the rail is reaching for, one request at a time; a failure waits for Retry.
  useEffect(() => {
    if (seeking === undefined) return;

    const entry = markEntry(seeking);

    if (entry === undefined || before === undefined || entry > before) {
      // Loaded (the rail has jumped), or nothing more to load.
      setSeeking(undefined);

      return;
    }

    if (!olderLoading && !olderError) loadOlder(entry);
  }, [seeking, before, olderLoading, olderError]);
  useLayoutEffect(() => {
    load.current = older?.load;
  });
  useLayoutEffect(() => {
    const element = scroll.current;

    if (!element) return;

    if (pinned.current) {
      if (!selecting(element)) element.scrollTop = element.scrollHeight;
    } else if (anchor.current && anchor.current.before !== before) {
      // Earlier messages went in above the reader: move down by what they added.
      element.scrollTop += element.scrollHeight - anchor.current.height;
      anchor.current = undefined;
    } else if (anchor.current) {
      // Live updates append below the reader without moving them; measure from here.
      anchor.current.height = element.scrollHeight;
    }
  }, [turns, before, steering.length]);

  // Load earlier messages once the top of the conversation comes near, and again after each page while it
  // stays near (a short page, or a tall window).
  useEffect(() => {
    const root = scroll.current;
    const target = top.current;

    // After a failure, only the Retry button asks again.
    if (before === undefined || olderLoading || olderError || !root || !target) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) loadOlder();
      },
      { root, rootMargin: `${OLDER_MARGIN}px 0px 0px 0px` },
    );

    observer.observe(target);

    return () => observer.disconnect();
  }, [before, olderLoading, olderError, sessionId]);

  return (
    <div className="conversation-frame">
      <div
        className="conversation-scroll"
        ref={scroll}
        onScroll={(event) => {
          const element = event.currentTarget;
          const movedDown = element.scrollTop > lastTop.current;

          lastTop.current = element.scrollTop;

          // Leaving the bottom, by any means, stops following. Only the reader scrolling down to it starts
          // again: when content below shrinks the browser moves the view up to the new bottom itself, and
          // that must not re-pin them, even moments after they turned the wheel.
          if (!atBottom(element)) pinned.current = false;
          else if (movedDown && reader.current.scrolling()) pinned.current = true;
        }}
        // Scrolling up stops following at once, from the input itself: a live update can land before the
        // browser delivers the scroll event, and would snap the reader straight back down. Input that
        // scrolls a tool result's own output instead leaves the conversation where it is.
        onWheel={(event) => {
          reader.current.mark();

          if (event.deltaY < 0) {
            if (!innerScroller(event.target, event.currentTarget)) pinned.current = false;
          }
          // Already at the bottom, scrolling down moves nothing and fires no scroll event.
          else if (event.deltaY > 0 && atBottom(event.currentTarget)) pinned.current = true;
        }}
        onTouchStart={(event) => reader.current.touch(event.touches[0]?.clientY)}
        onTouchMove={(event) => {
          // A finger moving down the screen drags the conversation toward earlier messages.
          if (
            reader.current.touch(event.touches[0]?.clientY) > 0 &&
            !innerScroller(event.target, event.currentTarget)
          )
            pinned.current = false;
        }}
        onPointerDown={() => reader.current.hold()}
        onKeyDown={(event) => {
          reader.current.mark();

          if (SCROLL_UP_KEYS.has(event.key)) pinned.current = false;
          else if (SCROLL_DOWN_KEYS.has(event.key) && atBottom(event.currentTarget))
            pinned.current = true;
        }}
      >
        <div className="conversation-content">
          <div ref={top} aria-hidden="true" />
          {before !== undefined && turns.length > 0 && older && (
            <div className="history-loader">
              {older.error ? (
                <p role="alert">
                  {older.error}{" "}
                  <button type="button" onClick={() => loadOlder(seekingEntry(seeking))}>
                    Retry
                  </button>
                </p>
              ) : olderLoading ? (
                <p role="status">Loading earlier messages…</p>
              ) : (
                <button type="button" onClick={() => loadOlder()}>
                  Show earlier messages
                </button>
              )}
            </div>
          )}
          {loading && turns.length === 0 && (
            <p className="conversation-status" role="status">
              Loading conversation…
            </p>
          )}
          {!loading && turns.length === 0 && sending.length === 0 && (
            <p className="conversation-status">Send a message to start.</p>
          )}
          <TurnList
            turns={turns}
            choices={choices}
            now={now}
            thread={thread}
            onOpenThread={onOpenThread}
          />
          {steering.map((item) => (
            <section key={`steer-${item.id}`} className="turn">
              <article className="prompt pending" aria-label="steering message">
                <div className="prompt-meta">
                  <span role="status">Sending after the current step…</span>
                  <span>You</span>
                </div>
                <div className="prompt-bubble">
                  <Prose text={item.text} />
                </div>
                {onInterrupt && (
                  <button
                    type="button"
                    className="steer-interrupt"
                    disabled={interrupting}
                    title="Stop what the agent is doing, including a running command, and send this now"
                    onClick={() => onInterrupt(item.id)}
                  >
                    <BoltIcon aria-hidden="true" />
                    Interrupt and send now
                  </button>
                )}
              </article>
            </section>
          ))}
          {sending.map((item) => (
            <SendingPrompt key={`sending-${item.requestId}`} sending={item} />
          ))}
        </div>
      </div>
      <TurnRail
        marks={marks}
        containerRef={scroll}
        leaveLatest={() => {
          pinned.current = false;
        }}
        seeking={seeking}
        onSeek={setSeeking}
        now={now}
      />
    </div>
  );
}

type PromptImage = { src: string; name: string };

/** The browser knows a local attachment's size before its authenticated transcript URL loads. */
function PromptImageButton({ image }: { image: PromptImage }) {
  const size = localImageSize(image.src);

  return (
    <button
      type="button"
      className="prompt-image"
      aria-label={`Preview ${image.name}`}
      aria-haspopup="dialog"
      onClick={(event) =>
        openImagePreview({
          ...image,
          opener: event.currentTarget,
          composer:
            document.querySelector<HTMLElement>(".composer-shell") ??
            document.querySelector<HTMLElement>(".composer-area"),
        })
      }
    >
      <img
        src={image.src}
        alt={image.name}
        loading="lazy"
        width={size?.width}
        height={size?.height}
        style={size && { containIntrinsicSize: `${size.width}px ${size.height}px` }}
      />
    </button>
  );
}

/** Explicit pairs, rather than flex wrapping: even three small portraits need a second row. */
function PromptImages({ images }: { images: readonly PromptImage[] }) {
  const rows: PromptImage[][] = [];

  for (let i = 0; i < images.length; i += 2) rows.push(images.slice(i, i + 2));

  return (
    <div
      className={images.length === 1 ? "prompt-images single" : "prompt-images multiple"}
      role="group"
      aria-label="Attached images"
    >
      {rows.map((row, i) => (
        <div className="prompt-image-row" key={i}>
          {row.map((image, j) => (
            <PromptImageButton key={`${image.name}:${j}`} image={image} />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * A prompt just sent, before the conversation has its entry: the owner's own bubble at the end of
 * the transcript, quieter than a delivered one, so a send reads as done at once. The server's own
 * entry replaces it (pending-sends.ts), so it never shows twice.
 */
function SendingPrompt({ sending }: { sending: Sending }) {
  const images = sending.attachments.filter(
    (item): item is ImageAttachment => item.kind === "image",
  );

  const documents = sending.attachments.filter(
    (item): item is DocumentAttachment => item.kind === "document",
  );

  const files = sending.attachments.filter((item): item is FileAttachment => item.kind === "file");

  return (
    <section className="turn" data-sending={sending.requestId}>
      <article className="prompt pending" aria-label="sending message">
        <div className="prompt-meta">
          {!sending.acked && <span role="status">Sending…</span>}
          <span>You</span>
        </div>
        {images.length > 0 && (
          <PromptImages
            images={images.map((image) => ({ src: image.preview, name: image.name }))}
          />
        )}
        {(sending.content.trim() || documents.length > 0 || files.length > 0) && (
          <div className="prompt-bubble">
            {sending.content.trim() && <Prose text={sending.content} />}
            {documents.length > 0 && (
              <ul className="prompt-documents" aria-label="Attached PDFs">
                {documents.map((document) => (
                  <li key={document.id}>
                    <DocumentChip name={document.name} pages={document.pages} />
                  </li>
                ))}
              </ul>
            )}
            {files.length > 0 && (
              <ul className="prompt-documents" aria-label="Attached files">
                {files.map((file) => (
                  <li key={file.id}>
                    <FileChip name={file.name} size={file.size} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </article>
    </section>
  );
}

/** How close to the bottom counts as at it: room for fractional scroll positions, not for a line of text. */
const BOTTOM_SLACK = 3;

/** How long after the reader's last wheel, key or pointer release a scroll is still theirs. */
const READER_WINDOW = 1000;

/** A fling keeps scrolling for seconds after the finger lifts, and iOS sends nothing meanwhile. */
const TOUCH_WINDOW = 6000;
const SCROLL_UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const SCROLL_DOWN_KEYS = new Set(["ArrowDown", "PageDown", "End", " "]);

function atBottom(element: HTMLElement) {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= BOTTOM_SLACK;
}

/** Tells the reader's own scrolling apart from the browser's: a held pointer or finger, or recent input. */
function readerInput() {
  let last = -Infinity;
  let lastTouch = -Infinity;
  let touchY: number | undefined;
  let held = false;

  function release() {
    held = false;
    last = performance.now();
    window.removeEventListener("pointerup", release);
    window.removeEventListener("pointercancel", release);
  }

  return {
    mark() {
      last = performance.now();
    },
    // Released anywhere: a scrollbar drag often ends outside the conversation.
    hold() {
      held = true;
      window.addEventListener("pointerup", release);
      window.addEventListener("pointercancel", release);
    },
    /** Records a finger at `y`; returns how far it moved down since the last one. */
    touch(y: number | undefined) {
      lastTouch = performance.now();
      const moved = y === undefined || touchY === undefined ? 0 : y - touchY;
      touchY = y;

      return moved;
    },
    scrolling() {
      const now = performance.now();

      return held || now - last < READER_WINDOW || now - lastTouch < TOUCH_WINDOW;
    },
  };
}

/** A box between `target` and `root`, such as a tool result's output, that scrolls up itself. */
function innerScroller(target: EventTarget, root: HTMLElement) {
  for (let node = target instanceof Element ? target : null; node && node !== root;) {
    if (
      node instanceof HTMLElement &&
      node.scrollTop > 0 &&
      node.scrollHeight > node.clientHeight &&
      /auto|scroll/.test(getComputedStyle(node).overflowY)
    )
      return true;
    node = node.parentElement;
  }

  return false;
}

/** Selecting text is working with it: following would drag the selection away. */
function selecting(element: HTMLElement) {
  const selection = window.getSelection();

  return Boolean(
    selection &&
    !selection.isCollapsed &&
    (element.contains(selection.anchorNode) || element.contains(selection.focusNode)),
  );
}

function seekingEntry(seeking: string | undefined) {
  return seeking === undefined ? undefined : markEntry(seeking);
}

function TurnView({ turn, now, thread, onOpenThread }: { turn: Turn; now: number } & ThreadLookup) {
  const started = turn.prompt?.at ?? turn.startedAt;

  // Threads this turn started stay visible as cards even when the work log is folded.
  const spawned = turn.items.flatMap((item) =>
    item.kind === "steps"
      ? item.steps.flatMap((step) => {
          const id = spawnedThreadId(step.name, step.status, step.output);

          return id ? [id] : [];
        })
      : [],
  );

  return (
    <section className="turn" data-turn={turn.prompt ? turn.id : undefined}>
      {turn.compaction && (
        <CompactionNotice
          id={turn.compaction.id}
          text={turn.compaction.text}
          at={turn.compaction.at}
          now={now}
        />
      )}
      {turn.prompt?.scheduled && (
        <ScheduledNotice
          id={turn.id}
          text={turn.prompt.text}
          deliveredAt={turn.prompt.at}
          now={now}
        />
      )}
      {turn.prompt?.ciWait && (
        <CiWaitNotice
          id={turn.id}
          wake={turn.prompt.ciWait}
          prompt={turn.prompt.text}
          deliveredAt={turn.prompt.at}
          now={now}
        />
      )}
      {turn.prompt?.sessionMessage && (
        <SessionMessageNotice
          id={turn.id}
          message={turn.prompt.sessionMessage}
          session={thread?.(turn.prompt.sessionMessage.session)}
          deliveredAt={turn.prompt.at}
          now={now}
          onOpen={onOpenThread}
        />
      )}
      {turn.prompt &&
        !turn.prompt.scheduled &&
        !turn.prompt.ciWait &&
        !turn.prompt.sessionMessage && (
          <article className="prompt" aria-label="user message">
            {turn.prompt.at !== undefined && (
              <div className="prompt-meta">
                <time dateTime={new Date(turn.prompt.at).toISOString()}>
                  {ago(turn.prompt.at, now)}
                </time>
                {turn.prompt.slack ? (
                  <span className="prompt-origin">
                    From Slack · {turn.prompt.slack.name} ·{" "}
                    {turn.prompt.slack.place === "a channel" ? "channel" : turn.prompt.slack.place}
                  </span>
                ) : (
                  <span>You</span>
                )}
              </div>
            )}
            {Boolean(turn.prompt.images?.length) && (
              <PromptImages images={turn.prompt.images ?? []} />
            )}
            {(turn.prompt.text.trim() ||
              Boolean(turn.prompt.documents?.length) ||
              Boolean(turn.prompt.files?.length)) && (
              <div className="prompt-bubble">
                {turn.prompt.text.trim() && <Prose text={turn.prompt.text} />}
                {turn.prompt.documents && (
                  <ul className="prompt-documents" aria-label="Attached PDFs">
                    {turn.prompt.documents.map((document, index) => (
                      <li key={index}>
                        <DocumentChip name={document.name} pages={document.pages} />
                      </li>
                    ))}
                  </ul>
                )}
                {turn.prompt.files && (
                  <ul className="prompt-documents" aria-label="Attached files">
                    {turn.prompt.files.map((file, index) => (
                      <li key={index}>
                        <FileChip name={file.name} size={file.size} path={file.path} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </article>
        )}
      {turn.items.length > 0 && <WorkLog turn={turn} now={now} />}
      {spawned.length > 0 && onOpenThread && (
        <ThreadCards ids={[...new Set(spawned)]} lookup={thread} onOpen={onOpenThread} />
      )}
      {turn.answer && (
        <Answer id={turn.answer.id} text={turn.answer.text} at={turn.endedAt} now={now} />
      )}
      {turn.ownerQuestion && (
        <Answer
          id={turn.ownerQuestion.id}
          text={turn.ownerQuestion.text}
          at={turn.endedAt}
          now={now}
          question
        />
      )}
      {turn.interrupted && (
        <p className="interrupted-notice" role="status">
          Interrupted to send your next message.
        </p>
      )}
      {turn.failure && (
        <div className="run-failure" role={turn.failure.reason === "aborted" ? "status" : "alert"}>
          <strong>
            {turn.failure.reason === "aborted" ? "Agent stopped" : "Task ended without an answer"}
          </strong>
          <p>{turn.failure.detail || failureReason(turn.failure.reason)}</p>
        </div>
      )}
      {turn.running && turn.retry && (
        <p className="retry-status" role="status">
          Retrying {turn.retry.at > now ? `in ${duration(turn.retry.at - now)}` : "now"}…{" "}
          {turn.retry.error}
        </p>
      )}
      {turn.running && (
        <p className="running-footer" role="status">
          <span className="status-dot working" />
          {turn.activity ?? "Working"}
          {started !== undefined && (
            <span aria-live="off"> · {duration(Math.max(0, now - started))}</span>
          )}
        </p>
      )}
    </section>
  );
}

/**
 * A prompt a schedule delivered, the agent's own check-back or the owner's "send later": a
 * notice rather than a bubble, since nobody typed it at this moment. Its text stays one click away.
 */
function ScheduledNotice({
  id,
  text,
  deliveredAt,
  now,
}: {
  id: string;
  text: string;
  deliveredAt?: number;
  now: number;
}) {
  const disclosure = useDisclosure(`scheduled-${id}`, false);

  return (
    <details className="scheduled-notice" aria-label="scheduled message" {...disclosure}>
      <summary>
        <ClockIcon aria-hidden="true" />
        <span className="scheduled-title">Scheduled message</span>
        {deliveredAt !== undefined && (
          <time dateTime={new Date(deliveredAt).toISOString()}>{ago(deliveredAt, now)}</time>
        )}
        <ChevronRightIcon className="disclosure" />
      </summary>
      <div className="scheduled-body">
        <Prose text={text} />
      </div>
    </details>
  );
}

/**
 * A compaction summary: the earlier conversation folded into a summary the agent carries forward.
 * A notice rather than the owner's bubble, since nobody typed it, and folded shut because it is
 * long: its text stays one click away, as a delivered schedule's or another session's message does.
 */
function CompactionNotice({
  id,
  text,
  at,
  now,
}: {
  id: string;
  text: string;
  at?: number;
  now: number;
}) {
  const disclosure = useDisclosure(`compaction-${id}`, false);

  return (
    <details className="scheduled-notice" aria-label="conversation summary" {...disclosure}>
      <summary>
        <DocumentTextIcon aria-hidden="true" />
        <span className="scheduled-title">Earlier conversation summarised</span>
        {at !== undefined && <time dateTime={new Date(at).toISOString()}>{ago(at, now)}</time>}
        <ChevronRightIcon className="disclosure" />
      </summary>
      <div className="scheduled-body">
        <Prose text={text} />
      </div>
    </details>
  );
}

const CI_WAIT_ICONS = {
  passed: CheckCircleIcon,
  failed: XCircleIcon,
  closed: CheckBadgeIcon,
  timed_out: ClockIcon,
  finished: CheckBadgeIcon,
};

/**
 * A CI wait woke the agent: what happened to the checks, as a notice rather than a bubble, since
 * the owner didn't type it. What GitHub reported and the agent's own follow-up are one click away.
 */
function CiWaitNotice({
  id,
  wake,
  prompt,
  deliveredAt,
  now,
}: {
  id: string;
  wake: NonNullable<NonNullable<Turn["prompt"]>["ciWait"]>;
  prompt: string;
  deliveredAt?: number;
  now: number;
}) {
  const disclosure = useDisclosure(`ci-wait-${id}`, false);
  const Icon = CI_WAIT_ICONS[wake.outcome];

  return (
    <details
      className="scheduled-notice ci-wait-notice"
      data-outcome={wake.outcome}
      aria-label={WAKE_LABELS[wake.kind]}
      {...disclosure}
    >
      <summary>
        <Icon aria-hidden="true" />
        <span className="scheduled-title">{wake.headline}</span>
        {deliveredAt !== undefined && (
          <time dateTime={new Date(deliveredAt).toISOString()}>{ago(deliveredAt, now)}</time>
        )}
        <ChevronRightIcon className="disclosure" />
      </summary>
      <div className="scheduled-body">
        <Prose text={wake.trigger} />
        {prompt && <p className="ci-wait-next">Then: {prompt}</p>}
      </div>
    </details>
  );
}

const WAKE_LABELS = {
  ci: "CI wait result",
  session_turn: "Session wait result",
  shell_job: "Background command result",
} as const;

/**
 * Another session's send_to_session: a worker reporting back, the server's notice that a worker's
 * run died, or a session's message. A notice rather than a bubble, since the owner didn't type it;
 * its words and the facts the server computed from the worker's transcript are one click away.
 */
function SessionMessageNotice({
  id,
  message,
  session,
  deliveredAt,
  now,
  onOpen,
}: {
  id: string;
  message: NonNullable<NonNullable<Turn["prompt"]>["sessionMessage"]>;
  session?: ThreadSession;
  deliveredAt?: number;
  now: number;
  onOpen?: (id: string) => void;
}) {
  const disclosure = useDisclosure(`child-report-${id}`, false);
  const failed = message.kind === "report" && message.failed;
  const outcome = message.kind === "message" ? "message" : failed ? "failed" : "answered";
  const Icon = failed ? ExclamationTriangleIcon : UsersIcon;
  const name = session?.title ?? message.session;
  const label = message.kind === "message" ? "Message from" : failed ? "Failed" : "Report";

  return (
    <details
      className="scheduled-notice child-report-notice"
      data-outcome={outcome}
      aria-label={message.kind === "message" ? "session message" : "child session report"}
      {...disclosure}
    >
      <summary>
        <Icon aria-hidden="true" />
        <span className="scheduled-title">
          {label}
          {message.kind === "message" ? " " : ": "}
          {name}
        </span>
        {deliveredAt !== undefined && (
          <time dateTime={new Date(deliveredAt).toISOString()}>{ago(deliveredAt, now)}</time>
        )}
        <ChevronRightIcon className="disclosure" />
      </summary>
      <div className="scheduled-body">
        <Prose text={message.text} />
        {message.kind === "report" && message.evidence && (
          <div className="child-report-facts">
            <p className="child-report-label">Computed by the server from its transcript</p>
            <pre className="child-report-evidence">{evidenceBody(message.evidence)}</pre>
          </div>
        )}
        {onOpen && (
          <button
            type="button"
            className="child-report-open"
            onClick={() => onOpen(message.session)}
          >
            Open {name}
          </button>
        )}
      </div>
    </details>
  );
}

/** The evidence block without its header line, which the label above already says. */
const evidenceBody = (evidence: string) => evidence.split("\n").slice(1).join("\n");

function failureReason(reason: string) {
  switch (reason) {
    case "model_error":
      return "The model request failed. Send another message to try again.";
    case "no_model":
      return "The selected model is unavailable.";
    case "aborted":
      return "This task was stopped before the agent answered.";
    case "turn_limit":
      return "The agent reached its tool-round limit. Send another message to continue.";
    case "nothing_to_answer":
      return "The run ended with no message to answer.";
    default:
      return `The agent could not complete this task (${reason}). Send another message to try again.`;
  }
}

/**
 * Open/closed choices the user made in this conversation, keyed by disclosure
 * id. Kept above the turn tree so a choice survives a remount (for example
 * when a live message is saved and its turn is rebuilt).
 */
const DisclosureChoices = createContext<Map<string, boolean>>(new Map());

/** Each turn of a transcript, without the scroller, rail or history loading around it. */
export function TurnList({
  turns,
  choices,
  now,
  thread,
  onOpenThread,
}: {
  turns: readonly Turn[];
  /** Open/closed choices made in this conversation, kept by the caller across remounts. */
  choices: Map<string, boolean>;
  now: number;
} & ThreadLookup) {
  return (
    <DisclosureChoices.Provider value={choices}>
      {turns.map((turn) => (
        <TurnView key={turn.id} turn={turn} now={now} thread={thread} onOpenThread={onOpenThread} />
      ))}
    </DisclosureChoices.Provider>
  );
}

/**
 * Disclosure state for a step <details>. It starts in its default state and
 * only the user opens or closes it afterwards: run status never toggles it, so
 * it can't flash while the agent works.
 */
function useDisclosure(id: string, initial: boolean) {
  const choices = useContext(DisclosureChoices);
  const [open, setOpen] = useState(() => choices.get(id) ?? initial);

  return {
    open,
    onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => {
      const next = event.currentTarget.open;

      if (next === open) return;
      choices.set(id, next);
      setOpen(next);
    },
  };
}

function WorkLog({ turn, now }: { turn: Turn; now: number }) {
  // The work log is opened once when it appears (if running, failed, or with no answer yet, so
  // nothing the agent wrote is hidden) and is otherwise left entirely to the user.
  const [open, setOpen] = useState(() => turn.running || Boolean(turn.failure) || !turn.answer);

  const disclosure = {
    open,
    onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => setOpen(event.currentTarget.open),
  };

  const started = turn.prompt?.at ?? turn.startedAt;

  const elapsed =
    started !== undefined && turn.endedAt !== undefined ? duration(turn.endedAt - started) : "";

  const changed = useMemo(
    () => diffTotal(turn.items.flatMap((item) => (item.kind === "steps" ? item.steps : []))),
    [turn.items],
  );

  return (
    <details className="work-log" {...disclosure}>
      <summary>
        <ChevronRightIcon className="disclosure" />
        <span className="work-label">{turn.running ? "Working" : "Worked"}</span>
        <span className="work-meta">
          {[!turn.running && elapsed, stepCount(turn.steps)].filter(Boolean).join(" · ")}
        </span>
        {changed && <DiffStat diff={changed} />}
      </summary>
      <div className="work-timeline">
        {turn.items.map((item) => (
          <Fragment key={item.id}>
            {item.kind === "text" && <Prose text={item.text} />}
            {item.kind === "fallback" && (
              <p className="fallback-note" role="note">
                <ArrowsRightLeftIcon aria-hidden="true" />
                <span>
                  {item.text ?? (
                    <>
                      Switched to <strong>{modelName(item.to)}</strong>: {modelName(item.from)} ran
                      out of usage
                    </>
                  )}
                </span>
              </p>
            )}
            {item.kind === "notice" && (
              <p className="fallback-note" role="alert">
                <ArrowsRightLeftIcon aria-hidden="true" />
                <span>{item.text}</span>
              </p>
            )}
            {item.kind === "steps" && <StepGroup id={item.id} steps={item.steps} now={now} />}
          </Fragment>
        ))}
      </div>
    </details>
  );
}

function stepCount(count: number) {
  return count === 0 ? "" : `${count} ${count === 1 ? "step" : "steps"}`;
}

function StepGroup({ id, steps, now }: { id: string; steps: readonly Step[]; now: number }) {
  const running = steps.some((step) => step.status === "running");
  const failed = steps.some((step) => step.status === "error");
  const disclosure = useDisclosure(id, false);
  const changed = useMemo(() => diffTotal(steps), [steps]);

  return (
    <details className="step-group" {...disclosure}>
      <summary>
        <ChevronRightIcon className="disclosure" />
        <span>{stepCount(steps.length)}</span>
        {changed && <DiffStat diff={changed} />}
        {running && <span className="status-dot working" aria-label="Running" />}
        {failed && <ExclamationCircleIcon className="step-error" aria-label="A step failed" />}
      </summary>
      <ol>
        {steps.map((step) => (
          <li key={step.id}>
            <StepDetails step={step} now={now} />
          </li>
        ))}
      </ol>
    </details>
  );
}

/** One row per tool call, collapsed to a single line until the user opens it. */
function StepDetails({ step, now }: { step: Step; now: number }) {
  const disclosure = useDisclosure(`step-${step.id}`, false);
  const output = useMemo(() => formatToolOutput(step.output), [step.output]);
  const failed = step.status === "error" || output.exitCode !== undefined || output.failed;
  const elapsed = stepElapsed(step, now);

  return (
    <details className="step" {...disclosure}>
      <summary title={step.detail || undefined}>
        <StepIcon name={step.name} status={step.status} failed={Boolean(failed)} />
        <span className="step-name">{step.name}</span>
        {step.file ? (
          <FileLabel prefix={step.file.prefix} path={step.file.path} />
        ) : (
          step.detail && <code className="step-detail">{oneLine(step.detail)}</code>
        )}
        {step.diff && <DiffStat diff={step.diff} />}
        {output.exitCode !== undefined && <span className="step-exit">exit {output.exitCode}</span>}
        {elapsed && <span className="step-time">{elapsed}</span>}
      </summary>
      <div className="step-body">
        {output.sections.length ? (
          <pre className="step-output">
            {output.sections.map((section, index) => (
              <span key={index} className={`output-${section.kind}`}>
                {section.text}
              </span>
            ))}
          </pre>
        ) : (
          <p className="step-placeholder">{stepPlaceholder(step.status)}</p>
        )}
        {step.images?.map((src) => (
          <a key={src} href={src} target="_blank" rel="noopener noreferrer">
            <img
              src={src}
              alt="Browser Run screenshot"
              loading="lazy"
              style={{ maxWidth: "100%", height: "auto" }}
            />
          </a>
        ))}
      </div>
    </details>
  );
}

function stepElapsed(step: Step, now: number) {
  if (step.startedAt === undefined) return "";

  const end = step.endedAt ?? (step.status === "running" ? now : undefined);

  if (end === undefined) return "";

  const ms = Math.max(0, end - step.startedAt);

  return ms < 1000 ? "<1s" : duration(ms);
}

/** Lines added and removed, as `+12 -3`; zero counts are left out. */
function DiffStat({ diff }: { diff: DiffStats }) {
  if (diff.added === 0 && diff.removed === 0) return null;

  return (
    <span
      className="diff-stat"
      aria-label={`${diff.added} ${diff.added === 1 ? "line" : "lines"} added, ${diff.removed} removed`}
    >
      {diff.added > 0 && <span className="diff-added">+{diff.added}</span>}
      {diff.removed > 0 && <span className="diff-removed">-{diff.removed}</span>}
    </span>
  );
}

const toolIcons = new Map(
  Object.entries({
    shell: CommandLineIcon,
    bash: CommandLineIcon,
    read_file: DocumentTextIcon,
    edit: PencilIcon,
    write: PencilIcon,
    edit_file: PencilIcon,
    write_file: PencilIcon,
    github: CodeBracketIcon,
    workspace: FolderIcon,
    preview: EyeIcon,
    spawn_task: UsersIcon,
    send_to_session: UsersIcon,
    list_children: UsersIcon,
    task_status: UsersIcon,
    cancel_task: UsersIcon,
    schedule_prompt: ClockIcon,
    list_scheduled_prompts: ClockIcon,
    cancel_scheduled_prompt: ClockIcon,
    wait_for: CheckBadgeIcon,
    cancel_wait: CheckBadgeIcon,
  }),
);

/** The tool's icon, tinted by status: amber while running, red on failure. */
function StepIcon({
  name,
  status,
  failed,
}: {
  name: string;
  status: Step["status"];
  failed: boolean;
}) {
  const Icon = toolIcons.get(name) ?? WrenchIcon;
  const state = status === "running" || status === "pending" ? status : failed ? "error" : "done";

  const label = { running: "Running", pending: "Queued", error: "Failed", done: "Done" }[state];

  return <Icon className={`step-status step-${state}`} aria-label={label} />;
}

/** A file path as a type badge, a dimmed directory and the file name. */
function FileLabel({ prefix, path }: { prefix: string; path: string }) {
  const slash = path.lastIndexOf("/");
  const directory = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";

  return (
    <span className="step-file">
      {prefix && <code className="step-file-prefix">{prefix}</code>}
      {extension && (
        <span className={`file-badge file-${fileKind(extension)}`}>{extension.toUpperCase()}</span>
      )}
      <span className="step-file-path">
        {directory && <span className="step-file-dir">{directory}</span>}
        <span className="step-file-name">{name}</span>
      </span>
    </span>
  );
}

const fileKinds: Record<string, string> = Object.fromEntries(
  Object.entries({
    ts: ["ts", "tsx", "mts", "cts"],
    js: ["js", "jsx", "mjs", "cjs"],
    sh: ["sh", "bash", "zsh"],
    data: ["json", "jsonc", "yml", "yaml", "toml"],
    style: ["css", "scss", "html"],
  }).flatMap(([kind, extensions]) => extensions.map((extension) => [extension, kind])),
);

function fileKind(extension: string) {
  return fileKinds[extension] ?? "other";
}

function stepPlaceholder(status: Step["status"]) {
  switch (status) {
    case "running":
      return "Running…";
    case "pending":
      return "Queued";
    default:
      return "No output";
  }
}

/**
 * A turn's reply, and also the question an answerless turn put to the owner: the same text and
 * actions, labelled so the owner knows the turn is waiting on them rather than finished.
 */
function Answer({
  id,
  text,
  at,
  now,
  question = false,
}: {
  id: string;
  text: string;
  at?: number;
  now: number;
  question?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyError(false);
    } catch {
      setCopyError(true);
    }
  }

  return (
    <article
      className="answer"
      aria-label={question ? "question for you" : "assistant message"}
      data-message={id}
    >
      {question && <p className="answer-label">Question for you</p>}
      <Prose text={text} />
      <div className="answer-actions">
        {at !== undefined && <time dateTime={new Date(at).toISOString()}>{ago(at, now)}</time>}
        <IconButton label={copied ? "Message copied" : "Copy message"} onClick={() => void copy()}>
          {copied ? <CheckIcon /> : <DocumentDuplicateIcon />}
        </IconButton>
        {copyError && (
          <span role="status" className="error-text">
            Could not copy. Select the text instead.
          </span>
        )}
      </div>
    </article>
  );
}

export function Composer({
  onSend,
  onStop,
  pending,
  running,
  modelControl,
  draftKey,
  queued,
  onSteerQueued,
  onEditQueued,
  onDeleteQueued,
  onReorderQueue,
  activity,
}: {
  /**
   * Sends now; while a run works, the message joins it at its next step (it never queues).
   * Resolves false when the message never reached the session, so the composer puts it back.
   */
  onSend: (
    content: string,
    requestId: string,
    attachments: readonly Attachment[],
  ) => Promise<boolean>;
  onStop: () => void;
  pending: boolean;
  running: boolean;
  /** The session's model pill (`ModelControl`), owned by the workspace. */
  modelControl: ReactNode;
  draftKey: string;
  /** Messages waiting for the next turn; steers already show in the conversation. */
  queued: readonly QueuedMessage[];
  onSteerQueued: (id: number) => void;
  /**
   * Withdraws a queued message for editing and resolves with its original text, or "refused"
   * when the server answered that it can't (it
   * was already delivered, or isn't the owner's text), "unknown" when no answer came back.
   */
  onEditQueued: (id: number) => Promise<{ content: string } | "refused" | "unknown">;
  onDeleteQueued: (id: number) => void;
  onReorderQueue: (order: readonly number[]) => Promise<boolean>;
  /** Changes as the conversation moves, so "send later" picks up schedules the agent makes. */
  activity: number;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const [retry, setRetry] = useState<{
    content: string;
    requestId: string;
    session: string;
    attachments: readonly Attachment[];
  } | null>(null);

  const [images, setImages] = useState<Record<string, Attachment[]>>({});
  const [attachError, setAttachError] = useState("");
  const content = drafts[draftKey] ?? "";
  const attachments = images[draftKey] ?? [];
  const field = useRef<HTMLTextAreaElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const preview = useImagePreview();

  const setAttachments = (next: Attachment[]) =>
    setImages((values) => ({ ...values, [draftKey]: next }));

  // Switching sessions leaves the previous session's preview behind.
  useEffect(() => {
    closeImagePreview();
  }, [draftKey]);

  const input = useAttachmentInput(attachments, setAttachments, setAttachError, pending);

  // The whole window can drop files here while this composer can take them.
  useDropTarget(!pending && !input.reading && !attachmentsFull(attachments), field, input.add, () =>
    field.current?.focus(),
  );

  // Escape twice while a run works stops it: the first press arms, a second within the window stops.
  const escArmed = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (!running) {
      clearTimeout(escArmed.current);
      escArmed.current = undefined;
    }
  }, [running]);

  useEffect(() => () => clearTimeout(escArmed.current), []);

  function escape() {
    if (escArmed.current) {
      clearTimeout(escArmed.current);
      escArmed.current = undefined;
      onStop();

      return;
    }

    escArmed.current = setTimeout(() => {
      escArmed.current = undefined;
    }, ESC_STOP_WINDOW_MS);
  }

  async function edit(id: number) {
    const item = queued.find((candidate) => candidate.id === id);

    if (!item) return;

    // The text goes into the draft before the server withdraws it, so a lost response never
    // loses the message. Only a definite refusal takes it back out.
    const before = drafts[draftKey] ?? "";
    const after = before.trim() ? `${before}\n\n${item.text}` : item.text;

    setDrafts((values) => ({ ...values, [draftKey]: after }));
    field.current?.focus();

    const result = await onEditQueued(id);

    if (result === "unknown") return;

    // The preview is redacted like the transcript; the server returns the original text.
    const restored =
      result === "refused"
        ? before
        : before.trim()
          ? `${before}\n\n${result.content}`
          : result.content;

    setDrafts((values) =>
      values[draftKey] === after ? { ...values, [draftKey]: restored } : values,
    );
  }

  async function submit() {
    if ((!content.trim() && !attachments.length) || pending || input.reading) return;

    // Only a draft that came back from a failed send reuses its request ID: the server then takes
    // it once however many times it is retried. Every new send gets a fresh one, even the same
    // words again, or the server would admit the second send as the first.
    const requestId =
      retry?.content === content &&
      retry.session === draftKey &&
      retry.attachments.length === attachments.length &&
      retry.attachments.every((image, index) => image.id === attachments[index]?.id)
        ? retry.requestId
        : crypto.randomUUID();

    setRetry(null);

    // The composer clears now, not when the server answers: the message shows in the conversation
    // as it goes, and the owner can type the next one. `send` puts it back if it never lands.
    setDrafts((values) => ({ ...values, [draftKey]: "" }));
    setImages((values) => ({ ...values, [draftKey]: [] }));
    setAttachError("");
    // The conversation scrolls to the just-sent message; its image preview would be in the way.
    closeImagePreview();

    if (await onSend(content, requestId, attachments)) return;

    // Nothing the owner typed since is ever replaced: their words stay, and the failed message
    // goes back below them, with its attachments. What went back is a retry from here on.
    setRetry({ content, requestId, session: draftKey, attachments });
    setDrafts((values) => {
      const typed = values[draftKey] ?? "";

      return {
        ...values,
        [draftKey]: typed.trim() ? `${typed}\n\n${content}` : content,
      };
    });
    setImages((values) => {
      const kept = values[draftKey] ?? [];
      const added = attachments.filter((item) => !kept.some((current) => current.id === item.id));

      return { ...values, [draftKey]: [...added, ...kept] };
    });
    field.current?.focus();
  }

  const hasDraft = Boolean(content.trim() || attachments.length);

  return (
    <div ref={area} className={preview ? "composer-area preview-live" : "composer-area"}>
      <div className={queued.length > 0 ? "composer-shell has-queue" : "composer-shell"}>
        <CiWaitStrip session={draftKey} activity={activity} />
        <MessageQueue
          queued={queued}
          disabled={pending}
          onSteer={onSteerQueued}
          onEdit={(id) => void edit(id)}
          onDelete={onDeleteQueued}
          onReorder={onReorderQueue}
        />
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <AttachmentTray
            attachments={attachments}
            disabled={pending || input.reading}
            onRemove={(id) => {
              if (preview?.id === id) closeImagePreview();
              setAttachments(attachments.filter((item) => item.id !== id));
            }}
            onPreview={(item, opener) =>
              openImagePreview({
                src: item.preview,
                name: item.name,
                id: item.id,
                opener,
                composer:
                  area.current?.querySelector<HTMLElement>(".composer-shell") ?? area.current,
              })
            }
          />
          <label className="sr-only" htmlFor="prompt">
            Message your agent
          </label>
          <Textarea
            id="prompt"
            name="prompt"
            ref={field}
            rows={1}
            placeholder={running ? "Steer the running turn…" : "Ask dolly…"}
            value={content}
            maxLength={32768}
            disabled={pending}
            onChange={(event) => setDrafts({ ...drafts, [draftKey]: event.target.value })}
            onPaste={input.onPaste}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;

              if (event.key === "Escape" && running && !event.repeat) {
                event.preventDefault();
                escape();

                return;
              }

              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="composer-toolbar">
            <AttachButton
              disabled={pending || input.reading}
              attachments={attachments}
              onFiles={(files) => void input.add(files)}
            />
            <ScheduleButton
              session={draftKey}
              draft={content}
              disabled={pending}
              activity={activity}
              unavailable={
                attachments.length
                  ? "Attachments can't be sent later; remove them first"
                  : undefined
              }
              onScheduled={() => setDrafts((values) => ({ ...values, [draftKey]: "" }))}
            />
            {modelControl}
            {running && (
              <button
                type="button"
                className="round-button stop"
                aria-label="Stop agent"
                title="Stop. Interrupts the current turn (Esc twice)"
                disabled={pending}
                onClick={onStop}
              >
                <StopIcon />
              </button>
            )}
            {(!running || hasDraft) && (
              <button
                type="submit"
                className="round-button send"
                disabled={!hasDraft || pending || input.reading}
                aria-label={running ? "Steer into the running turn" : "Send message"}
                title={
                  running
                    ? "Steer (↵). Joins the running turn at its next step; running commands move to the background"
                    : "Send (↵)"
                }
              >
                <ArrowUpIcon />
              </button>
            )}
          </div>
        </form>
      </div>
      {attachError && (
        <p role="alert" className="error-text">
          {attachError}
        </p>
      )}
    </div>
  );
}

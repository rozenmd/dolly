import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import {
  readInstructionHistory,
  readInstructionRevision,
  reasonLength,
  revisionAuthor,
  revisionDate,
  validReason,
  type InstructionFile,
  type InstructionScope,
  type Revision,
  type RevisionPage,
  type RevisionSummary,
} from "../lib/instructions";
import { instructionDiff, type DiffLine, type DiffRow } from "../lib/instructions-diff";
import {
  instructionStore,
  type InstructionStore,
  type InstructionView,
} from "../lib/instructions-state";
import { useInstructionFile, useInstructionRead } from "./instructions-data";
import { InstructionNotice, LoadFailure } from "./instructions-feedback";
import { Input, Modal, Select } from "./ui";

export function InstructionHistory({
  owner,
  item,
  files,
}: {
  owner: string;
  item: InstructionScope;
  files: InstructionFile[];
}) {
  const [selected, setSelected] = useState<InstructionFile>("AGENTS");
  const filePicker = useRef<HTMLSelectElement>(null);
  const file = files.includes(selected) ? selected : files[0];

  return (
    <section className="settings-card instructions-history">
      <h2>Revision history</h2>
      {file ? (
        <>
          <label htmlFor="instructions-history-file">File</label>
          <Select
            id="instructions-history-file"
            ref={filePicker}
            value={file}
            onChange={(event) => {
              const value = files.find((file) => file === event.target.value);

              if (value) setSelected(value);
            }}
          >
            {files.map((file) => (
              <option key={file} value={file}>
                {file}.md
              </option>
            ))}
          </Select>
          <FileHistory
            key={file}
            scope={item.scope}
            file={file}
            filePicker={filePicker}
            store={instructionStore(owner, item.scope, file)}
          />
        </>
      ) : (
        <p className="muted">No instruction files are available.</p>
      )}
    </section>
  );
}

function FileHistory({
  scope,
  file,
  filePicker,
  store,
}: {
  scope: string;
  file: InstructionFile;
  filePicker: RefObject<HTMLSelectElement | null>;
  store: InstructionStore;
}) {
  const view = useInstructionFile(store);
  const [restore, setRestore] = useState<RestoreRequest | "confirmed">();

  useLayoutEffect(() => {
    if (restore === "confirmed") filePicker.current?.focus();
  }, [restore, filePicker]);

  function startRestore(revision: Revision) {
    setRestore({ revision, base: view.head?.revisionId ?? null });
  }

  return (
    <>
      {view.readError && (
        <LoadFailure retry={() => void store.refresh()}>{view.readError}</LoadFailure>
      )}
      <InstructionNotice view={view} store={store} inHistory />
      <HistoryList
        key={view.head?.revisionId ?? ""}
        scope={scope}
        file={file}
        view={view}
        startRestore={startRestore}
      />
      {restore && restore !== "confirmed" && (
        <RestoreDialog
          restore={restore}
          close={() => setRestore(undefined)}
          confirm={(reason) => {
            setRestore("confirmed");
            void store.restore(restore.revision, restore.base, reason);
          }}
        />
      )}
    </>
  );
}

type RestoreRequest = { revision: Revision; base: string | null };

function RestoreDialog({
  restore,
  close,
  confirm,
}: {
  restore: RestoreRequest;
  close: () => void;
  confirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const length = reasonLength(reason);
  const limit = 240;
  const overLimit = length > limit;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (validReason(reason)) confirm(reason);
  }

  return (
    <Modal
      title={`Create a new revision from ${restore.revision.revisionId}?`}
      onClose={close}
      className="instructions-dialog"
    >
      <p>It replaces the current text; existing revisions stay in history.</p>
      <form onSubmit={submit}>
        <label htmlFor="instructions-restore-reason">
          Reason <span className="muted">· required</span>
        </label>
        <Input
          id="instructions-restore-reason"
          required
          aria-invalid={overLimit}
          aria-describedby={overLimit ? "instructions-restore-reason-limit" : undefined}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
        {overLimit && (
          <p
            id="instructions-restore-reason-limit"
            className="instructions-meta error-text"
            role="alert"
          >
            {length} / {limit} characters — over the limit
          </p>
        )}
        <div className="instructions-actions">
          <button className="secondary-button" type="button" data-dialog-focus onClick={close}>
            Cancel
          </button>
          <button className="primary-button" type="submit" disabled={!validReason(reason)}>
            Restore revision
          </button>
        </div>
      </form>
    </Modal>
  );
}

function HistoryList({
  scope,
  file,
  startRestore,
  view,
}: {
  scope: string;
  file: InstructionFile;
  startRestore: (revision: Revision) => void;
  view: InstructionView;
}) {
  const read = useCallback(
    (signal: AbortSignal) => readInstructionHistory(scope, file, undefined, signal),
    [scope, file],
  );

  const { result, retry } = useInstructionRead(read);
  const [pages, setPages] = useState<RevisionPage[]>([]);
  const [more, setMore] = useState<"idle" | "loading" | "error">("idle");
  const reading = useRef<AbortController>(undefined);

  useEffect(() => () => reading.current?.abort(), []);

  async function loadMore(cursor: string) {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setMore("loading");

    try {
      const page = await readInstructionHistory(scope, file, cursor, controller.signal);

      if (controller.signal.aborted) return;
      setPages((current) => [...current, page]);
      setMore("idle");
    } catch {
      if (!controller.signal.aborted) setMore("error");
    }
  }

  if (result.phase === "loading") return <p role="status">Loading revision history…</p>;

  if (result.phase === "error")
    return <LoadFailure retry={retry}>Could not load revision history.</LoadFailure>;
  const latest = view.head;
  const revisions = new Map<string, RevisionSummary>();

  if (latest) revisions.set(latest.revisionId, latest);

  for (const page of [result.value, ...pages]) {
    for (const item of page.revisions)
      if (!revisions.has(item.revisionId)) revisions.set(item.revisionId, item);
  }

  const choices = Array.from(revisions.values());
  const cursor = pages.length ? pages.at(-1)?.next : result.value.next;

  return (
    <>
      {choices.length ? (
        <HistoryComparison
          scope={scope}
          file={file}
          choices={choices}
          startRestore={startRestore}
          view={view}
        />
      ) : (
        <p className="muted">No revisions yet. Save a revision to start a history.</p>
      )}
      {more === "error" && (
        <p className="error-text" role="alert">
          Could not load older revisions.
        </p>
      )}
      {cursor && (
        <button
          className="secondary-button instructions-more"
          type="button"
          disabled={more === "loading"}
          onClick={() => void loadMore(cursor)}
        >
          {more === "loading" ? "Loading older revisions…" : "Load older revisions"}
        </button>
      )}
    </>
  );
}

function HistoryComparison({
  scope,
  file,
  choices,
  startRestore,
  view,
}: {
  scope: string;
  file: InstructionFile;
  choices: RevisionSummary[];
  startRestore: (revision: Revision) => void;
  view: InstructionView;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [unified, setUnified] = useState(false);
  const head = view.head?.revisionId;
  const newer = choices.find((value) => value.revisionId === to) ?? choices[0];

  const older =
    choices.find((value) => value.revisionId === from) ??
    choices.find((value) => value.revisionId === newer.parentRevision) ??
    choices[1] ??
    newer;

  return (
    <>
      <div className="instructions-sources">
        <RevisionPicker
          label="From"
          item={older}
          choices={choices}
          current={head}
          select={setFrom}
        />
        <RevisionPicker label="To" item={newer} choices={choices} current={head} select={setTo} />
      </div>
      <RevisionComparison
        scope={scope}
        file={file}
        from={older.revisionId}
        to={newer.revisionId}
        startRestore={startRestore}
        view={view}
        layout={{ unified, toggle: () => setUnified((value) => !value) }}
      />
    </>
  );
}

function revisionLabel(choice: RevisionSummary, current?: string) {
  const reason = choice.reason.trim().replace(/\s+/g, " ");
  const letters = [...reason];
  const limit = 28;
  const prefix = letters.slice(0, limit).join("");

  const summary =
    letters.length > limit
      ? `${letters[limit] === " " ? prefix : prefix.replace(/ \S*$/, "")}…`
      : reason;

  return `${choice.revisionId === current ? "Current · " : ""}${summary} · ${choice.revisionId.slice(0, 8)}`;
}

function RevisionPicker({
  label,
  item,
  choices,
  current,
  select,
}: {
  label: "From" | "To";
  item: RevisionSummary;
  choices: RevisionSummary[];
  current?: string;
  select: (id: string) => void;
}) {
  const id = `instructions-history-${label.toLowerCase()}`;

  return (
    <div className="instructions-revision-picker">
      <label htmlFor={id}>{label}</label>
      <Select id={id} value={item.revisionId} onChange={(event) => select(event.target.value)}>
        {choices.map((choice) => (
          <option key={choice.revisionId} value={choice.revisionId}>
            {revisionLabel(choice, current)}
          </option>
        ))}
      </Select>
      <p>
        {item.reason}{" "}
        {item.revisionId === current && <span className="instructions-badge">Current</span>}
      </p>
      <p className="instructions-meta">
        {revisionAuthor(item)} · {revisionDate(item.timestamp)} · {item.revisionId}
        {item.restoredFrom ? ` · Restored from ${item.restoredFrom}` : ""}
      </p>
    </div>
  );
}

type DiffLayout = { unified: boolean; toggle: () => void };

function RevisionComparison({
  scope,
  file,
  from,
  to,
  startRestore,
  view,
  layout,
}: {
  scope: string;
  file: InstructionFile;
  from: string;
  to: string;
  startRestore: (revision: Revision) => void;
  view: InstructionView;
  layout: DiffLayout;
}) {
  const read = useCallback(
    async (signal: AbortSignal) => {
      const before = readInstructionRevision(scope, file, from, signal);

      const [a, b] = await Promise.all([
        before,
        from === to ? before : readInstructionRevision(scope, file, to, signal),
      ]);

      return { before: a, after: b };
    },
    [scope, file, from, to],
  );

  const { result, retry } = useInstructionRead(read);

  if (result.phase === "loading") return <p role="status">Loading comparison…</p>;

  if (result.phase === "error")
    return <LoadFailure retry={retry}>Could not load the selected revisions.</LoadFailure>;
  const { before, after } = result.value;
  const current = view.head?.revisionId;

  const canRestore =
    view.head !== undefined &&
    !view.busy &&
    !view.readError &&
    !view.draft &&
    view.notice?.kind !== "conflict" &&
    view.notice?.kind !== "unverified";

  const candidates = from === to ? [before] : [before, after];

  return (
    <>
      <InstructionDiff before={before.text} after={after.text} layout={layout} />
      <div className="instructions-actions">
        {candidates
          .filter((item) => item.revisionId !== current)
          .map((revision) => (
            <button
              key={revision.revisionId}
              className="secondary-button"
              type="button"
              aria-label={revision === before ? "Restore from revision" : "Restore to revision"}
              disabled={!canRestore}
              onClick={() => startRestore(revision)}
            >
              Restore {revision.revisionId}
            </button>
          ))}
        {view.busy && <p role="status">Saving and checking the revision…</p>}
      </div>
    </>
  );
}

export function useInstructionDiff(before: string, after: string | undefined) {
  const read = useCallback(
    () => (after === undefined ? Promise.resolve(null) : instructionDiff(before, after)),
    [before, after],
  );

  return useInstructionRead(read).result;
}

function InstructionDiff({
  before,
  after,
  layout,
}: {
  before: string;
  after: string;
  layout: DiffLayout;
}) {
  const result = useInstructionDiff(before, after);

  return <InstructionDiffView before={before} after={after} layout={layout} result={result} />;
}

export function InstructionDiffView({
  before,
  after,
  layout,
  result,
}: {
  before: string;
  after: string;
  layout: DiffLayout;
  result: ReturnType<typeof useInstructionDiff>;
}) {
  const { unified, toggle } = layout;

  if (result.phase === "loading") return <p role="status">Calculating line diff…</p>;

  if (result.phase === "error" || result.value === null)
    return (
      <>
        <p className="muted">Diff unavailable. Showing both source texts.</p>
        <div className="instructions-sources">
          <div>
            <h3>From</h3>
            <pre>{before}</pre>
          </div>
          <div>
            <h3>To</h3>
            <pre>{after}</pre>
          </div>
        </div>
      </>
    );

  return (
    <section className="instructions-diff" aria-label="Line diff">
      <div className="instructions-file-header">
        <h3>Line diff</h3>
        <button
          className="secondary-button instructions-diff-toggle"
          type="button"
          onClick={toggle}
        >
          {unified ? "Side-by-side diff" : "Unified diff"}
        </button>
      </div>
      {before === after && <p className="muted">No text changes.</p>}
      {!unified && <DiffTable rows={result.value} format="split" />}
      <DiffTable rows={result.value} format={unified ? "unified" : "phone"} />
    </section>
  );
}

function DiffTable({ rows, format }: { rows: DiffRow[]; format: "split" | "unified" | "phone" }) {
  return (
    <table
      className={`instructions-diff-table ${format}`}
      aria-label={format === "split" ? "Side-by-side diff" : "Unified diff"}
    >
      <thead>
        {format === "split" ? (
          <tr>
            <th scope="col">From</th>
            <th scope="col">To</th>
          </tr>
        ) : (
          <tr>
            <th scope="col" aria-label="Before line">
              Old
            </th>
            <th scope="col" aria-label="After line">
              New
            </th>
            <th scope="col">Text</th>
          </tr>
        )}
      </thead>
      <tbody>
        {rows.flatMap((row, index) => {
          if ("unchanged" in row)
            return (
              <tr key={index}>
                <td className="instructions-diff-fold" colSpan={format === "split" ? 2 : 3}>
                  {row.unchanged} unchanged lines
                </td>
              </tr>
            );

          if (format === "split")
            return (
              <tr key={index}>
                <DiffCell line={row.before} />
                <DiffCell line={row.after} />
              </tr>
            );

          if (row.before?.sign === " ")
            return (
              <UnifiedRow
                key={index}
                before={row.before.line}
                after={row.after?.line}
                line={row.before}
              />
            );

          return [
            row.before && (
              <UnifiedRow key={`${index}-old`} before={row.before.line} line={row.before} />
            ),
            row.after && (
              <UnifiedRow key={`${index}-new`} after={row.after.line} line={row.after} />
            ),
          ];
        })}
      </tbody>
    </table>
  );
}

function MarkedText({ line }: { line: DiffLine }) {
  return (
    <>
      <span aria-hidden="true" className="instructions-diff-sign">
        {line.sign}
      </span>
      <span className="sr-only">
        {{ "+": "Added: ", "−": "Removed: ", " ": "Unchanged: " }[line.sign]}
      </span>
      <span>{line.text}</span>
    </>
  );
}

function DiffCell({ line }: { line?: DiffLine }) {
  return (
    <td data-sign={line?.sign}>
      {line && (
        <div>
          <span className="instructions-diff-number">{line.line}</span>
          <MarkedText line={line} />
        </div>
      )}
    </td>
  );
}

function UnifiedRow({ before, after, line }: { before?: number; after?: number; line: DiffLine }) {
  return (
    <tr data-sign={line.sign}>
      <td className="instructions-diff-number">{before}</td>
      <td className="instructions-diff-number">{after}</td>
      <td>
        <div>
          <MarkedText line={line} />
        </div>
      </td>
    </tr>
  );
}

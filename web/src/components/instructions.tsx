import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { Link, Outlet, useBlocker } from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronRightIcon, DocumentTextIcon } from "@heroicons/react/24/outline";
import { RequestError, sessionsPage } from "../lib/api";
import {
  availableFiles,
  filePanels,
  groupScopes,
  heldNotesRevision,
  instructionLimits,
  instructionTargets,
  reasonLength,
  readEffectiveInstructions,
  readInstructionContext,
  readInstructionRevision,
  readInstructionScopes,
  resetInstructionContext,
  revisionAuthor,
  revisionDate,
  scopeSessionId,
  utf8Bytes,
  validReason,
  type InstructionContext,
  type InstructionFile,
  type InstructionPanel,
  type InstructionScope,
} from "../lib/instructions";
import {
  instructionStore,
  instructionUpdates,
  type InstructionStore,
} from "../lib/instructions-state";
import { Section, useSettings } from "./settings";
import { Input, Modal, Select, Textarea } from "./ui";
import { useInstructionFile, useInstructionRead, useVisibleRefresh } from "./instructions-data";
import { LoadFailure, InstructionNotice } from "./instructions-feedback";
import { InstructionHistory } from "./instructions-history";
import { SessionProposal } from "./session-proposal";

const ScopesContext = createContext<readonly InstructionScope[]>([]);

const notes =
  "Working notes are not instructions and saving them doesn’t reset context. After a policy change or applied reset, older notes are held back until you save them again.";

const fileDescription = {
  AGENTS: "Behaviour rules for this scope. Only the owner edits policy.",
  CREW: "Instructions for workers started in this scope. Only the owner edits policy.",
  NOTES: notes,
};

export function InstructionsLayout() {
  const { result, retry } = useInstructionRead(readInstructionScopes);

  if (result.phase !== "ready")
    return (
      <Section title="Instructions" description="Manage behaviour files and working notes.">
        {result.phase === "loading" ? (
          <p role="status">Loading scopes…</p>
        ) : (
          <LoadFailure retry={retry}>Could not load instruction scopes.</LoadFailure>
        )}
      </Section>
    );

  return (
    <ScopesContext value={result.value}>
      <Outlet />
    </ScopesContext>
  );
}

function ScopeLink({
  item,
  panel,
  revision,
  children,
}: {
  item: InstructionScope;
  panel?: InstructionPanel;
  revision?: string;
  children: ReactNode;
}) {
  const props = {
    search: { panel: panel ?? "agents", revision },
    className: revision ? undefined : panel ? "instructions-panel-link" : "instructions-scope-link",
    activeOptions: { exact: !panel || !!revision, includeSearch: true },
    resetScroll: !revision,
  };

  if (item.kind === "global")
    return (
      <Link to="/settings/instructions/global" {...props}>
        {children}
      </Link>
    );

  if (item.kind === "chief")
    return (
      <Link to="/settings/instructions/chief" {...props}>
        {children}
      </Link>
    );

  return (
    <Link
      to="/settings/instructions/orchestrator/$id"
      params={{ id: scopeSessionId(item) }}
      {...props}
    >
      {children}
    </Link>
  );
}

export function InstructionsIndex() {
  const { global, chief, orchestrators, archived } = groupScopes(use(ScopesContext));

  return (
    <div className="instructions">
      <Section
        title="Instructions"
        description="Manage how Dolly and its workers behave. Edit raw Markdown, review changes, or see the exact instructions a session receives."
      >
        <ScopeGroup
          title="Global"
          items={global ? [global] : []}
          empty="Global instructions are unavailable."
        />
        <ScopeGroup
          title="Chief"
          items={chief ? [chief] : []}
          empty="No chief is configured yet."
        />
        <ScopeGroup
          title="Orchestrators"
          items={orchestrators}
          empty="No active orchestrators yet."
        />
        {archived.length > 0 && <ScopeGroup title="Archived" items={archived} empty="" />}
      </Section>
    </div>
  );
}

function ScopeGroup({
  title,
  items,
  empty,
}: {
  title: string;
  items: readonly InstructionScope[];
  empty: string;
}) {
  return (
    <section className="instructions-group">
      <h2>{title}</h2>
      {items.length ? (
        <ul className="settings-card instructions-scope-list">
          {items.map((item) => (
            <li key={item.scope}>
              <ScopeLink item={item}>
                <DocumentTextIcon aria-hidden="true" width={18} />
                <span>
                  <strong>{item.kind === "global" ? "Global instructions" : item.title}</strong>
                  <small>
                    {availableFiles(item)
                      .map((file) => `${file}.md`)
                      .join(" · ") || "No files available"}
                  </small>
                </span>
                <ChevronRightIcon aria-hidden="true" width={16} />
              </ScopeLink>
            </li>
          ))}
        </ul>
      ) : (
        <p className="settings-card muted">{empty}</p>
      )}
    </section>
  );
}

export function InstructionsScopePage({
  scope,
  panel,
  revision,
}: {
  scope: string;
  panel: InstructionPanel;
  revision?: string;
}) {
  const item = use(ScopesContext).find((item) => item.scope === scope);

  return item ? (
    <ScopePage key={scope} item={item} panel={panel} revision={revision} />
  ) : (
    <div className="instructions">
      <Section title="Scope unavailable" description="This scope is not in the instruction index.">
        <IndexLink />
      </Section>
    </div>
  );
}

function IndexLink() {
  return (
    <Link className="instructions-index-link" to="/settings/instructions">
      <ArrowLeftIcon width={16} aria-hidden="true" />
      All instruction scopes
    </Link>
  );
}

type ContextReadiness = "checking" | "confirmed" | "unavailable";

function ScopePage({
  item,
  panel,
  revision,
}: {
  item: InstructionScope;
  panel: InstructionPanel;
  revision?: string;
}) {
  const files = availableFiles(item);
  const file = files.find((file) => filePanels[file] === panel);
  const { login, sid } = useSettings();
  const owner = JSON.stringify([login, sid]);
  const [context, setContext] = useState<InstructionContext>();
  const [readiness, setReadiness] = useState<ContextReadiness>("checking");
  const resetPending = context?.status === "pending";

  const applies = {
    global: "Owner-facing sessions, including ordinary web sessions, leaders, and their workers",
    chief:
      "This chief receives its AGENTS and eligible NOTES; its direct workers receive CREW instead",
    orchestrator:
      "This orchestrator receives its AGENTS and eligible NOTES; its direct workers receive CREW instead",
  }[item.kind];

  const kindLabel = { global: "Global", chief: "Chief", orchestrator: "Orchestrator" }[item.kind];

  return (
    <div className="instructions instructions-scope">
      <Section
        title={item.kind === "global" ? "Global instructions" : item.title}
        description={`${kindLabel} scope${item.archived ? " · Archived" : ""}`}
      >
        <IndexLink />
        <section className="settings-card instructions-application">
          <h2>Where these files apply</h2>
          <p>
            <strong>Applies to:</strong> {applies}, including on public repositories. The files are
            private input and are never copied into public writes.
          </p>
          <p>
            <strong>Not applied to:</strong> GitHub comment and review sessions, Slack sessions, or
            automation runs.
          </p>
        </section>
        <nav className="instructions-panels" aria-label="Instruction panels">
          {files.map((file) => (
            <ScopeLink key={file} item={item} panel={filePanels[file]}>
              {file}
            </ScopeLink>
          ))}
          <ScopeLink item={item} panel="effective">
            Effective
          </ScopeLink>
          <ScopeLink item={item} panel="history">
            History
          </ScopeLink>
        </nav>
        <div className="instructions-work">
          {panel === "effective" ? (
            <Effective item={item} owner={owner} resetPending={resetPending} />
          ) : panel === "history" ? (
            <InstructionHistory owner={owner} item={item} files={files} />
          ) : file ? (
            <InstructionEditor
              key={file}
              file={file}
              item={item}
              owner={owner}
              revision={revision}
              context={context}
              readiness={readiness}
              store={instructionStore(owner, item.scope, file)}
            />
          ) : (
            <p className="settings-card muted">This file is not available in this scope.</p>
          )}
        </div>
        {item.kind !== "global" && (
          <ResetContext
            item={item}
            owner={owner}
            current={context}
            setCurrent={setContext}
            setReadiness={setReadiness}
          />
        )}
      </Section>
    </div>
  );
}

function InstructionEditor({
  file,
  store,
  item,
  owner,
  revision,
  context,
  readiness,
}: {
  file: InstructionFile;
  store: InstructionStore;
  item: InstructionScope;
  owner: string;
  revision?: string;
  context?: InstructionContext;
  readiness: ContextReadiness;
}) {
  const view = useInstructionFile(store);
  const text = view.draft?.text ?? view.head?.text ?? "";
  const reason = view.draft?.reason ?? "";
  const target = file === "NOTES" ? scopeSessionId(item) : "";
  const { result: effective } = useEffectiveInstructions(target, owner);

  const held =
    effective.phase === "ready"
      ? effective.value.sections.find((section) => {
          const heldId = heldNotesRevision(section);

          return heldId && heldId === view.head?.revisionId;
        })
      : undefined;

  const heldId = held && heldNotesRevision(held);
  const keepingNotes = !!heldId && text === view.head?.text;
  const resetPending = file === "NOTES" && context?.status === "pending";
  const unchangedNotes = file === "NOTES" && text === view.head?.text;

  const keepBlocked =
    unchangedNotes && (readiness !== "confirmed" || context?.status !== "applied");

  const keepLabel =
    readiness === "unavailable"
      ? "Reset status unavailable"
      : resetPending
        ? "Reset pending"
        : "Checking reset status…";

  const size = utf8Bytes(text);
  const reasonTooLong = reasonLength(reason) > 240;
  const tooLarge = size > instructionLimits[file];
  const dirty = !!view.draft;
  const stale = !!view.draft && view.draft.base !== (view.head?.revisionId ?? null);
  const blocked = dirty && !view.busy;
  const [proposalPending, setProposalPending] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const initiated = useRef(false);

  const blocker = useBlocker({
    shouldBlockFn: () => !!store.getSnapshot().draft && !store.getSnapshot().busy,
    enableBeforeUnload: () => !!store.getSnapshot().draft || store.getSnapshot().busy,
    disabled: !blocked && !view.busy,
    withResolver: true,
  });

  useEffect(() => {
    if (!view.busy && initiated.current) {
      initiated.current = false;
      editor.current?.focus({ preventScroll: true });
    }
  }, [view.busy]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (cannotSave) return;

    initiated.current = true;
    void store.save();
  }

  const locked = proposalPending || view.busy || view.notice?.kind === "unverified";

  const proposalTarget =
    file === "AGENTS" && item.kind !== "global" && !item.archived ? scopeSessionId(item) : "";

  const cannotSave =
    locked ||
    view.notice?.kind === "conflict" ||
    view.reading ||
    !!view.readError ||
    tooLarge ||
    keepBlocked ||
    !dirty ||
    !validReason(reason);

  return (
    <form className="settings-card instructions-editor" onSubmit={save}>
      <div className="instructions-file-header">
        <h2>{file}.md</h2>
        <span className="instructions-badge">
          {stale
            ? `Draft from ${view.draft?.base ?? "an empty file"}`
            : (view.head?.revisionId ?? (view.head === null ? "No revision yet" : "Markdown"))}
        </span>
      </div>
      <p className="muted">{fileDescription[file]}</p>
      {proposalTarget && (
        <SessionProposal
          sessionId={proposalTarget}
          kind="instructions"
          disabled={view.busy || view.notice?.kind === "unverified"}
          hasDraft={dirty}
          onPendingChange={setProposalPending}
          onApplied={() => {
            instructionUpdates(owner).writeSettled();
            void store.refresh();
          }}
        />
      )}
      {heldId && (
        <div className="instructions-conflict" role="status">
          <span className="instructions-badge">Held back</span>
          {resetPending ? (
            <>
              <p>{notesPendingMessage}</p>
              <p>
                Edits are saved to history. If the reset applies, keep the notes again to make them
                eligible.
              </p>
            </>
          ) : (
            <>
              <p>{held?.reason}</p>
              <p>
                {keepingNotes
                  ? "Keep notes saves the current text without editing it once reset status is confirmed."
                  : "Save your edits to make the notes eligible again."}
              </p>
            </>
          )}
          {revision !== heldId && <HeldNotesLink item={item} revision={heldId} />}
        </div>
      )}
      {file === "NOTES" && revision && <HeldNotesRevision scope={item.scope} revision={revision} />}

      {view.readError && (
        <LoadFailure retry={() => void store.refresh()}>{view.readError}</LoadFailure>
      )}
      {view.head === undefined && !view.readError && <p role="status">Loading revision…</p>}
      {view.head !== undefined && (
        <>
          {view.head && !stale && (
            <p className="instructions-meta">
              {revisionAuthor(view.head)} · {revisionDate(view.head.timestamp)}
            </p>
          )}
          {!view.head && (
            <p className="muted">No revision yet. Save to create the first revision.</p>
          )}
          {stale && !view.notice && (
            <p className="instructions-feedback" role="status">
              The live revision changed while you were editing. Your draft is unchanged.
            </p>
          )}
          <label htmlFor="instructions-markdown" className="sr-only">
            {file}.md
          </label>
          <Textarea
            id="instructions-markdown"
            ref={editor}
            className="instructions-markdown"
            value={text}
            readOnly={locked}
            aria-describedby="instruction-byte-count"
            aria-invalid={tooLarge}
            spellCheck={false}
            onChange={(event) => store.edit("text", event.target.value)}
          />
          <p
            id="instruction-byte-count"
            className={`instructions-meta ${tooLarge ? "error-text" : ""}`}
            role={tooLarge ? "alert" : undefined}
          >
            {size.toLocaleString()} / {instructionLimits[file].toLocaleString()} UTF-8 bytes
            {tooLarge ? " — over the limit" : ""}
          </p>
          <label htmlFor="instructions-reason">
            Reason <span className="muted">· required</span>
          </label>
          <Input
            id="instructions-reason"
            value={reason}
            required
            aria-invalid={reasonTooLong}
            aria-describedby={reasonTooLong ? "instructions-reason-limit" : undefined}
            readOnly={locked}
            placeholder="Summarise why you’re making this change"
            onChange={(event) => store.edit("reason", event.target.value)}
          />
          {reasonTooLong && (
            <p id="instructions-reason-limit" className="error-text" role="alert">
              Use at most 240 characters for the reason.
            </p>
          )}
          <div className="instructions-actions">
            <button className="primary-button" type="submit" disabled={cannotSave}>
              {keepBlocked ? keepLabel : keepingNotes ? "Keep notes" : "Save revision"}
            </button>
            {keepBlocked && readiness === "unavailable" && (
              <p role="status">
                Use Check context status below to retry. You can still save text edits.
              </p>
            )}
            {view.busy && <p role="status">Saving and checking the revision…</p>}
          </div>
        </>
      )}
      <InstructionNotice view={view} store={store} />
      {blocker.status === "blocked" && (
        <Modal title="Discard this draft?" onClose={blocker.reset} className="instructions-dialog">
          <p>Your unsaved changes will be lost if you leave this file.</p>
          <div className="instructions-actions">
            <button
              type="button"
              className="secondary-button"
              data-dialog-focus
              onClick={blocker.reset}
            >
              Keep editing
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                store.discard();
                blocker.proceed();
              }}
            >
              Discard draft
            </button>
          </div>
        </Modal>
      )}
    </form>
  );
}

function HeldNotesLink({ item, revision }: { item: InstructionScope; revision: string }) {
  return (
    <ScopeLink item={item} panel="notes" revision={revision}>
      View held notes revision
    </ScopeLink>
  );
}

function HeldNotesRevision({ scope, revision }: { scope: string; revision: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const initialRead = useRef(true);

  const read = useCallback(
    (signal: AbortSignal) => readInstructionRevision(scope, "NOTES", revision, signal),
    [scope, revision],
  );

  const { result, retry } = useInstructionRead(read);

  useLayoutEffect(() => {
    initialRead.current = true;
    const element = heading.current;
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "center", behavior: "instant" });
  }, [scope, revision]);

  useEffect(() => {
    if (result.phase === "loading" || !initialRead.current) return;
    initialRead.current = false;

    const element = heading.current;

    if (element && document.activeElement === element) {
      element.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [result.phase]);

  return (
    <section aria-label="Held notes revision" className="instructions-message">
      <h3 ref={heading} tabIndex={-1}>
        Held notes revision
      </h3>
      {result.phase === "loading" && <p role="status">Loading the revision…</p>}
      {result.phase === "error" && (
        <LoadFailure retry={retry}>Could not load the revision.</LoadFailure>
      )}
      {result.phase === "ready" && (
        <>
          <p className="instructions-meta">
            {result.value.revisionId} · {result.value.reason}
          </p>
          <pre>{result.value.text}</pre>
        </>
      )}
    </section>
  );
}

async function readTargetSessions(signal: AbortSignal) {
  const [all, reviews] = await Promise.all([
    sessionsPage("all", undefined, signal),
    sessionsPage("reviews", undefined, signal),
  ]);

  return {
    sessions: all.notModified ? [] : all.sessions,
    reviews: reviews.notModified ? [] : reviews.sessions,
  };
}

const notesPendingMessage =
  "Held while a context reset is pending. Keep notes after the reset applies.";

function Effective({
  item,
  owner,
  resetPending,
}: {
  item: InstructionScope;
  owner: string;
  resetPending: boolean;
}) {
  const { result, retry } = useInstructionRead(readTargetSessions);
  const [selected, setSelected] = useState("");

  const targets =
    result.phase === "ready"
      ? instructionTargets(item, result.value.sessions, result.value.reviews)
      : [];

  const target = targets.find((option) => option.id === selected)?.id ?? targets[0]?.id;

  return (
    <section className="instructions-effective">
      <div className="settings-card">
        <h2>Effective instructions</h2>
        <p className="muted">
          Inspect the sources in the order Dolly uses them. This view is read-only.
        </p>
        {result.phase === "loading" && <p role="status">Loading session targets…</p>}
        {result.phase === "error" && (
          <LoadFailure retry={retry}>Could not load session targets.</LoadFailure>
        )}
        {result.phase === "ready" &&
          (target ? (
            <>
              <label htmlFor="instructions-target">Effective target</label>
              <Select
                id="instructions-target"
                value={target}
                onChange={(event) => setSelected(event.target.value)}
              >
                {targets.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </>
          ) : (
            <p className="muted">No sessions are available to inspect.</p>
          ))}
        {result.phase === "ready" &&
          !targets.some((option) => option.label === "GitHub review session") && (
            <p className="muted">No GitHub review session is available as an example yet.</p>
          )}
      </div>
      {target && (
        <EffectiveSections
          id={target}
          owner={owner}
          resetPending={resetPending && target === scopeSessionId(item)}
        />
      )}
    </section>
  );
}

const zero = () => 0;
const ignoreRefresh = () => {};

function useEffectiveInstructions(id: string, owner: string) {
  const { subscribe, effective } = instructionUpdates(owner);
  const version = useSyncExternalStore(subscribe, effective, zero);

  const read = useCallback(
    (signal: AbortSignal) =>
      id ? readEffectiveInstructions(id, signal) : Promise.resolve({ sections: [] }),
    [id, version],
  );

  const state = useInstructionRead(read);
  useVisibleRefresh(id ? state.retry : ignoreRefresh);

  return state;
}

function EffectiveSections({
  id,
  owner,
  resetPending,
}: {
  id: string;
  owner: string;
  resetPending: boolean;
}) {
  const item = use(ScopesContext).find((scope) => scopeSessionId(scope) === id);
  const { result, retry } = useEffectiveInstructions(id, owner);

  if (result.phase === "loading") return <p role="status">Loading effective instructions…</p>;

  if (result.phase === "error")
    return <LoadFailure retry={retry}>Could not load effective instructions.</LoadFailure>;

  const { sections, status, reason } = result.value;

  if (!sections.length) {
    const message =
      status === "not-applied"
        ? (reason ?? "Effective instructions are not available on this session’s host.")
        : "No instruction sources were returned for this session.";

    return <p className="settings-card muted">{message}</p>;
  }

  return (
    <>
      {status === "not-applied" && (
        <p className="settings-card muted">
          Owner instruction files do not apply to this session{reason ? `: ${reason}` : ""}.
        </p>
      )}
      <ol className="instructions-effective-list">
        {sections.map((section, index) => {
          const heldId = heldNotesRevision(section);

          return (
            <li key={`${section.source}:${index}`} className="settings-card">
              <div className="instructions-file-header">
                <h3>{section.label}</h3>
                <span className="instructions-badge">{heldId ? "Held back" : section.status}</span>
              </div>
              <p className="instructions-meta">
                {[
                  section.scope,
                  section.file,
                  section.revisionId,
                  !section.editable ||
                  section.source === "mandatory" ||
                  section.source === "defaults"
                    ? "Read-only"
                    : null,
                  section.source === "notes" ? "Non-authoritative" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {heldId && resetPending ? (
                <p className="muted">{notesPendingMessage}</p>
              ) : (
                section.reason && <p className="muted">{section.reason}</p>
              )}
              {heldId && item && <HeldNotesLink item={item} revision={heldId} />}
              {section.text && <pre>{section.text}</pre>}
            </li>
          );
        })}
      </ol>
    </>
  );
}

function ResetContext({
  item,
  owner,
  current,
  setCurrent,
  setReadiness,
}: {
  item: InstructionScope;
  owner: string;
  current: InstructionContext | undefined;
  setCurrent: (value: InstructionContext) => void;
  setReadiness: (value: ContextReadiness) => void;
}) {
  const { subscribe, writes, invalidateEffective } = instructionUpdates(owner);
  const writeVersion = useSyncExternalStore(subscribe, writes, zero);
  const previousRead = useRef<InstructionContext>(undefined);
  const requestedEpoch = useRef<number>(undefined);
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmed = useRef(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resetError, setResetError] = useState("");
  const [readError, setReadError] = useState("");
  const [checking, setChecking] = useState(false);
  const [withdrawnAt, setWithdrawnAt] = useState<number>();
  const [check, setCheck] = useState(0);

  const refresh = useCallback(() => {
    setReadiness("checking");
    setCheck((value) => value + 1);
  }, [setReadiness]);

  useVisibleRefresh(refresh);

  useLayoutEffect(() => {
    if (confirm || !confirmed.current) return;
    confirmed.current = false;
    heading.current?.focus();
  }, [confirm]);

  useEffect(() => {
    if (busy) return;
    setReadiness("checking");
    const controller = new AbortController();
    void readInstructionContext(item.scope, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;

        const requested = requestedEpoch.current;

        if (requested !== undefined && value.status === "pending" && value.epoch < requested) {
          setReadiness("unavailable");
          setReadError("Could not confirm the reset yet. Check context status again.");

          return;
        }

        const settled = requested !== undefined && value.status === "applied";

        if (settled) {
          requestedEpoch.current = undefined;

          if (value.epoch < requested) {
            setWithdrawnAt(value.epoch);

            if (section.current?.contains(document.activeElement)) heading.current?.focus();
          }
        }

        setWithdrawnAt((epoch) => (epoch === value.epoch ? epoch : undefined));
        const previous = previousRead.current;
        previousRead.current = value;

        if (
          settled ||
          (previous &&
            (previous.epoch !== value.epoch ||
              previous.status !== value.status ||
              previous.lastReset?.epoch !== value.lastReset?.epoch))
        )
          invalidateEffective();
        setChecking(false);
        setCurrent(value);
        setReadiness("confirmed");
        setReadError("");
      },
      () => {
        if (controller.signal.aborted) return;
        setReadiness("unavailable");
        setReadError("Could not read context status.");
      },
    );

    return () => controller.abort();
  }, [item.scope, check, busy, writeVersion, invalidateEffective, setCurrent, setReadiness]);

  useEffect(() => {
    if (busy || current?.status !== "pending" || readError) return;
    const timer = window.setTimeout(refresh, 5000);

    return () => window.clearTimeout(timer);
  }, [busy, current, readError, refresh]);

  async function reset() {
    confirmed.current = true;
    setConfirm(false);
    setBusy(true);
    setReadiness("checking");
    setWithdrawnAt(undefined);
    setResetError("");
    setReadError("");

    try {
      const response = await resetInstructionContext(item.scope);
      requestedEpoch.current = response.epoch;
      setChecking(true);
    } catch (error) {
      setResetError(
        error instanceof RequestError && error.status === 409
          ? `Could not reset context. ${error.message}`
          : "Could not reset context. Check context status before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }

  const error = resetError || readError;
  let status = "Context status not yet confirmed";

  if (busy) status = "Requesting reset…";
  else if (checking) status = "Checking context status…";
  else if (current?.status === "pending") status = "Reset pending · waits for the next turn";
  else if (withdrawnAt !== undefined && current?.epoch === withdrawnAt)
    status = "The reset was withdrawn before it took effect. You can reset again.";
  else if (current?.cause === "policy") {
    status = `Context refreshed after an instruction change · epoch ${current.epoch}`;
  } else if (current?.cause === "reset" || current?.lastReset) {
    const time = current.lastReset?.appliedAt ?? current.appliedAt;
    status = `Reset applied${time === null ? "" : ` · ${revisionDate(time)}`}`;
  } else if (current && current.epoch > 0) {
    status = `Context refreshed · epoch ${current.epoch}`;
  } else if (current) status = "No reset requested";

  return (
    <section ref={section} className="settings-card instructions-reset">
      <h2 ref={heading} tabIndex={-1}>
        Reset context
      </h2>
      <p className="muted">
        Clear the model context carried into this leader’s next turn. Its transcript and instruction
        history stay in place.
      </p>
      <p role="status" className="instructions-meta">
        {status}
      </p>
      {current?.cause === "policy" && current.lastReset && (
        <p className="instructions-meta">
          Last reset applied · {revisionDate(current.lastReset.appliedAt)}
        </p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <div className="instructions-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={busy || current?.status === "pending" || checking}
          onClick={() => setConfirm(true)}
        >
          Reset context
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={() => {
            setResetError("");
            setReadError("");
            refresh();
          }}
        >
          Check context status
        </button>
      </div>
      {confirm && (
        <Modal
          title={`Reset context for ${item.title}?`}
          onClose={() => setConfirm(false)}
          className="instructions-dialog"
        >
          <p>
            This clears the model context carried into {item.title}'s next turn. Its transcript,
            issues, workers, and waits are kept. Instruction files and revision history are
            unchanged.
          </p>
          <div className="instructions-actions">
            <button
              type="button"
              className="secondary-button"
              data-dialog-focus
              onClick={() => setConfirm(false)}
            >
              Cancel
            </button>
            <button type="button" className="primary-button" onClick={() => void reset()}>
              Reset context
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

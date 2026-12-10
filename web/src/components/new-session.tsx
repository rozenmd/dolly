import { useEffect, useRef, useState, type FormEvent } from "react";
import * as Schema from "effect/Schema";
import {
  defaultModel,
  request,
  Session,
  type ApiBody,
  type DefaultModel,
  type SavedSession,
} from "../lib/api";
import { Modal, Textarea } from "./ui";
import { ArrowUturnLeftIcon } from "@heroicons/react/16/solid";
import { DEFAULT_EFFORT, ModelControl, normalizeEffort, type Speed } from "./model-select";
import { RepositoryPicker } from "./repositories";
import type { WorkerSettings } from "../lib/worker-settings";
import { AttachButton, AttachmentTray, useAttachmentInput } from "./attachments";
import { attachmentsBody, attachmentsFull, type Attachment } from "../lib/images";
import { SessionStartKey } from "../lib/create-key";
import { useDropTarget } from "../lib/drop-target";
import { ImagePreview } from "./image-preview";
import type { PreviewImage } from "../lib/image-preview";

/** Create the conversation only on submit; retries reuse both its ID and prompt receipt. */
export function NewSessionComposer({
  initial,
  orchestrator: startAsOrchestrator = false,
  workspace,
  onClose,
  onImport,
  onSaved,
  onCreated,
}: {
  initial: ApiBody;
  /** Open with the Orchestrator toggle on, as the sidebar's Orchestrators section does. */
  orchestrator?: boolean;
  /** The workspace the session joins; without one it starts a new workspace. */
  workspace?: { id: string; title: string } | undefined;
  onClose: () => void;
  onImport: () => void;
  onSaved: (session: SavedSession) => void;
  onCreated: (session: SavedSession) => void;
}) {
  const [content, setContent] = useState("");
  const [repository, setRepository] = useState(initial.workspace?.repository ?? "");
  const [ref, setRef] = useState(initial.workspace?.ref ?? "");
  const [model, setModel] = useState(initial.model ?? "");
  const [defaults, setDefaults] = useState<DefaultModel | null>(null);
  // `null` follows the owner's defaults until a choice is made here.
  const [chosenEffort, setEffort] = useState<string | null>(initial.thinkingLevel ?? null);
  const [chosenSpeed, setSpeed] = useState<Speed | null>(null);
  const [chosenFallback, setAutoFallback] = useState<boolean | null>(null);
  // An orchestrator owns an area and delegates it (src/orchestrator.ts); it starts its own workspace.
  const [orchestrator, setOrchestrator] = useState(startAsOrchestrator);
  // The model an orchestrator's new workers run on; "" inherits its own model.
  const [worker, setWorker] = useState<WorkerSettings>({});

  // Shown and sent as the model accepts it: an unsupported level becomes High.
  const effort = normalizeEffort(
    model || defaults?.effective || "",
    chosenEffort ?? defaults?.thinkingLevel ?? DEFAULT_EFFORT,
  );

  const speed = chosenSpeed ?? defaults?.speed ?? "standard";
  const autoFallback = chosenFallback ?? defaults?.autoFallback ?? true;

  const matchesDefaults =
    defaults !== null &&
    effort === defaults.thinkingLevel &&
    speed === defaults.speed &&
    autoFallback === defaults.autoFallback;

  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<SavedSession | null>(null);
  const requestId = useRef<string | null>(null);
  /** The create's own idempotency key: one per composed request (create-key.ts). */
  const startKey = useRef<SessionStartKey | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [preview, setPreview] = useState<PreviewImage | null>(null);

  const input = useAttachmentInput(
    attachments,
    setAttachments,
    setError,
    pending || Boolean(created),
  );

  // An open dialog takes window drops while its composer can take attachments.
  useDropTarget(
    !pending && !created && !input.reading && !attachmentsFull(attachments),
    field,
    input.add,
    () => field.current?.focus(),
  );

  useEffect(() => {
    let active = true;
    defaultModel().then(
      (setting) => {
        if (active) setDefaults(setting);
      },
      () => {},
    );

    return () => {
      active = false;
    };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();

    if (pending || input.reading || (!content.trim() && !attachments.length)) return;
    setPending(true);
    setError("");

    try {
      let session = created;

      if (!session) {
        const body: ApiBody = {};

        if (workspace) body.workspaceId = workspace.id;
        else if (orchestrator) {
          body.orchestrator = true;

          // Only what the owner chose: unset fields leave its workers as before.
          for (const [field, value] of Object.entries(worker))
            if (value !== undefined) Object.assign(body, { [field]: value });
        }

        if (model) body.model = model;
        body.thinkingLevel = effort;
        body.speed = speed;
        body.autoFallback = autoFallback;

        if (repository) {
          body.workspace = { repository };

          if (ref) body.workspace.ref = ref;

          if (repository === initial.workspace?.repository && initial.workspace.networkHosts)
            body.workspace.networkHosts = initial.workspace.networkHosts;
        }

        // One key per composed request, kept across a retry: a POST that has to be sent again (the
        // browser lost the response) is the same session, never a second one, and a changed request
        // mints a new key. A session the Worker hosts itself mints its own id and ignores it; one
        // started in an object of its own claims on it (`create:<requestId>`).
        const keys = (startKey.current ??= new SessionStartKey());

        const result = Schema.decodeUnknownSync(Schema.fromJsonString(Session))(
          await request("/sessions", { ...body, requestId: keys.for(JSON.stringify(body)) }),
        );

        keys.succeeded();

        session = {
          ...result,
          title: content.trim().split("\n")[0].slice(0, 80) || "Screenshot",
          repository,
          ref,
          updatedAt: Date.now(),
          createdAt: Date.now(),
          ...(body.orchestrator && { orchestrator: true }),
        };
        setCreated(session);
        // Keep a recoverable link even if prompt admission fails or the dialog is closed.
        onSaved(session);
      }

      requestId.current ??= crypto.randomUUID();
      await request(`/sessions/${encodeURIComponent(session.id)}/messages`, {
        content: content.trim(),
        requestId: requestId.current,
        ...attachmentsBody(attachments),
      });
      setPreview(null);
      onCreated(session);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the session.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal
      title={
        workspace
          ? `New session in ${workspace.title || "this workspace"}`
          : orchestrator
            ? "New orchestrator"
            : "New session"
      }
      className="new-session-modal"
      bare
      onClose={onClose}
    >
      <form
        ref={form}
        className={preview ? "new-session-form preview-live" : "new-session-form"}
        onSubmit={(event) => void submit(event)}
      >
        <fieldset
          // Reading attachments must not disable the field the drop focuses afterwards; the
          // Create button and submit already wait for the read.
          disabled={pending || Boolean(created)}
          className="new-session-fields"
        >
          <RepositoryPicker
            compact
            value={repository}
            onChange={(name, branch) => {
              setRepository(name);
              setRef(branch);
            }}
          />
          <label htmlFor="new-session-prompt" className="sr-only">
            Task
          </label>
          <Textarea
            id="new-session-prompt"
            name="content"
            ref={field}
            placeholder={
              orchestrator
                ? "What area should it own? For example: the public API in api/"
                : "What do you want to work on?"
            }
            autoFocus
            maxLength={16384}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            onPaste={input.onPaste}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.metaKey || event.ctrlKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <AttachmentTray
            attachments={attachments}
            disabled={input.reading}
            onRemove={(id) => {
              if (preview?.id === id) setPreview(null);
              setAttachments(attachments.filter((item) => item.id !== id));
            }}
            onPreview={(item, opener) =>
              setPreview({
                src: item.preview,
                name: item.name,
                id: item.id,
                opener,
                composer: form.current,
              })
            }
          />
        </fieldset>
        {error && (
          <p role="alert" className="error-text">
            {error}
            {created ? " Your session is saved. Retry to send this task." : ""}
          </p>
        )}
        <div className="composer-toolbar">
          <div className="composer-tools">
            <AttachButton
              disabled={pending || input.reading || Boolean(created)}
              attachments={attachments}
              onFiles={(files) => void input.add(files)}
            />
            <button type="button" className="ghost-button" disabled={pending} onClick={onImport}>
              Open existing
            </button>
            {!workspace && (
              <button
                type="button"
                className="ghost-button orchestrator-toggle"
                aria-pressed={orchestrator}
                title="Owns an area of work and hands it to workers it spawns. Listed under the chief of staff."
                disabled={pending || Boolean(created)}
                onClick={() => setOrchestrator(!orchestrator)}
              >
                Orchestrator
              </button>
            )}
          </div>
          <ModelControl
            id="new-session-model"
            model={model}
            effort={effort}
            speed={speed}
            autoFallback={autoFallback}
            defaultModel={defaults?.effective ?? null}
            placement="above"
            disabled={pending || Boolean(created)}
            isDefault={matchesDefaults && (!model || model === defaults?.effective)}
            atDefault={matchesDefaults && !model}
            onModel={setModel}
            onEffort={setEffort}
            onSpeed={setSpeed}
            ultrafastAvailable={defaults?.ultrafastAvailable ?? false}
            onAutoFallback={setAutoFallback}
            // A new orchestrator also chooses what its workers start on; only what is chosen is sent.
            {...(orchestrator &&
              !workspace && {
                workers: {
                  settings: worker,
                  inherited: model || defaults?.effective || "",
                  ...(defaults && {
                    defaultEffort: defaults.thinkingLevel,
                    defaultAutoFallback: defaults.autoFallback,
                  }),
                  onChange: (change) =>
                    setWorker((current) => ({
                      ...current,
                      ...Object.fromEntries(
                        Object.entries(change).map(([field, value]) => [field, value ?? undefined]),
                      ),
                    })),
                },
              })}
            onSetDefault={() =>
              void defaultModel({
                // "Default" keeps following the saved default model.
                ...(model && { model }),
                thinkingLevel: effort,
                speed,
                autoFallback,
              }).then(setDefaults, (cause: unknown) =>
                setError(cause instanceof Error ? cause.message : "Could not save the defaults."),
              )
            }
            onReset={() => {
              setModel("");
              setEffort(null);
              setSpeed(null);
              setAutoFallback(null);
            }}
          />
          <button
            type="submit"
            className="create-button"
            disabled={pending || input.reading || (!content.trim() && !attachments.length)}
            aria-keyshortcuts="Meta+Enter Control+Enter"
          >
            {pending ? "Starting…" : created ? "Retry" : "Create"}
            {!pending && <ArrowUturnLeftIcon className="create-enter" aria-hidden="true" />}
          </button>
        </div>
      </form>
      <ImagePreview
        image={preview}
        onClose={() => setPreview(null)}
        fallback={() => field.current}
        withinDialog
      />
    </Modal>
  );
}

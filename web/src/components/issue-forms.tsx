import { useRef, useState, type FormEvent } from "react";
import {
  BODY_MAX,
  ISSUE_STATUSES,
  PROJECT_DESCRIPTION_MAX,
  STATUS_TITLES,
  archiveProject,
  createEpic,
  createIssue,
  createProject,
  epicDisplayKey,
  overLimit,
  ownerChoices,
  renameProject,
  setProjectOwner,
  stableRequest,
  updateEpic,
  updateIssue,
  updateProject,
  type Epic,
  type Issue,
  type IssueStatus,
  type OwnerChoice,
  type Project,
} from "../lib/issues";
import { Modal } from "./ui";

/** Which create/edit dialog is open, and the values it starts from. */
export type IssueForm =
  | { kind: "issue-create"; project: string }
  | {
      kind: "issue-edit";
      code: string;
      number: number;
      title: string;
      description: string;
      epic: number | null;
    }
  | { kind: "epic-create"; code: string }
  | { kind: "epic-edit"; code: string; number: number; title: string; description: string }
  | { kind: "project-create" }
  | {
      kind: "project-manage";
      code: string;
      title: string;
      description: string;
      /** The session the project's tracker belongs to, as the project answer gave it. */
      ownerSession: string | null;
    };

/** What a saved form tells the page to do next. */
export type IssueFormResult =
  | { kind: "issue"; code: string; key: string }
  | { kind: "issue-updated"; issue: Issue }
  | { kind: "epic"; code: string; key: string }
  | { kind: "project"; code: string }
  | { kind: "project-archived" };

function errorText(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

const codePattern = /^[A-Z]{3,6}$/;

/** One dialog for the tracker's creates and edits. */
export function IssueFormModal({
  form,
  projects,
  epics,
  owners = [],
  onClose,
  onSaved,
}: {
  form: IssueForm;
  projects: readonly Project[];
  epics: readonly Epic[];
  /** The orchestrators a project can be made the tracker of (the sidebar's own list). */
  owners?: readonly OwnerChoice[];
  onClose: () => void;
  onSaved: (result: IssueFormResult) => void;
}) {
  const initialProject =
    form.kind === "issue-create"
      ? form.project || projects[0]?.code || ""
      : form.kind === "issue-edit" || form.kind === "epic-create" || form.kind === "epic-edit"
        ? form.code
        : form.kind === "project-manage"
          ? form.code
          : "";

  const [project, setProject] = useState(initialProject);

  const [title, setTitle] = useState(
    form.kind === "issue-edit" || form.kind === "epic-edit" || form.kind === "project-manage"
      ? form.title
      : "",
  );

  const [description, setDescription] = useState(
    form.kind === "issue-edit" || form.kind === "epic-edit" || form.kind === "project-manage"
      ? form.description
      : "",
  );

  const [status, setStatus] = useState<IssueStatus>("needs you");

  /** A new issue's first comment: the server requires one for `needs you`, and stores any. */
  const [comment, setComment] = useState("");

  const [epic, setEpic] = useState(
    form.kind === "issue-edit" && form.epic !== null ? String(form.epic) : "",
  );

  const [code, setCode] = useState(form.kind === "project-create" ? "" : initialProject);

  const [ownerSession, setOwnerSession] = useState(
    form.kind === "project-manage" ? (form.ownerSession ?? "") : "",
  );

  const [newCode, setNewCode] = useState("");
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ key: string; id: string } | undefined>(undefined);

  const projectEpics = epics.filter((entry) => entry.code === project);

  const descriptionMax =
    form.kind === "project-create" || form.kind === "project-manage"
      ? PROJECT_DESCRIPTION_MAX
      : BODY_MAX;

  const idFor = (key: string) => {
    const held = stableRequest(request.current, key, () => crypto.randomUUID());

    request.current = held;

    return held.id;
  };

  const done = (result: IssueFormResult) => {
    request.current = undefined;
    onSaved(result);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();

    const cleanTitle = title.trim();

    if (!cleanTitle) {
      setError("A title is required.");

      return;
    }

    if (cleanTitle.length > 200) {
      setError("A title is at most 200 characters.");

      return;
    }

    if (overLimit(description.trim(), descriptionMax)) {
      setError(`Keep this under ${descriptionMax.toLocaleString()} characters.`);

      return;
    }

    setBusy(true);
    setError("");

    try {
      if (form.kind === "issue-create") {
        if (!codePattern.test(project)) {
          setError("Choose a project.");

          return;
        }

        const created = await createIssue(
          project,
          {
            title: cleanTitle,
            ...(description.trim() && { description: description.trim() }),
            status,
            ...(comment.trim() && { comment: comment.trim() }),
            ...(epic && { epic: Number(epic) }),
          },
          idFor(
            `issue-create\0${project}\0${cleanTitle}\0${description}\0${status}\0${comment}\0${epic}`,
          ),
        );

        done({ kind: "issue", code: project, key: created.key });

        return;
      }

      if (form.kind === "issue-edit") {
        const epicNumber = epic.trim() ? Number(epic) : null;

        if (epicNumber !== null && (!Number.isSafeInteger(epicNumber) || epicNumber < 1)) {
          setError("The epic number must be a positive integer.");

          return;
        }

        const updated = await updateIssue(
          form.code,
          form.number,
          {
            title: cleanTitle,
            description: description.trim() || null,
            epic: epicNumber,
          },
          idFor(`issue-edit\0${form.code}\0${form.number}\0${cleanTitle}\0${description}\0${epic}`),
        );

        done({ kind: "issue-updated", issue: updated.issue });

        return;
      }

      if (form.kind === "epic-create" || form.kind === "epic-edit") {
        if (form.kind === "epic-create") {
          const created = await createEpic(
            form.code,
            {
              title: cleanTitle,
              ...(description.trim() && { description: description.trim() }),
            },
            idFor(`epic-create\0${form.code}\0${cleanTitle}\0${description}`),
          );

          done({ kind: "epic", code: form.code, key: created.key });
        } else {
          const updated = await updateEpic(
            form.code,
            form.number,
            {
              title: cleanTitle,
              description: description.trim() || null,
            },
            idFor(`epic-edit\0${form.code}\0${form.number}\0${cleanTitle}\0${description}`),
          );

          done({ kind: "epic", code: form.code, key: updated.key });
        }

        return;
      }

      if (form.kind === "project-create") {
        if (!codePattern.test(code)) {
          setError("A code is 3 to 6 uppercase letters, like ACME.");

          return;
        }

        const created = await createProject(
          {
            code,
            title: cleanTitle,
            ...(description.trim() && { description: description.trim() }),
          },
          idFor(`project-create\0${code}\0${cleanTitle}\0${description}`),
        );

        done({ kind: "project", code: created.code });

        return;
      }

      // project-manage: the owner first, so a refusal (a session that already owns another project,
      // a bad id, GEN) leaves the title and code untouched and shows the server's own message.
      if (form.kind === "project-manage" && form.code !== "GEN") {
        const owner = ownerSession || null;

        if (owner !== (form.ownerSession ?? null))
          await setProjectOwner(
            form.code,
            owner,
            idFor(`project-owner\0${form.code}\0${owner ?? ""}`),
          );
      }

      // project-manage: rename first, so a failed rename never leaves a title update behind.
      const wanted = newCode.trim();

      if (wanted && !codePattern.test(wanted)) {
        setError("A new code is 3 to 6 uppercase letters, like ACME.");

        return;
      }

      if (wanted) {
        const renamed = await renameProject(
          form.code,
          wanted,
          idFor(`project-rename\0${form.code}\0${wanted}`),
        );

        try {
          const updated = await updateProject(
            renamed.code,
            { title: cleanTitle, description: description.trim() || null },
            idFor(`project-update\0${renamed.code}\0${cleanTitle}\0${description}`),
          );

          done({ kind: "project", code: updated.code });
        } catch (cause) {
          setError(
            `The code was renamed to ${renamed.code}, but the title and description were not saved. ${errorText(
              cause,
              "Save them again after closing this dialog.",
            )}`,
          );
        }

        return;
      }

      const updated = await updateProject(
        form.code,
        { title: cleanTitle, description: description.trim() || null },
        idFor(`project-update\0${form.code}\0${cleanTitle}\0${description}`),
      );

      done({ kind: "project", code: updated.code });
    } catch (cause) {
      setError(errorText(cause, "Could not save this."));
    } finally {
      setBusy(false);
    }
  };

  const archive = async () => {
    if (form.kind !== "project-manage" || form.code === "GEN") return;

    setBusy(true);
    setError("");

    try {
      await archiveProject(form.code, idFor(`project-archive\0${form.code}`));
      done({ kind: "project-archived" });
    } catch (cause) {
      setError(errorText(cause, "Could not archive this project."));
    } finally {
      setBusy(false);
    }
  };

  const headings: Record<IssueForm["kind"], string> = {
    "issue-create": "New issue",
    "issue-edit": "Edit issue",
    "epic-create": "New epic",
    "epic-edit": "Edit epic",
    "project-create": "New project",
    "project-manage": "Manage project",
  };

  const heading = headings[form.kind];

  return (
    <Modal title={heading} onClose={onClose}>
      <form className="issue-form" onSubmit={(event) => void submit(event)}>
        {form.kind === "issue-create" && (
          <label className="issue-field">
            <span>Project</span>
            <select
              className="input"
              value={project}
              onChange={(event) => {
                setProject(event.target.value);
                setEpic("");
              }}
            >
              {projects.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.code} · {entry.title}
                </option>
              ))}
            </select>
          </label>
        )}

        {form.kind === "project-create" && (
          <label className="issue-field">
            <span>Code</span>
            <input
              className="input"
              value={code}
              maxLength={6}
              placeholder="ACME"
              onChange={(event) => setCode(event.target.value.toUpperCase())}
            />
          </label>
        )}

        <label className="issue-field">
          <span>Title</span>
          <input
            className="input"
            value={title}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>

        <label className="issue-field">
          <span>Description</span>
          <textarea
            id="issue-description"
            className="input issue-description-input"
            maxLength={descriptionMax}
            value={description}
            aria-describedby="issue-description-count"
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <p
          id="issue-description-count"
          className={`field-count ${description.length === descriptionMax ? "at-limit" : ""}`}
        >
          {description.length.toLocaleString()} / {descriptionMax.toLocaleString()}
        </p>

        {form.kind === "issue-create" && (
          <>
            <label className="issue-field">
              <span>Status</span>
              <select
                className="input"
                value={status}
                onChange={(event) => {
                  const next = ISSUE_STATUSES.find((entry) => entry === event.target.value);

                  if (next) setStatus(next);
                }}
              >
                {ISSUE_STATUSES.map((entry) => (
                  <option key={entry} value={entry}>
                    {STATUS_TITLES[entry]}
                  </option>
                ))}
              </select>
            </label>
            {status === "needs you" && (
              <label className="issue-field">
                <span>Comment</span>
                <textarea
                  className="input issue-comment-input"
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                />
                <span className="issue-field-hint">
                  An issue that needs you says what needs doing.
                </span>
              </label>
            )}
            {projectEpics.length > 0 && (
              <label className="issue-field">
                <span>Epic</span>
                <select
                  className="input"
                  value={epic}
                  onChange={(event) => setEpic(event.target.value)}
                >
                  <option value="">No epic</option>
                  {projectEpics.map((entry) => (
                    <option key={entry.key} value={entry.number}>
                      {epicDisplayKey(entry)} · {entry.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}

        {form.kind === "issue-edit" && (
          <label className="issue-field">
            <span>Epic</span>
            <select
              className="input"
              value={epic}
              onChange={(event) => setEpic(event.target.value)}
            >
              <option value="">No epic</option>
              {projectEpics.map((entry) => (
                <option key={entry.key} value={entry.number}>
                  {epicDisplayKey(entry)} · {entry.title}
                </option>
              ))}
              {epic !== "" && !projectEpics.some((entry) => String(entry.number) === epic) && (
                <option value={epic}>
                  {form.code}-E{epic}
                </option>
              )}
            </select>
          </label>
        )}

        {form.kind === "project-manage" && form.code !== "GEN" && (
          <label className="issue-field">
            <span>Owner session</span>
            <select
              className="input"
              value={ownerSession}
              onChange={(event) => setOwnerSession(event.target.value)}
            >
              {ownerChoices(owners, form.ownerSession).map((choice) => (
                <option key={choice.value || "none"} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
            <span className="issue-field-hint">
              This session and the workers it starts file issues here.
            </span>
          </label>
        )}

        {form.kind === "project-manage" && (
          <label className="issue-field">
            <span>New code</span>
            <input
              className="input"
              value={newCode}
              maxLength={6}
              placeholder={form.code}
              onChange={(event) => setNewCode(event.target.value.toUpperCase())}
            />
          </label>
        )}

        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}

        {form.kind === "project-manage" && form.code === "GEN" && (
          <p className="muted">The general project cannot be archived.</p>
        )}

        {form.kind === "project-manage" && form.code !== "GEN" && !confirmArchive && (
          <button
            type="button"
            className="secondary-button error-text archive-button"
            disabled={busy}
            onClick={() => setConfirmArchive(true)}
          >
            Archive project
          </button>
        )}

        {confirmArchive && (
          <div
            className="archive-confirm"
            role="group"
            aria-labelledby="archive-confirm-name"
            aria-describedby="archive-confirm-description"
          >
            <p id="archive-confirm-name">
              Archive {form.kind === "project-manage" ? form.code : "this project"}?
            </p>
            <p id="archive-confirm-description">
              It will be hidden from the tracker until you unarchive it in Settings.
            </p>
            <div className="archive-confirm-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => setConfirmArchive(false)}
              >
                Keep project
              </button>
              <button
                type="button"
                className="primary-button archive-confirm-yes"
                disabled={busy}
                onClick={() => void archive()}
              >
                Yes, archive project
              </button>
            </div>
          </div>
        )}

        {!confirmArchive && (
          <div className="issue-form-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        )}
      </form>
    </Modal>
  );
}

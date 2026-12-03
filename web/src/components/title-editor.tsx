import { useEffect, useId, useRef, useState, type RefObject } from "react";

/**
 * Renaming a session in place, from its sidebar row or the session header. The title rules live
 * on the server (session-title.ts `exactTitle`), so whatever it refuses comes back as `error`.
 */
export function TitleEditor({
  draft,
  label,
  error,
  className = "",
  onSave,
  onCancel,
}: {
  /** The text the field opens with: the current title, or the refused one to correct. */
  draft: string;
  label: string;
  error?: string | undefined;
  className?: string;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(draft);
  const input = useRef<HTMLInputElement>(null);
  // Enter or Escape already decided; the blur that follows must not decide again.
  const settled = useRef(false);
  const errorId = useId();

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const finish = (save: boolean) => {
    if (settled.current) return;
    settled.current = true;

    if (save) onSave(value);
    else onCancel();
  };

  return (
    <span className={`title-editor ${className}`}>
      <input
        ref={input}
        className="input title-editor-input"
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(true);
          } else if (event.key === "Escape") {
            // Escape also closes the mobile navigation and dialogs; here it only cancels.
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        }}
        // Leaving the field without Enter keeps the current title.
        onBlur={() => finish(false)}
      />
      {error && (
        <span id={errorId} role="alert" className="title-editor-error">
          {error}
        </span>
      )}
    </span>
  );
}

/**
 * The state of one rename: closed, or open on a draft with the error that reopened it. Saving
 * closes the editor at once (the caller shows the new title optimistically); a refusal reopens it
 * on the refused text with the server's message, unless the editor was opened again meanwhile
 * (for another session, from the header). Closing returns focus to `returnFocus`.
 */
export function useTitleEdit(
  save: (title: string) => Promise<string | undefined>,
  returnFocus: RefObject<HTMLElement | null>,
) {
  const [editing, setEditing] = useState<{ draft: string; error?: string } | null>(null);
  const refocus = useRef(false);
  // Each opening is an attempt; a refusal reopens the editor only for the latest one.
  const attempt = useRef(0);

  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    returnFocus.current?.focus();
  }, [editing, returnFocus]);

  const close = () => {
    refocus.current = true;
    setEditing(null);
  };

  return {
    editing,
    start(title: string) {
      attempt.current++;
      setEditing({ draft: title });
    },
    cancel: close,
    async commit(title: string) {
      const current = attempt.current;

      close();
      const error = await save(title);

      if (error && attempt.current === current) setEditing({ draft: title, error });
    },
  };
}

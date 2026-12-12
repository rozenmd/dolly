import { useEffect, useId, useRef, useState, type RefObject } from "react";

export function TitleEditor({
  draft,
  label,
  error,
  className = "",
  onSave,
  onCancel,
}: {
                                                                                         
  draft: string;
  label: string;
  error?: string | undefined;
  className?: string;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(draft);
  const input = useRef<HTMLInputElement>(null);
                                                                                  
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
                                                                                          
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        }}
                                                                   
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

export function useTitleEdit(
  save: (title: string) => Promise<string | undefined>,
  returnFocus: RefObject<HTMLElement | null>,
) {
  const [editing, setEditing] = useState<{ draft: string; error?: string } | null>(null);
  const refocus = useRef(false);
                                                                                      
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

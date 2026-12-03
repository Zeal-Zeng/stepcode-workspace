import { useEffect, useId, type FormEvent, type ReactNode } from "react";

interface Props {
  kicker: string;
  title: string;
  description: ReactNode;
  pending: boolean;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}

/** Dialog shell: Esc / backdrop closes (unless pending), ⌘/Ctrl+Enter submits via the form. */
export function Modal({ kicker, title, description, pending, onSubmit, onClose, children, actions }: Props) {
  const titleId = useId();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pending) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, onClose]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pending) onSubmit();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onClose(); }}>
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.requestSubmit();
        }}
      >
        <div className="modal-kicker">{kicker}</div>
        <h2 id={titleId}>{title}</h2>
        <p className="modal-context">{description}</p>
        {children}
        <div className="modal-actions">
          <span className="kbd-hint"><kbd>⌘</kbd><kbd>Enter</kbd> 提交 · <kbd>Esc</kbd> 取消</span>
          {actions}
        </div>
      </form>
    </div>
  );
}

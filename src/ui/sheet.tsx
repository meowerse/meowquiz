import { useEffect, useId, useRef, type ReactNode } from "react";
import { t } from "../i18n";
import { IconButton } from "./components";

/**
 * Bottom sheet on a phone, side drawer on a desktop. A native modal <dialog>: the browser supplies
 * the focus trap, Esc, inert background and focus return to the opener. `onClose` must set the
 * caller's `open` to false (it also runs for Esc and the backdrop).
 */
export function Sheet({
  open,
  title,
  onClose,
  children,
  testid,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  testid?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-labelledby={titleId}
      data-testid={testid}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself.
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="sheet-panel">
        <header className="sheet-head">
          <span className="sheet-grip" aria-hidden="true" />
          <h2 id={titleId} className="sheet-title">
            {title}
          </h2>
          <IconButton name="x" label={t("ui.close")} onClick={onClose} data-testid="sheet-close" />
        </header>
        {open ? <div className="sheet-body">{children}</div> : null}
      </div>
    </dialog>
  );
}

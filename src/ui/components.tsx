import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { StorageAdapter } from "../contracts/storage";
import type { Team } from "../contracts/session";
import { parseRichText } from "../core/rich-text";
import { readMediaBlob } from "../services/media";
import { Icon, type IconName } from "./icons";
import { MediaSourceContext } from "./services-context";
import { t } from "../i18n";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "success";

export function Button({
  variant = "secondary",
  icon,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; icon?: IconName }) {
  return (
    <button type="button" {...rest} className={`button button-${variant} ${className}`.trim()}>
      {icon ? <Icon name={icon} size={18} /> : null}
      <span>{children}</span>
    </button>
  );
}

export function IconButton({
  name,
  label,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { name: IconName; label: string }) {
  return (
    <button
      {...rest}
      type="button"
      className={`icon-button ${className}`.trim()}
      aria-label={label}
      title={label}
    >
      <Icon name={name} size={20} />
    </button>
  );
}

/** Single-screen "presenter mode" switch: hides host-only chrome so the host's screen is the audience's. */
export function PresenterButton({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <IconButton
      name={active ? "eyeOff" : "eye"}
      label={t("ui.presenterMode")}
      aria-pressed={active}
      onClick={onToggle}
      data-testid="presenter-toggle"
    />
  );
}

export function Eyebrow({ children }: { children: ReactNode }) {
  return <p className="eyebrow">{children}</p>;
}

export function Card({
  children,
  tone = "surface",
  className = "",
}: {
  children: ReactNode;
  tone?: "surface" | "soft" | "accent";
  className?: string;
}) {
  return <section className={`card card-${tone} ${className}`.trim()}>{children}</section>;
}

export function Stepper({
  value,
  min,
  max,
  onChange,
  label,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  label: string;
}) {
  return (
    <div className="stepper" role="group" aria-label={label}>
      <IconButton
        name="minus"
        label={t("ui.decrease", { label })}
        onClick={() => onChange(Math.max(min, value - 1))}
        disabled={value <= min}
      />
      <output className="stepper-value" aria-live="polite">
        {value}
      </output>
      <IconButton
        name="plus"
        label={t("ui.increase", { label })}
        onClick={() => onChange(Math.min(max, value + 1))}
        disabled={value >= max}
      />
    </div>
  );
}

export function TeamDot({ colorIndex }: { colorIndex: number }) {
  return <span className={`team-dot team-dot-${(colorIndex % 5) + 1}`} aria-hidden="true" />;
}

export function Scoreboard({
  teams,
  currentIndex,
  compact = false,
}: {
  teams: Team[];
  currentIndex?: number;
  compact?: boolean;
}) {
  return (
    <ol
      className={`scoreboard ${compact ? "scoreboard-compact" : ""}`.trim()}
      aria-label={t("ui.teamScores")}
    >
      {teams.map((team, index) => (
        <li
          key={`${team.name}-${index}`}
          className={`scoreboard-item ${index === currentIndex ? "is-active" : ""}`.trim()}
        >
          <TeamDot colorIndex={team.colorIndex} />
          <span className="scoreboard-name">{team.name}</span>
          <span className="scoreboard-score tabular">{team.score}</span>
        </li>
      ))}
    </ol>
  );
}

function InlineImage({
  file,
  size,
  storage,
  quizId,
  onOpen,
}: {
  file: string;
  size: "s" | "m" | "l";
  storage: StorageAdapter;
  quizId: string;
  onOpen?: (url: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const source = useContext(MediaSourceContext);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    void (source ? source(file) : readMediaBlob(storage, quizId, file))
      .then((blob) => {
        if (!active || !blob) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (active) setUrl(null);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, storage, quizId, source]);

  if (!url)
    return <span className={`inline-image inline-image-${size} is-loading`} aria-hidden="true" />;
  const image = (
    <img
      className={`inline-image inline-image-${size}`}
      src={url}
      alt={t("ui.questionImage")}
      loading="eager"
    />
  );
  if (!onOpen) return image;
  return (
    <button
      type="button"
      className="inline-image-button"
      onClick={() => onOpen(url)}
      aria-label={t("ui.enlargeImage")}
    >
      {image}
    </button>
  );
}

/** Full-viewport preview for inline question/answer images. */
function ImageLightbox({ url, onClose }: { url: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className="lightbox"
      data-testid="lightbox"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <img src={url} alt={t("ui.imageCloseup")} />
      <button type="button" className="lightbox-close" onClick={onClose} aria-label={t("ui.close")}>
        ×
      </button>
    </dialog>,
    document.body,
  );
}

/** Renders literal text and inline image tokens; never injects HTML. */
export function RichText({
  text,
  storage,
  quizId,
  className = "",
  zoomable = false,
}: {
  text: string;
  storage: StorageAdapter;
  quizId: string;
  className?: string;
  zoomable?: boolean;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const runs = parseRichText(text);
  return (
    <>
      <span className={className}>
        {runs.map((run, index) =>
          run.kind === "text" ? (
            <span key={index}>{run.text}</span>
          ) : (
            <InlineImage
              key={`${run.file}-${index}`}
              file={run.file}
              size={run.size}
              storage={storage}
              quizId={quizId}
              {...(zoomable ? { onOpen: setPreview } : {})}
            />
          ),
        )}
      </span>
      {preview ? <ImageLightbox url={preview} onClose={() => setPreview(null)} /> : null}
    </>
  );
}

/**
 * Native <dialog>: the browser supplies focus trapping, Esc and the backdrop.
 * «Отмена» is focused first, never the destructive action.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = t("ui.delete"),
  cancelLabel = t("ui.cancel"),
  tone = "danger",
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.returnValue = "";
      dialog.showModal();
      cancelRef.current?.focus();
    } else if (!open && dialog.open) {
      // Never let a stale "ok" from a previous confirmation run the action again.
      dialog.returnValue = "cancel";
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={onCancel}
      onClose={() => {
        if (ref.current?.returnValue === "ok") onConfirm();
      }}
    >
      <form method="dialog" className="dialog-panel">
        <h2 id={titleId} className="dialog-title">
          {title}
        </h2>
        <p className="dialog-message">{message}</p>
        <div className="dialog-actions">
          {/* onClick: the parent must learn of a cancel, or `open` stays true and can't reopen. */}
          <button
            ref={cancelRef}
            type="submit"
            value="cancel"
            className="button button-ghost"
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            value="ok"
            className={`button ${tone === "danger" ? "button-danger" : "button-primary"}`}
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function Notice({
  message,
  tone = "info",
  onDismiss,
  action,
  inline = false,
}: {
  message: string;
  tone?: "info" | "success" | "danger";
  onDismiss?: () => void;
  action?: { label: string; onClick: () => void };
  /** Inline notices flow with content; toasts float above the current screen. */
  inline?: boolean;
}) {
  return (
    <div
      className={`notice ${inline ? "notice-inline" : "notice-toast"} notice-${tone}`}
      role="status"
    >
      <span>{message}</span>
      {action ? (
        <button type="button" className="button button-ghost" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
      {onDismiss ? (
        <button
          type="button"
          className="notice-close"
          onClick={onDismiss}
          aria-label={t("ui.hide")}
        >
          <Icon name="x" size={16} />
        </button>
      ) : null}
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

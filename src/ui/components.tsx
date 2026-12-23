import {
  memo,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type AnimationEvent,
  type ButtonHTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import type { StorageAdapter } from "../contracts/storage";
import { QUIZ_LIMITS } from "../contracts/quiz";
import type { Team } from "../contracts/session";
import { parseRichText } from "../core/rich-text";
import { readMediaBlob } from "../services/media";
import { Icon, type IconName } from "./icons";
import { MediaSourceContext } from "./services-context";
import { PreviewVideo, StageVideo, VideoContext } from "./video";
import { useHistoryLayer } from "./navigation-react";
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

export const TeamDot = memo(function TeamDot({ colorIndex }: { colorIndex: number }) {
  // The number is the non-colour cue (WCAG 1.4.1): 12 hues cannot all stay distinct for everyone.
  const slot = colorIndex % QUIZ_LIMITS.maxTeams;
  // Drawn by CSS (attr) so it stays out of the text content and accessible names.
  return <span className={`team-dot team-dot-${slot + 1}`} data-n={slot + 1} aria-hidden="true" />;
});

/** Above this many teams the score strip switches to a compact grid (docs/DESIGN.md). */
export const DENSE_TEAMS = 6;

export function Scoreboard({
  teams,
  currentTeamId,
  compact = false,
}: {
  teams: Team[];
  currentTeamId?: string | null;
  compact?: boolean;
}) {
  return (
    <ol
      className={`scoreboard ${compact ? "scoreboard-compact" : ""}`.trim()}
      aria-label={t("ui.teamScores")}
      data-dense={teams.length > DENSE_TEAMS ? "true" : undefined}
    >
      {teams.map((team) => (
        <li
          key={team.id}
          className={`scoreboard-item ${team.id === currentTeamId ? "is-active" : ""}`.trim()}
        >
          <TeamDot colorIndex={team.colorIndex} />
          <span className="scoreboard-name" title={team.name}>
            {team.name}
          </span>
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

/**
 * The one dismiss behaviour of every modal <dialog>: Esc and a backdrop click call `onDismiss`.
 * A backdrop click needs press AND release on the backdrop, so selecting text in a field and
 * letting go outside never closes it. `locked` (unsaved input, work in flight; a string is the
 * message to show) ignores Esc, backdrop and browser Back, nudges the panel (flattened by reduced
 * motion) and reports through `onBlocked` so the dialog can show a visible aria-live line.
 * While `open`, the dialog owns one history entry: Back closes only the topmost dialog.
 */
export function useDialogDismiss(
  onDismiss: () => void,
  locked: boolean | string = false,
  open = true,
  onBlocked?: (message: string) => void,
) {
  const pressed = useRef(false);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const blocked = (): void => {
    onBlocked?.(typeof locked === "string" ? locked : t("ui.locked.wait"));
  };
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  useHistoryLayer(
    open,
    onDismiss,
    () => Boolean(lockedRef.current),
    () => blockedRef.current(),
  );
  const dismiss = (dialog: HTMLDialogElement): void => {
    if (!locked) return onDismiss();
    blocked();
    dialog.classList.remove("is-nudged");
    void dialog.offsetWidth;
    dialog.classList.add("is-nudged");
  };
  return {
    onCancel: (event: SyntheticEvent<HTMLDialogElement>) => {
      event.preventDefault();
      dismiss(event.currentTarget);
    },
    onPointerDown: (event: PointerEvent<HTMLDialogElement>) => {
      pressed.current = event.target === event.currentTarget;
    },
    onPointerUp: (event: PointerEvent<HTMLDialogElement>) => {
      if (event.target !== event.currentTarget) pressed.current = false;
    },
    onClick: (event: MouseEvent<HTMLDialogElement>) => {
      if (event.target === event.currentTarget && pressed.current) dismiss(event.currentTarget);
      pressed.current = false;
    },
    onAnimationEnd: (event: AnimationEvent<HTMLDialogElement>) => {
      if (event.target === event.currentTarget) event.currentTarget.classList.remove("is-nudged");
    },
  };
}

/** The visible, announced reason a locked dialog ignored Esc / the backdrop / Back. Always mounted: screen readers skip a live region inserted together with its text. */
export function LockedHint({ message }: { message: string | null }) {
  return (
    <p className="dialog-locked" role="status" aria-live="polite">
      {message}
    </p>
  );
}

/** Full-viewport preview for inline question/answer images. */
function ImageLightbox({ url, onClose }: { url: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(onClose);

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
      aria-label={t("ui.imageCloseup")}
      {...dismiss}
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
  video,
}: {
  text: string;
  storage: StorageAdapter;
  quizId: string;
  className?: string;
  zoomable?: boolean;
  /** Field id (`q`, `o0`, `a`) under which a video here can be played on a stage. */
  video?: string;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const runs = parseRichText(text);
  const stage = useContext(VideoContext);
  const staged = new Set<string>();
  const videoRun = (file: string, key: string) => {
    if (!stage) return <PreviewVideo key={key} file={file} storage={storage} quizId={quizId} />;
    if (!video) {
      return (
        <span key={key} className="video-badge">
          <Icon name="video" size={16} />
          {t("video.label")}
        </span>
      );
    }
    // One slot per file, as `videoRefs` counts them: a repeated token renders once.
    if (staged.has(file)) return null;
    const slot = `${video}:${staged.size}`;
    staged.add(file);
    const props = { file, slot, storage, quizId, stage };
    return <StageVideo key={key} {...props} />;
  };
  return (
    <>
      <span className={className}>
        {runs.map((run, index) =>
          run.kind === "text" ? (
            <span key={index}>{run.text}</span>
          ) : run.kind === "video" ? (
            videoRun(run.file, `${run.file}-${index}`)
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
  onDismiss,
  initialFocus = "cancel",
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
  /** Esc, backdrop or Back: a non-committal close. Defaults to onCancel. */
  onDismiss?: () => void;
  /** Non-destructive dialogs may focus their action: Enter then never runs the destructive one. */
  initialFocus?: "cancel" | "confirm";
}) {
  const titleId = useId();
  const messageId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(onDismiss ?? onCancel, false, open);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.returnValue = "";
      dialog.showModal();
      (initialFocus === "confirm" ? confirmRef.current : cancelRef.current)?.focus();
    } else if (!open && dialog.open) {
      // Never let a stale "ok" from a previous confirmation run the action again.
      dialog.returnValue = "cancel";
      dialog.close();
    }
  }, [open, initialFocus]);

  return (
    <dialog
      ref={ref}
      className="dialog"
      role={tone === "danger" ? "alertdialog" : undefined}
      aria-labelledby={titleId}
      aria-describedby={messageId}
      {...dismiss}
      onClose={() => {
        if (ref.current?.returnValue === "ok") onConfirm();
      }}
    >
      <form method="dialog" className="dialog-panel">
        <h2 id={titleId} className="dialog-title">
          {title}
        </h2>
        <p id={messageId} className="dialog-message">
          {message}
        </p>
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
            ref={confirmRef}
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
  tone?: "info" | "success" | "warning" | "danger";
  onDismiss?: () => void;
  action?: { label: string; onClick: () => void };
  /** Inline notices flow with content; toasts float above the current screen. */
  inline?: boolean;
}) {
  const empty = message === "";
  return (
    <div
      className={
        empty
          ? "visually-hidden"
          : `notice ${inline ? "notice-inline" : "notice-toast"} notice-${tone}`
      }
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {empty ? null : (
        <>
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
        </>
      )}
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

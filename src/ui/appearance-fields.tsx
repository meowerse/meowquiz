/**
 * The look controls shared by Settings and the editor, plus the editor's "Quiz look" disclosure.
 * Its video preview is its own small element: the stage background belongs to the game windows.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
} from "react";
import type { Quiz } from "../contracts/quiz";
import type { StorageAdapter } from "../contracts/storage";
import { quizAppearance, withAppearance, type QuizAppearance } from "../core/appearance";
import { makeId } from "../core/ids";
import { defaultBase, resolveAppearance, worstContrast } from "../core/palette";
import { sniffVideo } from "../core/video";
import { t } from "../i18n";
import { readStageBlob } from "../services/backgrounds";
import { BACKGROUND_VIDEO, importImage, importVideo, storeMediaCopy } from "../services/media";
import { Button } from "./components";
import {
  claimDecoder,
  decoderOwner,
  isQuestionPlaying,
  tooHeavy,
  watchDecoder,
} from "./stage-background";

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  testId = "theme-segmented",
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
  testId?: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label} data-testid={testId}>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={`segmented-option ${value === option.value ? "is-active" : ""}`.trim()}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  hint,
  testId,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
  testId?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelId}
      {...(hint ? { "aria-describedby": hintId } : {})}
      className={`switch-row ${checked ? "is-on" : ""}`.trim()}
      onClick={() => onChange(!checked)}
      data-testid={testId}
      disabled={disabled}
    >
      <span className="switch-copy">
        <span className="switch-label" id={labelId}>
          {label}
        </span>
        {hint ? (
          <span className="field-hint" id={hintId}>
            {hint}
          </span>
        ) : null}
      </span>
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </button>
  );
}

const STILL_QUERY = "(prefers-reduced-motion: reduce)";

function watchStill(changed: () => void): () => void {
  const media = window.matchMedia(STILL_QUERY);
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: ["data-reduced-motion"] });
  media.addEventListener("change", changed);
  document.addEventListener("visibilitychange", changed);
  const unwatch = watchDecoder(changed);
  return () => {
    unwatch();
    observer.disconnect();
    media.removeEventListener("change", changed);
    document.removeEventListener("visibilitychange", changed);
  };
}

const isStill = (): boolean =>
  isQuestionPlaying() ||
  document.hidden ||
  document.documentElement.dataset.reducedMotion === "true" ||
  window.matchMedia(STILL_QUERY).matches;

/** Loads one background; depends on the path alone, so dimming never re-reads the file. */
function usePreview(storage: StorageAdapter, path: string) {
  const [preview, setPreview] = useState<{ url: string; video: boolean; bytes: number } | null>(
    null,
  );
  useEffect(() => {
    let active = true;
    let url = "";
    setPreview(null);
    if (path) {
      void readStageBlob(storage, path).then(
        (found) => {
          if (!active || !found) return;
          url = URL.createObjectURL(found.blob);
          setPreview({ url, video: found.video, bytes: found.blob.size });
        },
        () => undefined,
      );
    }
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [storage, path]);
  return preview;
}

function PreviewVideo({ url, bytes }: { url: string; bytes: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  const still = useSyncExternalStore(watchStill, isStill);
  const [owner] = useState(() => ({}));
  useEffect(() => claimDecoder(owner), [owner]);
  const mine = useSyncExternalStore(watchDecoder, () => decoderOwner() === owner);
  useEffect(() => {
    const video = ref.current;
    if (!video) return undefined;
    video.muted = true;
    const sync = (): void => {
      if (still || !mine || tooHeavy(video, bytes)) video.pause();
      else void video.play().catch(() => undefined);
    };
    sync();
    video.addEventListener("loadedmetadata", sync);
    return () => video.removeEventListener("loadedmetadata", sync);
  }, [url, bytes, still, mine]);
  return (
    <video
      ref={ref}
      src={url}
      muted
      loop
      playsInline
      preload="auto"
      disablePictureInPicture
      tabIndex={-1}
      aria-hidden="true"
    />
  );
}

/** A title, a tile and a button in the look's own colours, on this element only. */
function Sample({ look }: { look: QuizAppearance }) {
  const base = defaultBase(look.themeMode);
  const { vars } = resolveAppearance(look, base);
  const style = {
    "--sample-surface": vars["--surface"] ?? base.surface,
    "--sample-text": vars["--text"] ?? base.text,
    "--sample-muted": vars["--muted"] ?? base.muted,
    "--sample-line": vars["--line"] ?? base.line,
    "--sample-accent": vars["--accent"] ?? base.accent,
    "--sample-ink": vars["--accent-ink"] ?? base.accentInk,
    "--sample-focus": vars["--focus"] ?? base.focus,
    "--sample-opacity": `${Math.round(look.panelOpacity * 100)}%`,
  } as CSSProperties;
  return (
    <span className="look-sample" style={style} data-testid="look-sample">
      <span className="visually-hidden">{t("look.sample")}</span>
      <span className="look-sample-title">{t("look.sampleTitle")}</span>
      <span className="look-sample-row">
        <span className="look-sample-tile">{t("look.sampleTile")}</span>
        <span className="look-sample-button">{t("look.sampleButton")}</span>
      </span>
    </span>
  );
}

const COLOURS = [
  ["accentColor", "settings.accent", "accent", "accent-color"],
  ["backgroundColor", "settings.background", "bg", "background-color"],
  ["focusColor", "settings.focus", "focus", "focus-color"],
] as const;

export function AppearanceFields({
  look,
  storage,
  path,
  onChange,
  onFile,
  onRemove,
  blocked = false,
  sample = false,
  active = true,
  idPrefix = "",
}: {
  look: QuizAppearance;
  storage: StorageAdapter;
  /** Storage path of the background, "" = none. */
  path: string;
  onChange: (patch: Partial<QuizAppearance>, field: keyof QuizAppearance) => void;
  /** Imports and applies a new background; a rejection is shown here. */
  onFile: (file: File) => Promise<void>;
  onRemove: () => void;
  /** This library takes no media: say so and offer colours only. */
  blocked?: boolean;
  /** Show the sample panel on top of the background (and in the look's own colours). */
  sample?: boolean;
  /** False while hidden: no file is read and nothing decodes. */
  active?: boolean;
  idPrefix?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A second file while one is still being checked would race for the same setting.
  const running = useRef(false);
  const preview = usePreview(storage, active ? path : "");
  const base = defaultBase(look.themeMode);
  const canvas = sample
    ? (resolveAppearance(look, base).vars["--bg"] ?? base.bg)
    : (undefined as string | undefined);
  const hardToRead = Boolean(path) && worstContrast(look, look.backgroundDim) < 4.5;

  const accept = async (file: File | undefined): Promise<void> => {
    if (!file || blocked || running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await onFile(file);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("settings.backgroundFailed"));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  // preventDefault also tells the editor's own drop handler to leave this file alone.
  const drop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    void accept(event.dataTransfer.files?.[0]);
  };

  return (
    <>
      <label className="field">
        <span className="field-label">
          {t("settings.panelOpacity", { percent: Math.round(look.panelOpacity * 100) })}
        </span>
        <input
          type="range"
          className="range"
          min="0.55"
          max="1"
          step="0.01"
          value={look.panelOpacity}
          onChange={(event) =>
            onChange({ panelOpacity: Number(event.target.value) }, "panelOpacity")
          }
          data-testid={`${idPrefix}panel-opacity`}
        />
        <span className="field-hint">{t("settings.dimHint")}</span>
      </label>

      <details className="settings-disclosure" data-testid={`${idPrefix}custom-colors`}>
        <summary>{t("settings.customColors")}</summary>
        <div className="settings-colors">
          {COLOURS.map(([key, label, fallback, testId]) => (
            <label className="color-field" key={key}>
              <span>{t(label)}</span>
              <span className="color-control">
                <input
                  type="color"
                  className="color-input"
                  data-testid={`${idPrefix}${testId}`}
                  value={look[key] || base[fallback]}
                  onChange={(event) => onChange({ [key]: event.target.value }, key)}
                />
                {look[key] ? (
                  <button
                    type="button"
                    className="color-reset"
                    onClick={() => onChange({ [key]: "" }, key)}
                  >
                    {t("settings.auto")}
                  </button>
                ) : null}
              </span>
            </label>
          ))}
        </div>
        <p className="field-hint">{t("settings.contrastHint")}</p>
      </details>

      <h3 className="settings-heading">{t("settings.stageBackground")}</h3>
      {blocked ? <p className="field-hint">{t("look.deviceMedia")}</p> : null}
      <div
        className={`background-preview ${dragging ? "is-dragging" : ""}`.trim()}
        data-testid={`${idPrefix}background-preview`}
        style={canvas ? { background: canvas } : undefined}
        onDragOver={(event) => {
          event.preventDefault();
          if (!blocked) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={drop}
      >
        {preview ? (
          <>
            {preview.video ? (
              <PreviewVideo url={preview.url} bytes={preview.bytes} />
            ) : (
              <img src={preview.url} alt={t("settings.backgroundPreview")} />
            )}
            <span
              className="background-preview-scrim"
              style={{ opacity: look.backgroundDim, background: canvas }}
              aria-hidden="true"
            />
          </>
        ) : sample ? null : (
          <span className="background-preview-empty">
            {blocked ? t("settings.noImage") : t("settings.dropMediaHere")}
          </span>
        )}
        {sample ? <Sample look={look} /> : null}
        {preview && !sample && !blocked ? (
          <span className="background-preview-hint">{t("settings.dropMediaHere")}</span>
        ) : null}
      </div>
      {blocked && !path ? null : (
        <div className="media-row">
          {blocked ? null : (
            <Button
              variant="secondary"
              icon="image"
              disabled={busy}
              aria-busy={busy}
              onClick={() => input.current?.click()}
            >
              {t("settings.upload")}
            </Button>
          )}
          {path ? (
            <Button variant="danger" icon="trash" disabled={busy} onClick={onRemove}>
              {t("settings.remove")}
            </Button>
          ) : null}
        </div>
      )}
      {blocked ? null : <p className="field-hint">{t("settings.videoHint")}</p>}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      {path ? (
        <label className="field">
          <span className="field-hint">
            {t("settings.dim", { percent: Math.round(look.backgroundDim * 100) })}
          </span>
          <input
            type="range"
            className="range"
            min="0.5"
            max="0.85"
            step="0.01"
            value={look.backgroundDim}
            onChange={(event) =>
              onChange({ backgroundDim: Number(event.target.value) }, "backgroundDim")
            }
            data-testid={`${idPrefix}background-dim`}
          />
        </label>
      ) : null}
      <p className="field-hint look-warning" role="status">
        {hardToRead ? t("look.readability") : ""}
      </p>
      <input
        ref={input}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,.bmp,.mp4,.webm"
        className="visually-hidden"
        data-testid={`${idPrefix}background-input`}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          void accept(file);
        }}
        tabIndex={-1}
        aria-hidden="true"
      />
    </>
  );
}

/** A file this import wrote, so a cancelled change can remove it again. */
export interface LookMedia {
  file: string;
  path: string;
  written: boolean;
}

export type AttachLookMedia = (
  write: (folder: string) => Promise<LookMedia>,
  look: (file: string) => QuizAppearance,
) => Promise<void>;

export interface AppLook {
  look: QuizAppearance;
  readBackground: () => Promise<Blob | null>;
}

const BUILT_IN: QuizAppearance = {
  themeMode: "dark",
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  panelOpacity: 0.96,
  background: "",
  backgroundDim: 0.6,
};

async function writeUpload(
  storage: StorageAdapter,
  folder: string,
  file: File,
): Promise<LookMedia> {
  if (file.type.startsWith("image/")) return importImage(storage, folder, file);
  // By content: a dropped video may arrive without a MIME type.
  if (!sniffVideo(new Uint8Array(await file.slice(0, 12).arrayBuffer()))) {
    throw new Error(t("err.pickBackground"));
  }
  return importVideo(storage, folder, file, undefined, BACKGROUND_VIDEO);
}

/** The editor's closed "Quiz look" disclosure. */
export function QuizLookEditor({
  draft,
  storage,
  folder,
  appLook,
  blocked,
  update,
  attach,
}: {
  draft: Quiz;
  storage: StorageAdapter;
  /** The draft's media folder id. */
  folder: string;
  appLook: AppLook | undefined;
  blocked: boolean;
  update: (next: Quiz, field?: string) => void;
  attach: AttachLookMedia;
}) {
  const [open, setOpen] = useState(false);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState("");
  const look = quizAppearance(draft);
  const path = look?.background ? `media/${makeId(folder)}/${look.background}` : "";

  const turnOn = async (): Promise<void> => {
    const source = appLook?.look ?? BUILT_IN;
    const colours = { ...source, background: "" };
    setError("");
    if (blocked || !source.background || !appLook) {
      update(withAppearance(draft, colours));
      return;
    }
    // Through attach, which drops a look that arrives after an edit or a quiz switch.
    const coloursOnly = () =>
      attach(
        async () => ({ file: "", path: "", written: false }),
        () => colours,
      );
    setCopying(true);
    try {
      const blob = await appLook.readBackground();
      if (!blob) {
        await coloursOnly();
        return;
      }
      await attach(
        async (target) => {
          const expected = `media/${makeId(target)}/${source.background}`;
          const existed = (await storage.readBytes(expected)) !== null;
          const file = await storeMediaCopy(
            storage,
            target,
            blob,
            source.background.split(".").pop() ?? "",
          );
          // Only the expected name is known to be new; anything else is left for the save to prune.
          const written = !existed && file === source.background;
          return { file, path: expected, written };
        },
        (file) => ({ ...source, background: file }),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("settings.backgroundFailed"));
      await coloursOnly();
    } finally {
      setCopying(false);
    }
  };

  return (
    <details
      className="card quiz-look"
      data-testid="quiz-look"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t("look.title")}</summary>
      {open ? (
        <div className="quiz-look-body">
          <Switch
            checked={Boolean(look)}
            onChange={(on) => {
              if (on) void turnOn();
              else update(withAppearance(draft, null));
            }}
            label={t("look.own")}
            {...(look ? {} : { hint: t("look.off") })}
            disabled={copying}
            testId="look-own"
          />
          {error ? (
            <p className="field-error" role="alert">
              {error}
            </p>
          ) : null}
          {look ? (
            <>
              <div className="field">
                <span className="field-label">{t("look.mode")}</span>
                <Segmented
                  value={look.themeMode}
                  options={[
                    { value: "dark", label: t("settings.themeDark") },
                    { value: "light", label: t("settings.themeLight") },
                  ]}
                  onChange={(themeMode) => update(withAppearance(draft, { ...look, themeMode }))}
                  label={t("look.mode")}
                  testId="look-mode"
                />
              </div>
              <AppearanceFields
                look={look}
                storage={storage}
                path={path}
                onChange={(patch, field) =>
                  update(withAppearance(draft, { ...look, ...patch }), `appearance:${field}`)
                }
                onFile={(file) =>
                  attach(
                    (target) => writeUpload(storage, target, file),
                    (name) => ({ ...look, background: name }),
                  )
                }
                onRemove={() => update(withAppearance(draft, { ...look, background: "" }))}
                blocked={blocked}
                sample
                idPrefix="look-"
              />
            </>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}

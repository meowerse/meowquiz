/**
 * Question videos. The host issues a `VideoCue` (one slot at a time); the host's muted mirror and
 * the player window run the same `<StageVideo>`, so both follow one command stream.
 */
import {
  createContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import type { VideoCue } from "../contracts/session";
import type { StorageAdapter } from "../contracts/storage";
import { readMediaBlob } from "../services/media";
import { t } from "../i18n";
import { Icon, type IconName } from "./icons";

export interface VideoStage {
  cue: VideoCue | null;
  /** The host's mirror is silent while a player window carries the sound. */
  muted: boolean;
  /** Whether "big screen" fills this window (player window, or a host without one). */
  showsBig: boolean;
  register: (slot: string, element: HTMLVideoElement | null) => void;
  ended: (slot: string) => void;
  /** `play()` was rejected. */
  failed: (slot: string, blocked: boolean) => void;
  /** Player window only: asks the host to close the big screen. */
  dismiss?: (slot: string) => void;
  /** Player window only: rendered inside the big screen, which covers everything else. */
  gate?: ReactNode;
}

export const VideoContext = createContext<VideoStage | null>(null);

function useMediaUrl(storage: StorageAdapter, quizId: string, file: string, load = true) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!load) return undefined;
    let active = true;
    let objectUrl: string | null = null;
    void readMediaBlob(storage, quizId, file)
      .then((blob) => {
        if (!active || !blob) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      setUrl(null);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [storage, quizId, file, load]);
  return url;
}

function RoundButton({
  name,
  label,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { name: IconName; label: string }) {
  return (
    <button type="button" className="icon-button" aria-label={label} title={label} {...rest}>
      <Icon name={name} size={20} />
    </button>
  );
}

/** Puts an element in the top layer while `open`; no gesture needed, unlike the Fullscreen API. */
function useTopLayer(open: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!open || !element) return undefined;
    element.setAttribute("popover", "manual");
    element.showPopover();
    return () => {
      element.hidePopover();
      element.removeAttribute("popover");
    };
  }, [open]);
  return ref;
}

export function StageVideo({
  file,
  slot,
  storage,
  quizId,
  stage,
}: {
  file: string;
  slot: string;
  storage: StorageAdapter;
  quizId: string;
  stage: VideoStage;
}) {
  const url = useMediaUrl(storage, quizId, file);
  const video = useRef<HTMLVideoElement>(null);
  const applied = useRef(-1);
  const mine = stage.cue?.slot === slot ? stage.cue : null;
  const big = Boolean(mine?.big && stage.showsBig);
  const wrapper = useTopLayer(big);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const mineRef = useRef(mine);
  mineRef.current = mine;

  useEffect(() => {
    stageRef.current.register(slot, video.current);
    return () => stageRef.current.register(slot, null);
  }, [slot, url]);

  useEffect(() => {
    const element = video.current;
    if (element) element.muted = stage.muted;
    if (element && mine) element.volume = mine.volume;
  }, [url, stage.muted, mine?.volume]);

  useEffect(() => {
    const element = video.current;
    const cue = mineRef.current;
    if (!element) {
      applied.current = -1;
      return;
    }
    if (!cue) {
      element.pause();
      return;
    }
    const command = applied.current !== cue.cue;
    if (command) {
      applied.current = cue.cue;
      element.currentTime = cue.time;
    }
    if (!cue.playing) {
      // Without a new command this is the host mirror's natural end: a window that lags behind
      // plays to its own end.
      if (command) element.pause();
      return;
    }
    element.play().catch((error: unknown) => {
      // AbortError: a pause or seek overtook this play; nothing is wrong.
      const name = error instanceof Error ? error.name : "";
      if (name !== "AbortError") stageRef.current.failed(slot, name === "NotAllowedError");
    });
  }, [url, slot, mine?.cue, mine?.playing]);

  useEffect(() => {
    if (!big || !stage.dismiss) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") stageRef.current.dismiss?.(slot);
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [big, slot, stage.dismiss]);

  return (
    <span
      ref={wrapper}
      className={`stage-video ${big ? "is-big" : ""} ${big && !stage.dismiss ? "has-dock" : ""}`}
      data-testid="stage-video"
      data-video-slot={slot}
      // An option's video sits inside its pick button: a click on the big screen must not pick.
      onClick={
        big
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
            }
          : undefined
      }
    >
      {url ? (
        <video
          ref={video}
          src={url}
          playsInline
          preload="auto"
          aria-label={t("video.label")}
          onEnded={() => stage.ended(slot)}
          onError={() => stage.failed(slot, false)}
        />
      ) : null}
      {big ? stage.gate : null}
      {big && stage.dismiss ? (
        <RoundButton
          name="minimize"
          label={t("video.exitBig")}
          onClick={() => stage.dismiss?.(slot)}
        />
      ) : null}
    </span>
  );
}

/** Editor preview: nothing is read into memory until the host asks for it. */
export function PreviewVideo({
  file,
  storage,
  quizId,
}: {
  file: string;
  storage: StorageAdapter;
  quizId: string;
}) {
  const [load, setLoad] = useState(false);
  const url = useMediaUrl(storage, quizId, file, load);
  return (
    <span className="stage-video">
      {url ? (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          aria-label={t("video.label")}
          onPlay={(event) => {
            for (const other of document.querySelectorAll("video")) {
              if (other !== event.currentTarget) other.pause();
            }
          }}
        />
      ) : (
        <button type="button" className="button button-ghost" onClick={() => setLoad(true)}>
          <Icon name="play" size={18} />
          <span>{t("editor.previewVideo")}</span>
        </button>
      )}
    </span>
  );
}

export interface HostVideo {
  stage: VideoStage;
  /** Live cue for the published view: carries the mirror's position for a late window. */
  live: () => VideoCue | null;
  cue: VideoCue | null;
  volume: number;
  problem: "blocked" | "failed" | "player-failed" | null;
  /** A report from the player window; ignored unless it is about the active slot. */
  report: (slot: string, event: "blocked" | "failed" | "dismiss") => void;
  element: (slot: string) => HTMLVideoElement | undefined;
  play: (slot: string) => void;
  pause: (slot: string) => void;
  restart: (slot: string) => void;
  seek: (slot: string, time: number) => void;
  select: (slot: string) => void;
  setBig: (slot: string, big: boolean) => void;
  setVolume: (volume: number) => void;
}

/** `key` names the question and its phase; any change (reveal, verdict, leave) stops everything. */
export function useHostVideo(key: string, viewerConnected: boolean): HostVideo {
  const [state, setState] = useState<{ key: string; cue: VideoCue } | null>(null);
  const [problem, setProblem] = useState<HostVideo["problem"]>(null);
  const [volume, setVolume] = useState(1);
  const elements = useRef(new Map<string, HTMLVideoElement>());
  const counter = useRef(0);

  useEffect(() => {
    setState(null);
    setProblem(null);
  }, [key]);

  const cue = useMemo(
    () => (state && state.key === key ? { ...state.cue, volume } : null),
    [state, key, volume],
  );
  const cueRef = useRef(cue);
  cueRef.current = cue;

  const element = (slot: string): HTMLVideoElement | undefined => elements.current.get(slot);
  const position = (slot: string): number => element(slot)?.currentTime ?? 0;

  /** A new command: `cue` advances, so every window re-seeks. */
  const command = (slot: string, playing: boolean, time: number): void => {
    counter.current += 1;
    const next = { slot, playing, time, cue: counter.current, volume };
    setState((current) => ({
      key,
      cue: { ...next, big: current?.key === key ? current.cue.big : false },
    }));
  };
  /** Changes that must not re-seek. */
  const amend = (slot: string, patch: Partial<VideoCue>): void =>
    setState((current) =>
      current && current.key === key && current.cue.slot === slot
        ? { key, cue: { ...current.cue, ...patch } }
        : current,
    );

  /** A failure stops every window, so it is a command, unlike a natural end. */
  const stop = (slot: string, reason: HostVideo["problem"]): void => {
    counter.current += 1;
    amend(slot, { playing: false, time: position(slot), cue: counter.current });
    setProblem(reason);
  };
  const setBig = (slot: string, big: boolean): void => {
    if (cue?.slot !== slot) command(slot, false, position(slot));
    setState((current) => (current ? { key, cue: { ...current.cue, big } } : current));
  };

  const stage: VideoStage = {
    cue,
    muted: viewerConnected,
    showsBig: !viewerConnected,
    register: (slot, node) => {
      if (node) elements.current.set(slot, node);
      else elements.current.delete(slot);
    },
    ended: (slot) => amend(slot, { playing: false }),
    failed: (slot) => {
      if (cueRef.current?.slot === slot) stop(slot, "failed");
    },
  };

  return {
    stage,
    cue,
    volume,
    problem,
    element,
    report: (slot, event) => {
      if (cueRef.current?.slot !== slot) return;
      if (event === "dismiss") setBig(slot, false);
      else stop(slot, event === "blocked" ? "blocked" : "player-failed");
    },
    live: () => {
      const current = cueRef.current;
      if (!current) return null;
      const time = elements.current.get(current.slot)?.currentTime;
      return { ...current, time: time ?? current.time };
    },
    play: (slot) => {
      setProblem(null);
      command(slot, true, element(slot)?.ended ? 0 : position(slot));
    },
    pause: (slot) => command(slot, false, position(slot)),
    restart: (slot) => {
      setProblem(null);
      command(slot, true, 0);
    },
    seek: (slot, time) => command(slot, cue?.slot === slot && cue.playing, time),
    select: (slot) => command(slot, false, position(slot)),
    setBig,
    setVolume,
  };
}

const clock = (seconds: number): string => {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** The host's one control strip, outside the option buttons so controls never nest in them. */
export function VideoBar({
  video,
  slots,
}: {
  video: HostVideo;
  slots: { slot: string; label: string }[];
}) {
  const { cue } = video;
  const active = slots.find((item) => item.slot === cue?.slot)?.slot ?? slots[0]?.slot ?? "";
  const playing = cue?.slot === active && cue.playing;
  const big = Boolean(cue?.big);
  const dock = useTopLayer(big && video.stage.showsBig);
  const [time, setTime] = useState({ at: 0, duration: 0 });
  const latest = useRef({ video, active, playing, big });
  latest.current = { video, active, playing, big };

  useEffect(() => {
    const read = (): void => {
      const node = latest.current.video.element(latest.current.active);
      const at = node?.currentTime ?? 0;
      const duration = node && Number.isFinite(node.duration) ? node.duration : 0;
      setTime((old) => (old.at === at && old.duration === duration ? old : { at, duration }));
    };
    read();
    const id = globalThis.setInterval(read, 200);
    return () => globalThis.clearInterval(id);
  }, [active]);

  useEffect(() => {
    // Capture, so Esc closes the big screen before the question screen sees it.
    const onKey = (event: KeyboardEvent): void => {
      const now = latest.current;
      const target = event.target as HTMLElement | null;
      if (!now.active || target?.closest("dialog")) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") {
        const slider = target?.closest(".video-bar input");
        if (!now.big && !slider) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (now.big) now.video.setBig(now.active, false);
        else (target as HTMLElement).blur();
        return;
      }
      if (event.repeat || target?.closest("input:not([type='range']), select, textarea")) return;
      if (event.code === "KeyK") {
        if (now.playing) now.video.pause(now.active);
        else now.video.play(now.active);
      } else if (event.code === "KeyJ") now.video.restart(now.active);
      else if (event.code === "KeyB") now.video.setBig(now.active, !now.big);
      else return;
      event.preventDefault();
    };
    globalThis.addEventListener("keydown", onKey, true);
    return () => globalThis.removeEventListener("keydown", onKey, true);
  }, []);

  if (!active) return null;
  return (
    <span ref={dock} className="video-bar" data-testid="video-bar">
      {slots.length > 1 ? (
        <span className="video-bar-slots" role="group" aria-label={t("video.label")}>
          {slots.map((item) => (
            <button
              key={item.slot}
              type="button"
              className={`video-chip ${item.slot === active ? "is-active" : ""}`}
              aria-pressed={item.slot === active}
              data-testid={`video-slot-${item.slot}`}
              onClick={() => video.select(item.slot)}
            >
              {item.label}
            </button>
          ))}
        </span>
      ) : null}
      <span className="video-bar-row" role="group" aria-label={t("video.controls")}>
        <RoundButton
          name={playing ? "pause" : "play"}
          label={playing ? t("video.pause") : t("video.play")}
          data-testid="video-play"
          onClick={() => (playing ? video.pause(active) : video.play(active))}
        />
        <RoundButton
          name="restart"
          label={t("video.restart")}
          data-testid="video-restart"
          onClick={() => video.restart(active)}
        />
        <span className="video-time tabular" data-testid="video-time">
          {clock(time.at)} / {clock(time.duration)}
        </span>
        <input
          type="range"
          className="video-seek"
          aria-label={t("video.seek")}
          aria-valuetext={clock(time.at)}
          data-testid="video-seek"
          min={0}
          disabled={!time.duration}
          max={time.duration || 1}
          step={0.1}
          value={Math.min(time.at, time.duration || 1)}
          onChange={(event) => {
            const at = Number(event.target.value);
            setTime((old) => ({ ...old, at }));
            video.seek(active, at);
          }}
        />
        <span className="video-volume">
          <Icon name="volume" size={18} />
          <input
            type="range"
            aria-label={t("video.volume")}
            data-testid="video-volume"
            min={0}
            max={1}
            step={0.05}
            value={video.volume}
            onChange={(event) => video.setVolume(Number(event.target.value))}
          />
        </span>
        <RoundButton
          name={big ? "minimize" : "maximize"}
          label={big ? t("video.exitBig") : t("video.big")}
          aria-pressed={big}
          data-testid="video-big"
          onClick={() => video.setBig(active, !big)}
        />
      </span>
      {video.problem ? (
        <span className="video-warning" role="alert" data-testid="video-warning">
          {t(
            video.problem === "blocked"
              ? "video.blocked"
              : video.problem === "failed"
                ? "video.failed"
                : "video.playerFailed",
          )}
        </span>
      ) : null}
    </span>
  );
}

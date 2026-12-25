import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { StorageAdapter } from "../contracts/storage";
import { applyBackgroundVars, readStageBlob } from "../services/backgrounds";
import { BACKGROUND_VIDEO } from "../services/media";

// One background video decodes at a time: the newest preview wins over the stage and older
// previews, and a question video holds them all.
const previews: object[] = [];
const watchers = new Set<() => void>();
let questionPlaying = false;
const changed = (): void => watchers.forEach((watch) => watch());

export function watchDecoder(watch: () => void): () => void {
  watchers.add(watch);
  return () => void watchers.delete(watch);
}
export function claimDecoder(owner: object): () => void {
  previews.push(owner);
  changed();
  return () => {
    previews.splice(previews.indexOf(owner), 1);
    changed();
  };
}
export const decoderOwner = (): object | undefined => previews[previews.length - 1];
export const isQuestionPlaying = (): boolean => questionPlaying;
export function setQuestionPlaying(playing: boolean): void {
  questionPlaying = playing;
  changed();
}

/** An imported video over the limits for new ones stays a still frame. */
export const tooHeavy = (video: HTMLVideoElement, bytes: number): boolean =>
  bytes > BACKGROUND_VIDEO.bytes ||
  Math.max(video.videoWidth, video.videoHeight) > BACKGROUND_VIDEO.edge;

/**
 * The wallpaper of a window: an image through `--bg-image`, a video as a silent looping element
 * behind the dimming layer. The file is read once per source; `dim` and `still` never reload it.
 */
export const StageBackground = memo(function StageBackground({
  storage,
  source,
  dim,
  still,
}: {
  storage: StorageAdapter;
  /** A `parseStageRef` value, "" = none. */
  source: string;
  dim: number;
  still: boolean;
}) {
  const [shown, setShown] = useState<{ video: HTMLVideoElement | null; bytes: number } | null>(
    null,
  );
  const held = useSyncExternalStore(watchDecoder, () => previews.length > 0);
  const dimNow = useRef(dim);
  dimNow.current = dim;

  useEffect(() => {
    let live = true;
    let url = "";
    let video: HTMLVideoElement | null = null;
    const release = (): void => {
      if (!video) return;
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
      video = null;
    };
    applyBackgroundVars(null, 0);
    if (source) {
      void readStageBlob(storage, source)
        .then((found) => {
          if (!live || !found) return;
          url = URL.createObjectURL(found.blob);
          if (!found.video) {
            applyBackgroundVars(url, dimNow.current);
            setShown({ video: null, bytes: 0 });
            return;
          }
          video = document.createElement("video");
          video.className = "stage-background";
          video.muted = true;
          video.loop = true;
          video.playsInline = true;
          video.preload = "auto";
          video.disablePictureInPicture = true;
          video.tabIndex = -1;
          video.setAttribute("aria-hidden", "true");
          // A broken file leaves the plain canvas, with no notice.
          video.addEventListener("error", () => {
            if (!live) return;
            release();
            applyBackgroundVars(null, 0);
            setShown(null);
          });
          video.src = url;
          document.body.append(video);
          // The panel plates read --bg-image; a video has none, but the layer still counts as on.
          document.documentElement.style.setProperty("--bg-image-opacity", "1");
          document.documentElement.style.setProperty("--bg-dim", String(dimNow.current));
          setShown({ video, bytes: found.blob.size });
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
      release();
      if (url) URL.revokeObjectURL(url);
      applyBackgroundVars(null, 0);
      setShown(null);
    };
  }, [storage, source]);

  useEffect(() => {
    document.documentElement.style.setProperty("--bg-dim", String(shown ? dim : 0));
  }, [shown, dim]);

  useEffect(() => {
    const video = shown?.video;
    if (!video) return undefined;
    const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
    const bytes = shown.bytes;
    const sync = (): void => {
      if (still || held || reduced.matches || document.hidden || tooHeavy(video, bytes)) {
        video.pause();
      }
      // A refused play() leaves the still frame.
      else void video.play().catch(() => undefined);
    };
    sync();
    video.addEventListener("loadedmetadata", sync);
    reduced.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      video.removeEventListener("loadedmetadata", sync);
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [shown, still, held]);

  return null;
});

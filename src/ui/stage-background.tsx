import { memo, useEffect, useState } from "react";
import type { StorageAdapter } from "../contracts/storage";
import { applyBackgroundVars, readStageBlob } from "../services/backgrounds";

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
  const [shown, setShown] = useState<{ video: HTMLVideoElement | null } | null>(null);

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
            applyBackgroundVars(url, 0);
            setShown({ video: null });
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
          setShown({ video });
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
    const sync = (): void => {
      if (still || reduced.matches || document.hidden) video.pause();
      // A refused play() leaves the still frame.
      else void video.play().catch(() => undefined);
    };
    sync();
    reduced.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [shown, still]);

  return null;
});

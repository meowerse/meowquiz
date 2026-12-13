import { isTauri } from "../../services/shell";

/**
 * Connected mode is one build on one origin: the BFF session (cookie) is the only identity, so
 * nothing about sign-in is configured here. During the preview phase the server gate is the
 * control; this file only decides whether the entry points are SHOWN.
 */

/** The rooms API is same origin on the web (the desktop app does not run connected mode yet). */
export const apiBase = (): string => "";

export function wsUrl(roomId: string): string {
  return `${location.origin.replace(/^http/, "ws")}/api/rooms/${encodeURIComponent(roomId)}/ws`;
}

const PREVIEW_KEY = "mq_preview";

/**
 * Preview phase: sign-in is hidden unless this browser visited `/?preview=1`. A convenience only
 * (anyone can set it); the allowlist on the server is the control. Captured at import time so the
 * query survives later navigation.
 */
function capturePreview(): boolean {
  try {
    if (new URLSearchParams(location.search).get("preview") === "1") {
      localStorage.setItem(PREVIEW_KEY, "1");
    }
    return localStorage.getItem(PREVIEW_KEY) === "1";
  } catch {
    return false;
  }
}
const previewSeen = capturePreview();

/** Host sign-in is a browser redirect: the desktop webview has no registered return URL. */
export function hostAvailable(): boolean {
  return !isTauri() && (__MQ_SYNTHETIC__ || import.meta.env.VITE_MQ_OPEN === "1" || previewSeen);
}

import { isTauri } from "../../services/shell";

/**
 * Connected mode is configured at build time. Without an OIDC client id (the owner registers it,
 * see docs/CONNECTED-OAUTH.md) the host UI says so and nothing touches the network.
 * `VITE_MQ_SYNTHETIC` is set only by the e2e build (`bun run build:connected`); a normal build
 * folds it to `false` and the synthetic sign-in code is removed (checked by grep on dist).
 */
const env = import.meta.env;

export const SYNTHETIC: boolean = env["VITE_MQ_SYNTHETIC"] === "1";

export const OIDC = {
  issuer: (env["VITE_MQ_OIDC_ISSUER"] as string | undefined) ?? "https://auth.alxnko.dev",
  clientId: (env["VITE_MQ_OIDC_CLIENT_ID"] as string | undefined) ?? "",
} as const;

/** Where the rooms API lives: same origin on the web, the public hostname from the desktop app. */
export const PUBLIC_ORIGIN = "https://quiz.alxnko.dev";

export function apiBase(): string {
  return isTauri() ? PUBLIC_ORIGIN : "";
}

export function wsUrl(roomId: string): string {
  const base = apiBase() || location.origin;
  return `${base.replace(/^http/, "ws")}/api/rooms/${encodeURIComponent(roomId)}/ws`;
}

/** Host sign-in is a browser redirect: the desktop webview has no registered return URL. */
export function hostAvailable(): boolean {
  return !isTauri() && (SYNTHETIC || OIDC.clientId !== "");
}

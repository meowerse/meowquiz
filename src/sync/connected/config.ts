import { isTauri } from "../../services/shell";

/**
 * Connected mode is configured at build time. Without an OIDC client id (the owner registers it,
 * see docs/CONNECTED-OAUTH.md) the host UI says so and nothing touches the network.
 */
const env = import.meta.env;

export const OIDC = {
  issuer: (env["VITE_MQ_OIDC_ISSUER"] as string | undefined) ?? "https://auth.alxnko.dev",
  clientId: (env["VITE_MQ_OIDC_CLIENT_ID"] as string | undefined) ?? "",
} as const;

/** The rooms API is same origin on the web (the desktop app does not run connected mode yet). */
export const apiBase = (): string => "";

export function wsUrl(roomId: string): string {
  return `${location.origin.replace(/^http/, "ws")}/api/rooms/${encodeURIComponent(roomId)}/ws`;
}

/** Host sign-in is a browser redirect: the desktop webview has no registered return URL. */
export function hostAvailable(): boolean {
  return !isTauri() && (__MQ_SYNTHETIC__ || OIDC.clientId !== "");
}

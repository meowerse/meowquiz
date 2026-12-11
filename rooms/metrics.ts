/**
 * Privacy-preserving operational metrics: one structured log line per event, a fixed event
 * name plus integer fields only. Never a room id, account id, IP, device id, code, label or
 * quiz text. Workers Logs / `wrangler tail` aggregate them by `m`.
 */
export type MetricName =
  | "room_created"
  | "room_closed"
  | "room_expired"
  | "room_full"
  | "rate_limited"
  | "origin_denied"
  | "owner_recovery"
  | "operator_self"
  | "auth_unavailable"
  | "cleanup_sockets"
  | "push_priv_failed"
  | "unpin_failed"
  | "lifecycle_room_failed";

export function metric(name: MetricName, fields: Record<string, number> = {}): void {
  // oxlint-disable-next-line no-console -- the only metrics sink; fields are integers by type
  console.log(JSON.stringify({ m: name, ...fields }));
}

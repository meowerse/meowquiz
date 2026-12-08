/**
 * Rewrites a server-clock instant into local time so the unchanged viewer can keep computing
 * `deadline - Date.now()`. Error is at most the one-way latency; a client clock that is minutes
 * off changes nothing (only the server-relative remainder is used).
 */
export function rebaseDeadline(
  deadline: number | null,
  serverNow: number,
  localNow: number,
): number | null {
  return deadline === null ? null : localNow + (deadline - serverNow);
}

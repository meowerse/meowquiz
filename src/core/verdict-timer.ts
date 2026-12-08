import type { VerdictInfo } from "../contracts/session";

/** Settings choices for the verdict auto-return, in seconds; 0 keeps the manual "Next". */
export const AUTO_RETURN_CHOICES = [0, 3, 5, 8, 10] as const;
export const DEFAULT_AUTO_RETURN = 5;

/** The delays a command may carry: 0 is "off" and is simply not sent. */
export function isArmingDelay(value: unknown): value is 3 | 5 | 8 | 10 {
  return value === 3 || value === 5 || value === 8 || value === 10;
}

/** A fresh verdict; `seconds` of 0 (or invalid) means no countdown. The caller's clock owns `now`. */
export function newVerdict(
  base: { correct: boolean; awarded: number; teamName: string },
  seconds: number,
  now: number,
): VerdictInfo {
  const armed = isArmingDelay(seconds);
  return {
    ...base,
    returnAt: armed ? now + seconds * 1000 : null,
    returnMs: armed ? seconds * 1000 : 0,
  };
}

/** Operator took over: the verdict stays until a manual "Next". */
export function holdVerdict(verdict: VerdictInfo): VerdictInfo {
  return { ...verdict, returnAt: null };
}

/** Milliseconds left on the countdown, or `null` when none is running. */
export function verdictRemainingMs(verdict: VerdictInfo, now: number): number | null {
  return verdict.returnAt === null ? null : Math.max(0, verdict.returnAt - now);
}

/** True once an armed countdown has run out; a held verdict is never due. */
export function verdictDue(verdict: VerdictInfo | null, now: number): boolean {
  return verdict !== null && verdict.returnAt !== null && now >= verdict.returnAt;
}

/** Capability a room server announces when it understands `award_points.autoReturn`. */
export const VERDICT_RETURN_FEATURE = "verdict_return";

/**
 * The `autoReturn` key for `award_points`, or nothing: never sent when the delay is off or when
 * the server did not announce the capability (an older strict server would refuse the key).
 */
export function autoReturnArg(
  seconds: number,
  features: readonly string[],
): { autoReturn: 3 | 5 | 8 | 10 } | Record<string, never> {
  return isArmingDelay(seconds) && features.includes(VERDICT_RETURN_FEATURE)
    ? { autoReturn: seconds }
    : {};
}

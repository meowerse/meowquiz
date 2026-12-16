import type { ChoiceQuestion } from "../contracts/quiz";

export function grade(question: ChoiceQuestion, response: unknown): boolean {
  return (
    typeof response === "number" &&
    Number.isInteger(response) &&
    response >= 0 &&
    response < question.options.length &&
    response === question.correctIndex
  );
}

export function speedPoints(base: number, elapsedMs: number, windowMs: number): number {
  if (!(windowMs > 0)) throw new RangeError("windowMs");
  return Math.round(base * (1 - 0.5 * Math.min(1, Math.max(0, elapsedMs / windowMs))));
}

export function elapsedTime(received: number, startsAt: number, rtt: number) {
  return Math.max(
    0,
    Math.round(
      received - startsAt - (Number.isFinite(rtt) ? Math.min(250, Math.max(0, rtt / 2)) : 0),
    ),
  );
}

/** qKey has a fixed width, so the two inputs have an unambiguous boundary. */
export async function shuffleOrder(seed: CryptoKey, qKey: string, pid: string, size: number) {
  const bytes = await crypto.subtle.sign("HMAC", seed, new TextEncoder().encode(qKey + pid));
  const digest = new DataView(bytes);
  const order = Array.from({ length: size }, (_, i) => i);
  for (let i = size - 1; i > 0; i--) {
    const j = digest.getUint32((i - 1) * 4) % (i + 1);
    const left = order[i],
      right = order[j];
    if (left === undefined || right === undefined) throw new RangeError("shuffle index");
    order[i] = right;
    order[j] = left;
  }
  return order;
}

import type { ChoiceQuestion, MultiChoiceQuestion } from "../contracts/quiz";

function optionIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length;
}

/** Exact-set comparison for multi-correct grading: order is irrelevant, duplicates are invalid. */
export function sameSet(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  if (values.size !== left.length) return false;
  if (new Set(right).size !== right.length) return false;
  return right.every((value) => values.has(value));
}

export function grade(question: ChoiceQuestion | MultiChoiceQuestion, response: unknown): boolean {
  if (question.type === "choice") {
    return optionIndex(response, question.options.length) && response === question.correctIndex;
  }
  if (!Array.isArray(response)) return false;
  const selected: number[] = [];
  const seen = new Set<number>();
  for (const item of response) {
    if (!optionIndex(item, question.options.length) || seen.has(item)) return false;
    seen.add(item);
    selected.push(item);
  }
  return sameSet(selected, question.correctIndexes);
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

import { z } from "zod";
import { hostCommandSchema, settingsSchema } from "../src/contracts/arena";
import { hasVideo, imageRefs } from "../src/core/rich-text";
import { parseQuiz, validateQuiz } from "../src/core/quiz";
import { createKeySchema, quizWireSchema } from "./protocol";

export const arenaCreateSchema = z.strictObject({
  createKey: createKeySchema,
  settings: settingsSchema,
  quiz: quizWireSchema.refine(
    (wire) =>
      wire.themes.every((t) =>
        t.questions.every((q) => q.type === "choice" || q.type === "multi"),
      ) &&
      !imageRefs(JSON.stringify(wire)).length &&
      !hasVideo(wire) &&
      !validateQuiz(parseQuiz(wire, "arena")).length,
  ),
});

export const arenaJoinBodySchema = z.strictObject({
  code: z.string().regex(/^[2-9A-HJ-NP-Z]{8}$/),
  /** Per-room admission idempotency key; a retry with the same key returns the same seat. */
  key: createKeySchema.optional(),
});

const snapshotIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const arenaHostSchema = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("cmd"),
    rev: z.int().nonnegative(),
    epoch: z.int().positive(),
    command: hostCommandSchema,
  }),
  z.strictObject({ t: z.literal("close") }),
  z.strictObject({
    t: z.literal("results_ack"),
    snapshotId: snapshotIdSchema,
    sha256: z.string().max(128),
  }),
  z.strictObject({ t: z.literal("results_discard"), snapshotId: snapshotIdSchema }),
]);

/** Worst case: a JSON string escapes a single code unit as six ASCII bytes. */
export function resultFrames(snapshotId: string, json: string, sha256: string) {
  const data: string[] = [];
  for (let i = 0; i < json.length; i += 10000) data.push(json.slice(i, i + 10000));
  return [
    JSON.stringify({
      t: "results_ready",
      snapshotId,
      sha256,
      bytes: new TextEncoder().encode(json).length,
      chunks: data.length,
    }),
    ...data.map((chunk, i) => JSON.stringify({ t: "results_chunk", snapshotId, i, data: chunk })),
  ];
}

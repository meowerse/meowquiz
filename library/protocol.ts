import { z } from "zod";
import { quizWireSchema } from "../rooms/protocol";

/** Wire contract of `/api/library/v1` (spec 2.4). `src/contracts/library.ts` mirrors it without zod. */
export const Uid = z.string().regex(/^q_[0-9a-f]{32}$/);
export const Hash = z.string().regex(/^[0-9a-f]{64}$/);
export const MediaName = z.string().regex(/^[0-9a-f]{24}\.(webp|png|jpg|jpeg)$/);

export const Head = z.strictObject({
  uid: Uid,
  rev: z.number().int().min(1),
  hash: Hash.nullable(),
  deleted: z.boolean(),
  bytes: z.number().int(),
  updatedAt: z.number().int(),
  seq: z.number().int(),
});

/** Schema >= 3: unknown types and keys must be stored verbatim, so only the frame is checked. */
const quizWireNewer = z.looseObject({
  schema: z.number().int().min(3),
  title: z.string(),
  version: z.string(),
  themes: z.array(
    z.looseObject({ name: z.string(), questions: z.array(z.record(z.string(), z.unknown())) }),
  ),
});

export const Commit = z.strictObject({
  baseRev: z.number().int().min(0),
  hash: Hash,
  doc: z.union([quizWireSchema, quizWireNewer]),
});
export const RestoreBody = z.strictObject({
  rev: z.number().int().min(1),
  baseRev: z.number().int().min(1),
});
export const MissingBody = z.strictObject({ names: z.array(MediaName).max(64) });

export const ERROR_CODES = [
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "SESSION_ENDED",
  "FORBIDDEN",
  "PREVIEW_ONLY",
  "ACCOUNT_GONE",
  "NOT_FOUND",
  "CONFLICT",
  "GEN_MISMATCH",
  "MEDIA_MISSING",
  "HASH_MISMATCH",
  "QUIZ_INVALID",
  "TOO_LARGE",
  "QUOTA",
  "RATE_LIMITED",
  "RETRY_LATER",
  "READ_ONLY",
  "INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const STATUS: Record<
  ErrorCode,
  400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 503
> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  SESSION_ENDED: 401,
  FORBIDDEN: 403,
  PREVIEW_ONLY: 403,
  ACCOUNT_GONE: 410,
  NOT_FOUND: 404,
  CONFLICT: 409,
  GEN_MISMATCH: 409,
  MEDIA_MISSING: 409,
  HASH_MISMATCH: 422,
  QUIZ_INVALID: 422,
  TOO_LARGE: 413,
  QUOTA: 403,
  RATE_LIMITED: 429,
  RETRY_LATER: 503,
  READ_ONLY: 503,
  INTERNAL: 500,
};

/** Product limits (spec 2.11, owner question 4). */
export const LIMITS = {
  quizzes: 200,
  docBytes: 256 * 1024,
  revisions: 10,
  accountDocBytes: 8 * 1024 * 1024,
  mediaBytes: 4 * 1024 * 1024,
  refsPerQuiz: 64,
  accountMediaBytes: 100 * 1024 * 1024,
  accountMediaCount: 2000,
  commitsPerDay: 1000,
  uploadsPerDay: 300,
  uploadBytesPerDay: 100 * 1024 * 1024,
  sessions: 20,
  page: 200,
  tombstoneMs: 90 * 86_400_000,
  gcAfterMs: 24 * 3_600_000,
} as const;

import { z } from "zod";
import { SERVER_NEW_CONTENT } from "../../src/contracts/quiz";
import { quizWireSchema } from "../../rooms/protocol";
import { Hash, MediaName, STATUS as LIB_STATUS, Uid, type ErrorCode } from "../protocol";

/** Wire contract of `/api/library/public/v1` (design 2026-12-10, section 4). */
export const Pid = z.string().regex(/^p_[0-9a-f]{32}$/);
export const CATEGORIES = [
  "general",
  "science",
  "history",
  "geography",
  "entertainment",
  "music",
  "sports",
  "language",
  "kids",
  "holidays",
  "nature",
  "other",
] as const;
export const Category = z.enum(CATEGORIES);
export const Language = z.string().regex(/^[a-z]{2}$/);
export const Visibility = z.enum(["public", "unlisted"]);
const Text = (max: number) => z.string().max(max);
export const Cursor = z.string().regex(/^[0-9]{1,15}\.p_[0-9a-f]{32}$/);

export const Meta = z.strictObject({
  title: Text(80),
  description: Text(500),
  category: Category,
  language: Language,
  visibility: Visibility,
  credit: Text(40).nullable(),
});
export const PublishBody = Meta.partial({ title: true, description: true, credit: true }).extend({
  uid: Uid,
  rev: z.number().int().min(1),
  hash: Hash,
  ack: z.literal(true),
});
export const VersionBody = z.strictObject({ rev: z.number().int().min(1), hash: Hash });
export const PatchBody = Meta.partial().extend({ metaVer: z.number().int().min(1) });
export const OpenBody = z.strictObject({ intent: z.enum(["play", "copy"]) });
export const REPORT_CATEGORIES = [
  "sexual_minors",
  "illegal",
  "copyright",
  "hate_harassment",
  "sexual",
  "personal_data",
  "spam",
  "other",
] as const;
export const ReportBody = z.strictObject({
  category: z.enum(REPORT_CATEGORIES),
  ver: z.number().int().min(1),
  detail: Text(1000),
});
export const REASONS = [
  ...REPORT_CATEGORIES.filter((c) => c !== "sexual_minors"),
  "csam",
  "reports_threshold",
] as const;
export const ReasonCode = z.enum(REASONS);
export const ModAction = z.strictObject({
  action: z.enum([
    "dismiss",
    "quarantine",
    "restore",
    "takedown",
    "reinstate",
    "hold",
    "release",
    "ban_publisher",
    "unban_publisher",
    "deny_content",
    "uphold",
  ]),
  reason: ReasonCode,
  note: Text(500).optional(),
  ref: Text(64).optional(),
});
export const AppealBody = z.strictObject({ text: Text(2000).min(1) });
export { quizWireSchema, MediaName };

export type PubCode =
  | ErrorCode
  | "PUBLICATION_GONE"
  | "MEDIA_NOT_ALLOWED"
  | "BANNED"
  | "FRESH_AUTH_REQUIRED";
export const PUB_STATUS: Record<PubCode, number> = {
  ...LIB_STATUS,
  PUBLICATION_GONE: 410,
  MEDIA_NOT_ALLOWED: 422,
  BANNED: 403,
  FRESH_AUTH_REQUIRED: 401,
};

/**
 * Server-side twin of the client's `NEW_CONTENT_DISTRIBUTION` (src/contracts/quiz.ts): while false, publish and
 * version refuse (422 QUIZ_INVALID) a quiz an older client cannot play (schema >= 3, an unsupported question, or a
 * choice question without exactly 4 options). The Worker is compiled separately from the web build, so the two
 * flags are flipped together in the release that follows the compatibility-guard deploy.
 */
export const PUBLIC_NEW_CONTENT: boolean = SERVER_NEW_CONTENT;

export const PUB_LIMITS = {
  publishesPerDay: 20,
  opensPerDay: 300,
  reportsPerDay: 20,
  livePublications: 50,
  docBytes: 256 * 1024,
  publisherDocBytes: 4 * 1024 * 1024,
  globalDocBytes: 100 * 1024 * 1024,
  globalMediaBytes: 2 * 1024 * 1024 * 1024,
  globalPublishesPerDay: 200,
  /** Global circuit breaker: counted opens per UTC day across all anonymous callers. */
  globalOpensPerDay: 20_000,
  pageMax: 48,
  pageDefault: 24,
  queryMax: 100,
  termsPerListing: 32,
  driverCap: 1000,
  appealWindowMs: 30 * 86_400_000,
  holdMs: 90 * 86_400_000,
  goneMs: 90 * 86_400_000,
  freshSeconds: 300,
  unpublishedKeepMs: 30 * 86_400_000,
  /** Weighted reports: a listing leaves public view (to `review`) only when the weight reaches this. */
  reviewWeight: 100,
  /** One reporter can move at most this many listings to review per rolling day (further reports weigh 0). */
  reviewMovesPerReporterDay: 3,
  /** Reports of at least this weight count toward that cap (spam/other never do). */
  heavyReportWeight: 25,
  /** Accounts younger than this (first library use) weigh at most `youngReporterWeightCap` per report. */
  reporterMinAgeMs: 86_400_000,
  youngReporterWeightCap: 25,
} as const;

/** Report weight by category (Addendum 7: weighted reports, no raw-count auto-hide). */
export const REPORT_WEIGHT: Record<(typeof REPORT_CATEGORIES)[number], number> = {
  sexual_minors: 100,
  illegal: 40,
  personal_data: 30,
  copyright: 25,
  hate_harassment: 20,
  sexual: 10,
  spam: 5,
  other: 5,
};

export const CONTACT = {
  content: "contact@alxnko.dev",
  privacy: "privacy@alxnko.dev",
} as const;
export { Uid, Hash };

import { contentHash } from "../core/content-hash";
import type { QuizWire } from "../contracts/quiz";
import { isReadOnly, parseQuiz, serializeQuiz, validateQuiz } from "../core/quiz";
import { refsFromQuiz } from "../core/rich-text";
import { REQUEST_TIMEOUT_MS } from "./library-api";

export const categories = [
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
export const reports = [
  "sexual_minors",
  "illegal",
  "copyright",
  "hate_harassment",
  "sexual",
  "personal_data",
  "spam",
  "other",
] as const;
export const reasons = [
  "csam",
  "reports_threshold",
  "illegal",
  "copyright",
  "hate_harassment",
  "sexual",
  "personal_data",
  "spam",
  "other",
] as const;
type Category = (typeof categories)[number];
type Report = (typeof reports)[number];
type Reason = (typeof reasons)[number];
type State = "pending" | "live" | "review" | "quarantined" | "removed" | "unpublished";
type Role = "user" | "moderator" | "admin";
export interface Source {
  uid: string;
  rev: number;
  hash: string;
  title: string;
}
export interface Card {
  pid: string;
  title: string;
  description: string;
  category: Category;
  language: string;
  credit: string | null;
  themeCount: number;
  questionCount: number;
  plays: number;
  copies: number;
  hasMedia: boolean;
  publishedAt: number;
}
export interface Preview extends Card {
  ver: number;
  visibility: "public" | "unlisted";
  updatedAt: number;
  themes: { name: string; questions: number }[];
}
export interface Mine extends Preview {
  state: State;
  srcUid: string;
  srcRev: number;
  metaVer: number;
  reason: Reason | null;
  appealed: boolean;
  purgeAfter: number | null;
}
export interface Opened {
  pid: string;
  ver: number;
  hash: string;
  doc: QuizWire;
  media: string[];
}
interface Account {
  role: Role;
  bannedUntil: number | null;
  usage: { publishesToday: number; reportsToday: number; live: number };
  limits: { publishesPerDay: number; reportsPerDay: number; live: number };
}
interface QueueItem {
  pid: string;
  title: string;
  state: State;
  reports: { category: Report; count: number }[];
  appealed: boolean;
  reportWeight: number;
  severity: number;
}
export interface ModCase {
  listing: Preview & { state: State; hold: boolean; reason: Reason | null };
  appeal: string | null;
  reports: {
    id: string;
    category: Report;
    detail: string;
    status: "open" | "dismissed" | "actioned";
  }[];
  versions: { ver: number }[];
  log: { action: string; reason: Reason; at: number; ref: string | null }[];
}
export interface Filters {
  q: string;
  category: string;
  language: string;
}
export interface Page {
  items: Card[];
  next: string | null;
}

export class PublicError extends Error {}
function path(pid: string, prefix = "/p/") {
  if (!/^p_[a-f0-9]{32}$/.test(pid)) throw new PublicError("NOT_FOUND");
  return prefix + pid;
}

async function request<T>(
  route: string,
  method = "GET",
  body?: unknown,
  anonymous = false,
): Promise<T> {
  const response = await fetch("/api/library/public/v1" + route, {
    method,
    credentials: anonymous ? "omit" : "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(method === "GET"
      ? {}
      : { headers: { "x-mq-csrf": "1", "Content-Type": "application/json" } }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // The allowlist gate returns a plain 404 before any handler runs. Only that
  // gate needs a session. An open-mode missing quiz is a JSON error, never retried.
  if (
    anonymous &&
    response.status === 404 &&
    (response.headers.get("content-type") ?? "text/plain").startsWith("text/plain") &&
    (await response.text()) === "Not found"
  )
    return request<T>(route, method, body, false);
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new PublicError(
      typeof data?.code === "string"
        ? data.code
        : response.status === 404
          ? "NOT_FOUND"
          : "NETWORK",
    );
  if (!data || typeof data !== "object") throw new PublicError("NETWORK");
  return data;
}

export async function openPublic(pid: string, intent: "play" | "copy"): Promise<Opened> {
  const result = await request<Opened>(path(pid) + "/open", "POST", { intent }, true);
  const quiz = parseQuiz(result.doc);
  if (
    result.pid !== pid ||
    !Number.isSafeInteger(result.ver) ||
    result.ver < 1 ||
    !Array.isArray(result.media) ||
    result.media.length ||
    refsFromQuiz(quiz).length ||
    isReadOnly(quiz) ||
    validateQuiz(quiz).length
  )
    throw new PublicError("QUIZ_INVALID");
  if ((await contentHash(result.doc)) !== result.hash) throw new PublicError("QUIZ_INVALID");
  return { ...result, doc: serializeQuiz(quiz) };
}
function listing(pid: string) {
  return path(pid, "/mine/");
}
function validCard(item: Card) {
  return (
    !!item &&
    /^p_[a-f0-9]{32}$/.test(item.pid) &&
    typeof item.title === "string" &&
    typeof item.description === "string" &&
    typeof item.language === "string" &&
    categories.includes(item.category) &&
    (item.credit === null || typeof item.credit === "string") &&
    [item.themeCount, item.questionCount, item.plays, item.copies].every(Number.isSafeInteger)
  );
}
function validPreview(item: Preview) {
  return (
    validCard(item) &&
    Number.isSafeInteger(item.ver) &&
    ["public", "unlisted"].includes(item.visibility) &&
    Array.isArray(item.themes) &&
    item.themes.every(
      (theme) => typeof theme?.name === "string" && Number.isSafeInteger(theme.questions),
    )
  );
}
export const publicApi = {
  async discover(filters: Filters, cursor?: string) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(filters)) if (value) params.set(name, value);
    if (cursor) params.set("cursor", cursor);
    const page = await request<Page>(
      (filters.q ? "/search?" : "/discover?") + params,
      "GET",
      undefined,
      true,
    );
    if (
      !Array.isArray(page.items) ||
      !page.items.every(validCard) ||
      (page.next !== null && typeof page.next !== "string")
    )
      throw new PublicError("NETWORK");
    return page;
  },
  async preview(pid: string) {
    const item = await request<Preview>(path(pid), "GET", undefined, true);
    if (item.pid !== pid || !validPreview(item)) throw new PublicError("NOT_FOUND");
    return item;
  },
  me: () => request<Account>("/me"),
  async mine() {
    const data = await request<{ items: Mine[] }>("/mine");
    if (!Array.isArray(data.items) || !data.items.every(validPreview))
      throw new PublicError("NETWORK");
    return data;
  },
  publish: (source: Source, fields: Record<string, string | null>) =>
    request<{ item: Mine }>("/mine", "POST", { ...source, ...fields, ack: true }),
  version: (pid: string, { rev, hash }: Source) =>
    request<{ item: Mine }>(listing(pid) + "/versions", "POST", { rev, hash }),
  patch: (item: Mine, fields: Record<string, string | null>) =>
    request(listing(item.pid), "PATCH", { ...fields, metaVer: item.metaVer }),
  withdraw: (pid: string) => request(listing(pid), "DELETE"),
  appeal: (pid: string, text: string) => request(listing(pid) + "/appeal", "POST", { text }),
  report: (item: Preview, category: string, detail: string) =>
    request(path(item.pid) + "/reports", "POST", { category, detail, ver: item.ver }),
  queue: () => request<{ items: QueueItem[] }>("/mod/queue"),
  caseView: (pid: string) => request<ModCase>("/mod" + path(pid)),
  doc: (pid: string, ver: number) =>
    request<{ doc: unknown }>("/mod" + path(pid) + "/doc?ver=" + ver),
  act: (pid: string, action: string, reason: string, ref: string) =>
    request("/mod" + path(pid) + "/action", "POST", { action, reason, ref }),
};

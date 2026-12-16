/** File-name ids, exactly like the Godot `SaveStore.make_id` sanitiser. */

import { cleanText } from "./text";
import { t } from "../i18n";

const FORBIDDEN = ["<", ">", ":", '"', "/", "\\", "|", "?", "*", "\n", "\r", "\t"];
export const MAX_ID_LENGTH = 80;
const RESERVED = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

function stripExtension(raw: string): string {
  return raw.toLowerCase().endsWith(".json") ? raw.slice(0, -5) : raw;
}

function reservedName(id: string): boolean {
  const base = id.split(".")[0]?.trim().toLowerCase() ?? "";
  return RESERVED.has(base);
}

/** Immutable local quiz IDs: 128 random bits, lowercase alphanumeric (URL- and file-safe). */
export const QUIZ_ID = /^q[0-9a-f]{32}$/;
/** Cloud library UIDs keep their existing `q_<32 hex>` protocol and are never local quiz IDs. */
export const CLOUD_QUIZ_ID = /^q_[0-9a-f]{32}$/;
/** Route refs are the immutable ID/cloud uid directly; legacy title-derived ids use a base36 hash. */
export const URL_SAFE_QUIZ_REF = /^[0-9A-Za-z_-]+$/;

export function isQuizId(id: string): boolean {
  return QUIZ_ID.test(id);
}

export function isCloudQuizId(id: string): boolean {
  return CLOUD_QUIZ_ID.test(id);
}

/** New immutable local quiz ID, independent of title, language and edits. */
export function newQuizId(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `q${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Legacy Godot/MeowQuiz filename sanitiser, kept for reading/migrating old saves. */
export function safeId(raw: string): string {
  let id = stripExtension(cleanText(raw));
  for (const forbidden of FORBIDDEN) id = id.split(forbidden).join(" ");
  id = id
    .split("..")
    .join("")
    .replace(/\s+/g, " ")
    .trimEnd()
    .replace(/[ .]+$/, "");
  if (id.length > MAX_ID_LENGTH) id = id.slice(0, MAX_ID_LENGTH).replace(/[ .]+$/, "");
  if (!id) return t("quiz.fallbackId");
  if (reservedName(id)) return `_${id}`;
  return id;
}

export function makeId(title: string): string {
  return safeId(title);
}

/** Opaque 32-bit FNV-1a base36 route ref used by legacy title-derived ids (bookmark compatibility only). */
export function legacyQuizRef(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function newSessionId(): string {
  const value: unknown = globalThis.crypto?.randomUUID?.();
  if (typeof value === "string") return value;
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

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

export function newSessionId(): string {
  const value: unknown = globalThis.crypto?.randomUUID?.();
  if (typeof value === "string") return value;
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

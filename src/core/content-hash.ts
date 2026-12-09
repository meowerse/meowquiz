import { parseQuiz, serializeQuizText } from "./quiz";

/** Canonical text of a quiz document: what rooms store as `quiz_text` and what `contentHash` covers. */
export function canonicalQuizText(raw: unknown): string {
  return serializeQuizText(parseQuiz(raw, "q"));
}

/** `sha256Hex(serializeQuizText(parseQuiz(doc)))`: the one content identity (spec F2). Never the raw bytes. */
export async function contentHash(raw: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalQuizText(raw)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

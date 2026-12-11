import { PUB_LIMITS } from "./protocol";

/** NFKC, lowercase, NFD, drop combining marks: folds ё->е and й->и. Never in SQL (SQLite lower() is ASCII-only). */
export const norm = (s: string): string =>
  s.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** Distinct tokens of 2..24 chars (longer ones are truncated), in order of appearance. */
export function tokens(s: string): string[] {
  const out: string[] = [];
  for (const m of norm(s).matchAll(/[\p{L}\p{N}]+/gu)) {
    const t = [...m[0]].slice(0, 24).join("");
    if ([...t].length >= 2 && !out.includes(t)) out.push(t);
  }
  return out;
}

/** At most 32 terms: title, then theme names, then description (category/credit/questions are not indexed). */
export function listingTerms(title: string, themeNames: string[], description: string): string[] {
  const out: string[] = [];
  for (const source of [title, themeNames.join(" "), description])
    for (const t of tokens(source))
      if (!out.includes(t) && out.length < PUB_LIMITS.termsPerListing) out.push(t);
  return out;
}

/** The first 4 distinct tokens of the query; empty means "this is Discover". */
export const queryTerms = (q: string): string[] => tokens(q).slice(0, 4);

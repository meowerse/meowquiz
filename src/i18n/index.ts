import { en, enPlural } from "./en";
import { ru, ruPlural, type MsgKey, type PluralForms, type PluralKey } from "./ru";

/**
 * Typed UI dictionary. Russian (`ru.ts`) is the source; `en.ts` is forced to the
 * same key set by the type system. Quiz content is never translated.
 * Both dictionaries are bundled so the offline precache holds both languages.
 */
export type Language = "ru" | "en";
export type LanguagePref = "auto" | Language;
export type { MsgKey, PluralKey };
export type Params = Record<string, string | number>;

const DICT: Record<Language, Record<MsgKey, string>> = { ru, en };
const PLURALS = { ru: ruPlural, en: enPlural };
const PREF_KEY = "meowquiz:language-pref";

export function isLanguagePref(value: unknown): value is LanguagePref {
  return value === "auto" || value === "ru" || value === "en";
}

/** First browser language decides: Russian -> ru, anything else (or nothing) -> en. */
export function detectLanguage(languages: readonly string[] | undefined): Language {
  const first = (languages?.[0] ?? "").toLowerCase();
  return first === "ru" || first.startsWith("ru-") ? "ru" : "en";
}

function systemLanguage(): Language {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  return detectLanguage(
    nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : [],
  );
}

function storedPref(): LanguagePref {
  try {
    const raw = globalThis.localStorage?.getItem(PREF_KEY);
    return isLanguagePref(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

let pref: LanguagePref = storedPref();
/** Set by the projector so it follows the host; null means "resolve from pref". */
let forced: Language | null = null;
let current: Language = pref === "auto" ? systemLanguage() : pref;
const listeners = new Set<() => void>();

function apply(next: Language): void {
  const changed = next !== current;
  current = next;
  const doc = (globalThis as { document?: Document }).document;
  if (doc) {
    doc.documentElement.lang = next;
    doc.title = DICT[next]["app.title"];
  }
  if (changed) for (const listener of listeners) listener();
}

export function getLanguage(): Language {
  return current;
}

export function getLanguagePref(): LanguagePref {
  return pref;
}

/** Operator: apply and mirror the saved preference so the next start paints right. */
export function setLanguagePref(next: LanguagePref): void {
  pref = next;
  try {
    globalThis.localStorage?.setItem(PREF_KEY, next);
  } catch {
    // Private mode can reject writes; the in-memory language still applies.
  }
  apply(forced ?? (next === "auto" ? systemLanguage() : next));
}

/** Projector: follow the host's resolved language without touching the saved preference. */
export function followLanguage(next: Language | null): void {
  forced = next;
  apply(next ?? (pref === "auto" ? systemLanguage() : pref));
}

/** Applies the document attributes once at startup (before the first render). */
export function initLanguage(): void {
  apply(current);
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function fill(template: string, params?: Params): string {
  return params
    ? template.replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole))
    : template;
}

export function t(key: MsgKey, params?: Params): string {
  return fill(DICT[current][key], params);
}

const rules = new Map<Language, Intl.PluralRules>();

/** Count-dependent message: Intl.PluralRules picks the form (ru: one/few/many, en: one/other). */
export function tn(key: PluralKey, count: number, params?: Params): string {
  let rule = rules.get(current);
  if (!rule) rules.set(current, (rule = new Intl.PluralRules(current)));
  const forms: PluralForms = PLURALS[current][key];
  const form = forms[rule.select(count)] ?? forms.other ?? forms.many ?? "";
  return fill(form, { n: fmtNumber(count), ...params });
}

export function fmtNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(current, options).format(value);
}

export function fmtDate(value: Date | number, options?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(current, options).format(value);
}

export const LANGUAGES = ["ru", "en"] as const satisfies readonly Language[];
export const dictionaries = DICT;
export const pluralTables = PLURALS;

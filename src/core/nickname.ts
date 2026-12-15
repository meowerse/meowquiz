import type { NameReason } from "../contracts/arena";
import { allowedWords, blockedRoots, generatedWords, reservedNames } from "./nickname-data";
const fold = new Map(
  Array.from(
    "\u0430\u0451\u0432\u0435\u043a\u043c\u043d\u043e\u0440\u0441\u0442\u0443\u0445\u0456013457",
    (ch, i) => [ch, "aebekmhopctyxioleast".charAt(i)],
  ),
);
export function skeleton(name: string) {
  return Array.from(
    name
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[ _.'-]/g, ""),
    (ch) => fold.get(ch) ?? ch,
  ).join("");
}
type NameResult = { nick: string } | { reason: NameReason };
export function validateNickname(raw: string, teams: readonly string[] = []): NameResult {
  if (typeof raw !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw))
    return { reason: "charset" };
  const nick = raw.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (
    !/^[A-Za-z0-9 _.'\-\u0400-\u04ff]*$/u.test(nick) ||
    Array.from(nick).some((c) => c >= "\u0400" && !/\p{L}/u.test(c))
  )
    return { reason: "charset" };
  if (nick.length < 2 || nick.length > 20 || !/\p{L}/u.test(nick)) return { reason: "length" };
  const key = skeleton(nick);
  if (
    [...reservedNames, ...teams].some((n) => {
      const prefix = skeleton(n);
      return prefix && key.startsWith(prefix);
    })
  )
    return { reason: "reserved" };
  if (!allowedWords.has(key) && blockedRoots.some((root) => key.includes(root)))
    return { reason: "blocked" };
  if (nick.split(" ").some((word) => /[a-z]/i.test(word) && /[\u0400-\u04ff]/u.test(word)))
    return { reason: "mixed_script" };
  return { nick };
}
export function assignNickname(
  raw: string,
  taken: readonly string[],
  teams: readonly string[] = [],
): NameResult {
  const result = validateNickname(raw, teams);
  if ("reason" in result) return result;
  const used = new Set(taken.map(skeleton));
  let nick = result.nick;
  for (let i = 2; used.has(skeleton(nick)); i++) {
    const suffix = " " + i;
    nick = result.nick.slice(0, 20 - suffix.length).trimEnd() + suffix;
    const checked = validateNickname(nick, teams);
    if ("reason" in checked) return checked;
  }
  return { nick };
}
export function generatedName(language: "ru" | "en", position: number) {
  const [adjectives, animals] = generatedWords[language];
  return [
    adjectives[position % adjectives.length],
    animals[Math.floor(position / adjectives.length) % animals.length],
    position + 1,
  ].join(" ");
}

/** Pure editor transforms, unit-tested without React. */

export function moveItem<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return items;
  const copy = [...items];
  const [item] = copy.splice(index, 1);
  if (item === undefined) return items;
  copy.splice(target, 0, item);
  return copy;
}

export function removeAt<T>(items: T[], index: number): T[] {
  if (index < 0 || index >= items.length) return items;
  return items.filter((_, current) => current !== index);
}

export function clampCorrectIndex(correctIndex: number, optionCount: number): number {
  if (optionCount <= 0) return 0;
  return Math.min(Math.max(correctIndex, 0), optionCount - 1);
}

/** Replacing a list of options keeps `correctIndex` on the same answer. */
export function replaceOption(options: string[], index: number, value: string): string[] {
  if (index < 0 || index >= options.length) return options;
  return options.map((option, current) => (current === index ? value : option));
}

/**
 * Inserts an inline token at the caret (or replaces the selection), keeping one
 * separating space so literal words never glue to image markup.
 */
export function insertTokenAt(value: string, token: string, start?: number, end?: number): string {
  const from = Math.min(Math.max(start ?? value.length, 0), value.length);
  const to = Math.min(Math.max(end ?? from, from), value.length);
  const before = value.slice(0, from);
  const after = value.slice(to);
  const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trail = after.length > 0 && !/^\s/.test(after) ? " " : "";
  return `${before}${lead}${token}${trail}${after}`;
}

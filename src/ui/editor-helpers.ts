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

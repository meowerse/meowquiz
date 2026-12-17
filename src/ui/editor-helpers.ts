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

export interface OptionSet {
  options: string[];
  correctIndex: number;
}

/**
 * Removing the correct option leaves NO correct answer (-1): never silently promote another one.
 * Removing an earlier option shifts the correct index down with its item.
 */
export function removeOptionAt(set: OptionSet, index: number): OptionSet {
  if (index < 0 || index >= set.options.length) return set;
  const { correctIndex } = set;
  return {
    options: removeAt(set.options, index),
    correctIndex:
      index === correctIndex ? -1 : index < correctIndex ? correctIndex - 1 : correctIndex,
  };
}

/** The correct index follows its item. */
export function moveOption(set: OptionSet, index: number, delta: number): OptionSet {
  const options = moveItem(set.options, index, delta);
  if (options === set.options) return set;
  const target = index + delta;
  const { correctIndex } = set;
  return {
    options,
    correctIndex:
      correctIndex === index
        ? target
        : delta > 0 && correctIndex > index && correctIndex <= target
          ? correctIndex - 1
          : delta < 0 && correctIndex < index && correctIndex >= target
            ? correctIndex + 1
            : correctIndex,
  };
}

/** Appending never moves an existing option, so the correct index is unchanged. */
export function addOption(set: OptionSet, max: number): OptionSet {
  return set.options.length >= max ? set : { ...set, options: [...set.options, ""] };
}

/**
 * Fisher-Yates over the stored order, once. `rand(n)` returns an integer in [0, n).
 * `permutation[newIndex]` is the ORIGINAL index of the option now stored there: grading follows
 * option identity through the mapping, never the position.
 */
export function shuffleOptionsOnce(
  set: OptionSet,
  rand: (n: number) => number,
): OptionSet & { permutation: number[] } {
  const order = set.options.map((_, index) => index);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = rand(i + 1);
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return {
    options: order.map((from) => set.options[from] as string),
    correctIndex: order.indexOf(set.correctIndex),
    permutation: order,
  };
}

/** Uniform integer in [0, n) from the platform CSPRNG (rejection sampling, no modulo bias). */
export function cryptoInt(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf);
  while ((buf[0] as number) >= limit);
  return (buf[0] as number) % n;
}

export interface MultiOptionSet {
  options: string[];
  correctIndexes: number[];
}

/** Multi-correct: removing an option drops it from the correct set and shifts later indexes down. */
export function removeOptionAtMulti(set: MultiOptionSet, index: number): MultiOptionSet {
  if (index < 0 || index >= set.options.length) return set;
  return {
    options: removeAt(set.options, index),
    correctIndexes: set.correctIndexes
      .filter((item) => item !== index)
      .map((item) => (item > index ? item - 1 : item))
      .toSorted((a, b) => a - b),
  };
}

/** Multi-correct: the correct set follows its items through a reorder. */
export function moveOptionMulti(set: MultiOptionSet, index: number, delta: number): MultiOptionSet {
  const options = moveItem(set.options, index, delta);
  if (options === set.options) return set;
  const target = index + delta;
  const moved = (item: number): number => {
    if (item === index) return target;
    if (delta > 0 && item > index && item <= target) return item - 1;
    if (delta < 0 && item < index && item >= target) return item + 1;
    return item;
  };
  return {
    options,
    correctIndexes: set.correctIndexes.map(moved).toSorted((a, b) => a - b),
  };
}

export function addOptionMulti(set: MultiOptionSet, max: number): MultiOptionSet {
  return set.options.length >= max ? set : { ...set, options: [...set.options, ""] };
}

export function toggleCorrectIndex(correctIndexes: number[], optionIndex: number): number[] {
  return correctIndexes.includes(optionIndex)
    ? correctIndexes.filter((item) => item !== optionIndex)
    : [...correctIndexes, optionIndex].toSorted((a, b) => a - b);
}

/** Fisher-Yates over options, keeping every correct item and returning the permutation. */
export function shuffleOptionsOnceMulti(
  set: MultiOptionSet,
  rand: (n: number) => number,
): MultiOptionSet & { permutation: number[] } {
  const order = set.options.map((_, index) => index);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = rand(i + 1);
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return {
    options: order.map((from) => set.options[from] as string),
    correctIndexes: set.correctIndexes
      .map((index) => order.indexOf(index))
      .toSorted((a, b) => a - b),
    permutation: order,
  };
}

/**
 * A view transition applies its update later (after the old frame is captured). If a newer view
 * was requested meanwhile, the older callback must do nothing: the newest request always wins.
 */
export function latestWins<T>(apply: (value: T) => void): {
  request: (value: T, run: (adopt: () => void) => void) => void;
} {
  let latest: { value: T } | null = null;
  return {
    request(value, run) {
      const mine = { value };
      latest = mine;
      run(() => {
        if (latest === mine) apply(value);
      });
    },
  };
}

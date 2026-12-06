# Ponytail ruleset (adopted)

Source: https://github.com/DietrichGebert/ponytail (MIT). The idea: build like the
laziest senior dev in the room — the best code is the code you never wrote. Lazy
about the solution, never about reading.

## The ladder

Before writing anything, understand the problem and the code it touches. Then
stop at the first rung that holds:

1. Does this need to exist at all? (YAGNI)
2. Is it already in this repo? Reuse it.
3. Does the standard library do it?
4. Does the browser or Tauri provide it natively? (`BroadcastChannel`, `Intl`,
   `createImageBitmap`, `OffscreenCanvas`, `File System Access`, `crypto.subtle`)
5. Is it already an installed dependency? (React, `fflate` when bundles land)
6. Can it be one line?
7. Only then: the minimum that works, plus one small test if it has logic.

## Never cut

Validation at trust boundaries, data-loss handling, security, accessibility,
keyboard support, or error recovery. The savings come from not building what is
already there, not from skipping correctness.

## In practice for this repo

- No dependency is added before the slice that needs it, and a dependency that
  the platform already covers is rejected. Wave 0 ships React + build tooling
  only; `fflate`, `zustand` and icons are added when their slice lands.
- Prefer one small module over a framework: the sync layer is
  `BroadcastChannel` + a message type, not a state library with a plugin.
- CSS custom properties handle theming; no runtime style engine.
- A branch, loop, parser, money or security path leaves a small test behind.
- Any deliberate shortcut is marked `// shortcut: <why, when to revisit>` so it
  can be harvested later instead of forgotten.

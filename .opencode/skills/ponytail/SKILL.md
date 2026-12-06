---
name: ponytail
description: Use before writing any code in meowquiz. Forces reuse-first, minimal-code decisions (existing code, stdlib, browser/Tauri native, existing deps) while never cutting validation, security, accessibility or data-loss handling. Use when adding a feature, fixing a bug, or reviewing a change.
---

# Ponytail ladder (mandatory in this repo)

Source of truth: `docs/PONYTAIL.md` (adopted from DietrichGebert/ponytail, MIT).

Understand the code the change touches and trace the real flow **before** choosing
a solution. Then stop at the first rung that holds:

1. Does this need to exist at all?
2. Is it already in this repo? Reuse it.
3. Does the standard library do it?
4. Does the browser or Tauri provide it natively? (`BroadcastChannel`, `Intl`,
   `createImageBitmap`, `OffscreenCanvas`, `crypto.subtle`, File System Access)
5. Is it already an installed dependency?
6. Can it be one line?
7. Only then: the minimum that works, plus one small test if it has logic.

## Never cut

Trust-boundary validation, data-loss handling, security, accessibility, keyboard
support, error recovery. Small comes from not rebuilding what exists, not from
skipping correctness.

## Output rules

- No dependency before the slice that needs it; if the platform covers it, do not
  add a package.
- Any deliberate shortcut gets `// shortcut: <why, when to revisit>`.
- Report what you skipped and why.

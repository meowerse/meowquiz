# A simpler launch screen

Use one centered column. Retain the cat wordmark and offline status opposite the utility actions. Lead with a single soft quiz selector containing a mint layers glyph, title, metadata and chevron. Keep the teams row, Start and Editor together. Place the optional account action below. Keep cloud and device storage behavior intact.

- Builder A owns src/ui/screens/menu.tsx and src/ui/icons.tsx. Read menu, icons, components, library-panel and base.css. Verify scoped vp check.
- Builder B owns e2e-library/launch-layout.spec.ts. Read helpers, modals, menu, library-panel and library Playwright config. Check both languages and themes, signed out, responsive layouts and keyboard access.
- Integration owns base.css and library.css. Reduce repeated outlines on shared controls and surfaces. Retain focus, forced colors, custom background readability and 44px targets. Verify the full gate and review before release.

## Verification

At 33d407a, independent review led to scrollable editor actions in short windows and wrapping language controls on narrow phones. Firefox and WebKit passed picker hit testing, launch layout and editor checks in English and Russian at five viewport sizes. Rust tests passed (8), and the benchmark completed.

The first gate was interrupted during Chromium. The restart completed check, unit tests and build, then encountered the previous server occupying port 4173. After confirming its checkout and stopping it, the four remaining gate commands passed in order. The eight mode-specific skips ran in the text-only suite. Four optional connected screenshots were skipped.

```text
 918 pass
 0 fail
Ran 918 tests across 78 files. [73.27s]
no-synthetic guard (offline): dist/ is clean
  205 passed (2.9m)
  8 skipped
  14 passed (1.1m)
  8 passed (1.1m)
  4 skipped
  25 passed (1.9m)
no-synthetic guard (production): dist/ is clean
```

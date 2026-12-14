# MeowQuiz surfaces

Use soft tonal groups, unboxed typography, mint emphasis and visible keyboard focus. Preserve custom palettes, contrast, localization, 44px actions, projection and privacy.

- Game builder owns src/styles/play.css and board, question, results, verdict screen markup. Read those screens and base.css. Redesign board, scores, stage and results for host and viewer, including dense layouts.
- Editor builder owns src/styles/author.css and editor.tsx. Read editor, base.css, components, dictionaries. Simplify authoring and sidebar across RU/EN without broken labels.
- Setup builder owns src/styles/preferences.css and settings.tsx and team-setup.tsx. Read both screens, components, base.css, icons. Compact count control, coherent typography and accessible settings.
- Integration owns shared base.css, library.css and e2e-library/surfaces.spec.ts. Check responsive controls, remote, connected, dialogs and library. Run focused viewport checks, independent review and gate.

Each builder runs scoped vp check and a local layout smoke where possible. Keep markup semantics and storage behavior.

## Verification at 32816a6

Independent review caught clipped narrow headings and a collapsed settings pane in landscape at 140% scale. Both now have regression coverage. The first gate had eight mobile failures from Russian accessible names and radio touch sizing. The isolated test build also lacked its generated service worker. After restoring matching verbs and native mobile target sizes the complete gate passed. The eight mode-specific skips ran separately in text-only mode. Four optional connected screenshot tasks were skipped.

Chromium, Firefox and WebKit completed the two-language layout walk through settings, editor, teams, board and question. Benchmark completed. Physical Android and Safari acceptance remain open.

```text
 918 pass
 0 fail
Ran 918 tests across 78 files. [64.13s]
no-synthetic guard (offline): dist/ is clean
  205 passed (2.3m)
  8 skipped
  20 passed (1.3m)
  8 passed (1.1m)
  4 skipped
  25 passed (1.8m)
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
no-synthetic guard (production): dist/ is clean
```

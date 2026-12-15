# Picker, focus and safe editing

- Picker builder owns src/ui/picker.tsx, src/styles/picker.css and selector calls in menu, settings and remote screens. Read these screens, components, launch-layout.spec. A shared styled list, optgroups, keyboard, native semantics, focus return, restricted heights, no changes to storage or global shortcuts. Test with scoped vp check and integrated browser coverage.
- Editor builder owns editor.tsx, editor history helper and localized editor keys in en.ts and ru.ts. Read editor, library, editor-drafts, components and navigation. Save explicitly only. Keep the recovery journal distinct. Undo, redo and discard with clear baseline boundaries. Offer an unmodified demo as a new draft regardless of existing title. Never overwrite without user intent. Scoped vp and history tests.
- Journey builder owns editor-related tests in e2e and e2e-library, excluding picker and launch tests. Read navigation, persistence, surfaces, editor and fixtures. Exercise manual saving, undo, discard, recovery, demo copies, and adapt old implicit-save expectations. Keep all other assertions.
- Integration owns shared styles and picker tests. Use semantic spacing/radius tokens, distinguish keyboard focus from click, preserve contrast and targets, minimize movement. Independent review and full gate before release.

## Verification at 5697a46

Review found a dismissed recovery slot could be overwritten, a failed switch could detach the wrong cloud handle, QWERTZ could redo instead of undo, and scrollable messages let taps pass through. The fixes pause editing until recovery is resolved, validate the active handle on writes, keep the old handle through validation, clear owned journals on confirmed changes, prioritize logical keys and allow scrolling inside notices.

The English and Russian layout walk passed on Chromium, WebKit and Firefox. Firefox keeps the platform list. Physical phone and Safari checks remain outstanding. The benchmark completed. The first typecheck caught a missing translation helper in the sync service. The UI now localizes the error. The complete gate passed after correction. All nine mode-specific skips ran in text-only mode. Four optional connected screenshots were skipped.

```text
 921 pass
 0 fail
Ran 921 tests across 79 files. [59.91s]
no-synthetic guard (offline): dist/ is clean
  210 passed (2.3m)
  9 skipped
  21 passed (1.3m)
  9 passed (1.2m)
  4 skipped
  25 passed (1.8m)
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
no-synthetic guard (production): dist/ is clean
```

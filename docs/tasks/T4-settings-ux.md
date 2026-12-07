# T4 — Settings UX and portable backup

**Status:** shipped in 0.3.

## Owned files

- `src/ui/screens/menu.tsx`
- `src/services/backup.ts` (+ test)
- `src/services/shell.ts` (`listMonitors`, viewer toggles)
- `src/styles/base.css` (settings sheet)

## Delivered

- Sections: Внешний вид (segmented theme, motion switch, colour pickers),
  Экран зрителей (status, open/close, monitor picker, fullscreen switch),
  Фон сцены (16:9 preview with the real scrim, upload/remove, dim), Данные
  (portable backup export/restore, native data folder + path), Горячие клавиши.
- Real `role="switch"` controls and a segmented theme control; no raw radio
  rows or unchecked browser checkboxes.
- `Папка данных` is native-only; the web build shows the backup path instead.
- `.mquiz` full backup: every quiz, media, wallpaper, `settings.json` and
  `session.json`; restore validates every path and merges without deleting.

## Acceptance

- Unit `backup.test.ts`: round trip, merge semantics, foreign file, traversal and
  wrong-manifest rejection.
- E2E `portable.spec.ts`: download → restore in a fresh browser context restores
  the light theme and the quiz; a broken zip is rejected and leaves the library
  usable.
- E2E `settings.spec.ts`: switch persistence, segmented theme swatches, reset,
  and a 960×540 dialog fit check with native-only controls hidden on web.

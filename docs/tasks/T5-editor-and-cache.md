# T5 — Editor polish and media cache

**Status:** shipped in 0.3.

## Owned files

- `src/ui/screens/editor.tsx`, `src/ui/icons.tsx`
- `src/services/media.ts`, `src/services/library.ts`
- `src/styles/base.css` (editor preview)

## Delivered

- Live `RichText` preview for prompt, answer **and every choice option**.
- Correct `chevronUp` / `chevronDown` icons for question reorder (themes keep
  their horizontal left/right order).
- `Ctrl+S` / `Cmd+S` saves the draft without leaving the editor.
- Media blob cache invalidation on quiz save and delete, so literal (non-hash)
  file names cannot serve stale bytes after a delete/re-import in one session.

## Acceptance

- Unit: cache reuse and adapter isolation (`media.test.ts`).
- E2E `media.spec.ts`: caret insertion, option image preview, lightbox.
- `bun run check` covers formatting, lint, colours and disables.

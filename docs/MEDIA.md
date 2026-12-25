# Inline Media, Backgrounds & `.justquiz` Bundles

All media I/O and `.justquiz` archive operations are owned by `SaveStore` (`Saves` autoload) via two plain helper classes:

- `MediaStore` (`src/services/media_store.gd`) — quiz inline images, user background images, and the texture LRU cache.
- `QuizBundle` (`src/services/quiz_bundle.gd`) — single-quiz `.justquiz` ZIP export and import.

UI screens never access `FileAccess` or `DirAccess` directly; they call `Saves.*` methods and receive `Texture2D` or `OperationResult` values.

## Storage Layout

Under the active `Saves.storage_root` (portable `data/` by default, or `user://justgame_data` on read-only fallback):

```text
<storage_root>/
├── quizzes/<quiz_id>.json           # Compact schema-2 quiz JSON
├── media/<quiz_id>/<hash>.webp      # Content-addressed quiz inline images (or .png fallback)
├── backgrounds/<hash>.webp          # Content-addressed user background images
├── settings.json                    # Compact 16-key preferences JSON
├── session-quiz/<revision>.json     # Immutable quiz snapshots referenced by session checkpoints
└── session.json                     # Compact active-session checkpoint (no quiz copy)
```

## Inline Rich-Text References

MeowQuiz stores working quizzes as schema-2 JSON plus a `media/<quiz-id>/` folder, so saves stay small, atomic and Godot-compatible. A `.justquiz` file is the self-contained export: it bundles that JSON with every image referenced by the prompt, answer or options. The editor can export and re-import the archive on both web and desktop.

Questions (`text`, `answer`, and `options[*]`) remain plain strings inside schema-2 JSON. Inline images use the `RichText` token grammar (`src/core/rich_text.gd`):

- `[[img:<file>]]` — inline image, medium size (default)
- `[[img:<file>|s]]` — small inline image
- `[[img:<file>|m]]` — medium inline image
- `[[img:<file>|l]]` — large inline image

`<file>` is strictly a bare filename matching `^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?i:webp|png|jpg|jpeg)$` (max 128 chars, no path separators, no `..`, no leading dot, no drive colons). Malformed or unsafe tokens are treated as literal text.

The MeowQuiz editor inserts a token at the caret in the question, answer or any option, so images can sit before, between or after words. Choose `S`, `M` or `L` in the question card before importing. Images can also be dropped onto the editor; the token goes into the last focused field. Optional host-only `notes` live in the same quiz JSON, travel inside `.justquiz`, and never reach the projector payload.

## Backgrounds

The app background is an image or a video in `backgrounds/`; a quiz look's background is in the quiz's `media/<quiz-id>/` and is found by the same reference scan as question media, so export, import, duplicate, delete, pruning, saved games and backup carry it. A new background image goes through the question-image pipeline; a new background video is MP4 or WebM by content, at most 50 MiB and 3840 px on its longest side, and must be playable here. Imported and restored files keep the general video limits. Backup checks video name, size and container in `media/` and `backgrounds/`. Online libraries refuse a quiz whose look has a video (and, in the text-only deployment, an image); rooms and arena receive the quiz without the background. A background video is always silent.

## Video

`[[video:<24 hex>.mp4|webm]]` sits in the same strings as image tokens; the file is stored unchanged in `media/<quiz-id>/` under the first 24 hex characters of its SHA-256. Limits: 100 MiB per video, MP4 (H.264/AAC) or WebM, checked by container magic bytes; the editor also refuses a file the browser cannot load a picture from. A `.justquiz` holds up to 512 MiB, video entries uncompressed; import and backup restore reject a video whose name, size and container disagree. Videos stay on the device: online libraries, publishing, rooms and arena refuse a quiz that has one, and Godot cannot play it.

Playback: the host issues one `VideoCue` (slot, playing, position, big screen, volume) inside the session view. The host screen mirrors the player window muted; without a player window it plays with sound itself. Nothing autoplays, and leaving or revealing a question drops the cue. The player window only reports a refused `play()` or a closed big screen (`viewer-video`).

## Image Import Pipeline (`MediaStore`)

Both `Saves.import_media(quiz_id, source_path)` and `Saves.import_background(source_path)` run the same validated pipeline and return `OperationResult` with `data = <bare filename>`:

1. **Path & ID checks**: reject empty/missing source files and unsafe `quiz_id` values (`..`, `/`, `\`, `:`, forbidden path chars).
2. **Format & size limits**: allow extensions `png`, `jpg`, `jpeg`, `webp`, `bmp`; require file size in `1 B .. 16 MiB` (`16,777,216` bytes).
3. **Magic-byte & decode validation**: verify file header magic bytes (PNG/JPEG/WebP/BMP) before decoding with `Image.load_*_from_buffer`, rejecting corrupt payloads cleanly without noisy engine errors.
4. **Dimension bounds**: require decoded width and height in `1 .. 8192` px.
5. **Proportional downscale**: if `max(width, height) > 2560`, resize proportionally using `Image.INTERPOLATE_LANCZOS` so the long edge is `<= 2560` px.
6. **Encode**: save lossy WebP (`quality = 0.85`) via `Image.save_webp_to_buffer(true, 0.85)`; fall back to lossless PNG (`save_png_to_buffer()`) only if WebP encoding fails.
7. **Content-addressed dedupe**: hash encoded bytes with SHA-256 (`HashingContext.HASH_SHA256`), taking the first 24 hex characters + extension (e.g., `de9250f64f8bf1fb51eae401.webp`). If an identical file already exists at the target path, skip writing completely (0 disk writes).
8. **Atomic commit**: write encoded bytes to a temporary file inside the target directory, `flush()`, verify `get_error() == OK`, then atomically rename into place (`.bak` fallback if needed). Any failure removes the temporary file and returns a Russian error message.

## Texture Loading & LRU Cache

- `Saves.load_media_texture(quiz_id, filename) -> Texture2D`
- `Saves.load_background_texture(filename) -> Texture2D`

Behavior:

- Validates `quiz_id` and bare `filename` before touching disk; invalid names return `null`.
- Checks `FileAccess.file_exists(path)` before reading so missing files return `null` cleanly with zero engine errors.
- Decoded `ImageTexture` instances are stored in an in-memory **32-entry LRU cache** (`MediaStore.MAX_CACHE_ENTRIES = 32`).
- Cache hits promote the entry to most-recently-used and increment `media_cache_hits` (accessible via `Saves.media_cache_hits()` and `Saves.save_stats["media_cache_hits"]`). Misses increment `media_cache_misses`.
- Cache entries are invalidated automatically on `delete_background()`, `prune_media()`, `delete_quiz()`, `save_quiz()` rename, `import_quiz_bundle()`, `clear_cache()`, `clear_media_cache()`, and `set_storage_root()`.

## Lifecycle Operations

- **Prune (`Saves.prune_media(quiz_id, keep)`)**: deletes files in `media/<quiz_id>/` not listed in `keep` (typically `RichText.refs_from_quiz(quiz)`), invalidates evicted cache entries, removes the directory if empty, and returns `data = removed_count`.
- **Rename (`Saves.save_quiz(quiz, previous_id)`)**: the quiz keeps its immutable id on edits; a legacy title-derived previous id migrates to a fresh random id, moving `media/<previous_id>` to `media/<target_id>` inside a rollback transaction. If the JSON write fails, media changes roll back automatically.
- **Duplicate (`Saves.duplicate_quiz(id)`)**: deep-clones the quiz with a unique Russian suffix (`"<title> (копия)"`, `"<title> (копия 2)"`, …) under a new random local id, copies `media/<id>` to `media/<new_id>`, writes JSON atomically (deleting copied media if JSON write fails), emits `quizzes_changed`, and returns `data = new_id`.
- **Delete (`Saves.delete_quiz(id)`)**: deletes the quiz JSON and recursively removes `media/<id>`, invalidating cache entries.
- **Backgrounds**: `Saves.backgrounds_dir()`, `Saves.background_path(filename)`, `Saves.import_background(source_path)`, `Saves.load_background_texture(filename)`, `Saves.delete_background(filename)`.

## Saved Game Media (MeowQuiz)

`session.json` is a compact checkpoint with no embedded quiz copy; it references an immutable
`session-quiz/<revision>.json` snapshot and loads images by quiz id from `media/<quiz_id>/`. So:

- Saving a quiz never prunes an image the saved game of that quiz still uses.
- Renaming/editing a quiz keeps its immutable id, media folder and saved-game reference; a legacy
  id migration moves media and rewrites the saved checkpoint's `quizId` to the new id (before the
  old folder is removed), so a stale in-memory save follows the migrated `quizId`.
- Deleting a quiz keeps only the images its saved game uses (the game stays playable); other
  quizzes' media is removed as before. Unreferenced quiz snapshots are kept for the recovery
  grace period (7 days by default) and then collected by reference-aware GC; snapshots of the
  current saved game and matching library quizzes stay. `collectSessionSnapshots` also accepts
  an optional caller-supplied `keepRevisions` lease for one run; no production caller passes one.
- Backups contain `media/`, `session.json` and `session-quiz/` snapshots together, so a
  restorable game keeps both its quiz content and its images.
- Image headers (PNG/JPEG/WebP/GIF/BMP) are read before decoding; edges outside `1..8192` px, or an unreadable header, are rejected (`src/core/image-size.ts`). Backup (512 MiB), bundle (512 MiB) and legacy JSON (8 MiB) files are size-checked before they are read.

## `.justquiz` Bundle Format & Security (`QuizBundle`)

A `.justquiz` file is a standard ZIP archive containing a single quiz and every image it references:

```text
<quiz>.justquiz (ZIP)
├── manifest.json              # Compact UTF-8 JSON metadata
├── quiz.json                  # Compact schema-2 QuizSet JSON (identical to disk shape)
└── media/
    └── <bare filename>        # One entry per image returned by RichText.refs_from_quiz(quiz)
```

### `manifest.json` Schema

```json
{
  "app_version": "1.0.0",
  "exported_at": "2026-12-06T13:46:35Z",
  "format": "justgame.quiz",
  "format_version": 1,
  "id": "Мой набор",
  "media": ["de9250f64f8bf1fb51eae401.webp"],
  "schema": 2,
  "title": "Мой набор"
}
```

### Export (`Saves.export_quiz_bundle(quiz_id, dest_path)`)

1. Loads the quiz and collects unique image refs via `RichText.refs_from_quiz(quiz)`.
2. Verifies every referenced image exists on disk; if any is missing, fails immediately with a Russian error naming the first missing image.
3. Packs `manifest.json`, compact schema-2 `quiz.json`, and `media/<ref>` into `<dest_path>.tmp` via `ZIPPacker`.
4. Atomically renames `<dest_path>.tmp` to `dest_path`, cleaning up `.tmp` on error. Returns `data = dest_path`.
5. `QuizBundle.make_bundle_filename(title_or_id)` produces a sanitized `<name>.justquiz` filename.

### Import (`Saves.import_quiz_bundle(src_path)`)

Security and integrity checks run **before** any file is written to disk:

1. **Archive entry whitelist (Zip-Slip prevention)**: every ZIP entry is checked against the strict allowlist `{ "manifest.json", "quiz.json", "media/", "media/<safe_bare_filename>" }`. Entries containing `..`, `\`, `:`, leading `/`, `//`, control characters, nested subdirectories (`media/sub/a.webp`), extensions other than images and video, or duplicates are rejected immediately.
2. **Manifest & schema validation**: requires `format == "justgame.quiz"`, exact integer `format_version == 1`, exact integer `schema == 2` (in both `manifest.json` and `quiz.json`), and JSON sizes `<= 4 MiB`.
3. **Quiz structure validation**: parses `QuizSet.from_variant()` and requires `validate_structure().is_empty()` (unfinished drafts are allowed).
4. **Media completeness & decode verification**: verifies every file listed in `manifest.media` and every ref in `RichText.refs_from_quiz(quiz)` exists in the archive, has size `1 B .. 16 MiB`, passes magic-byte validation, and decodes cleanly into a `1..8192` px `Image`.
5. **New local ID**: MeowQuiz imports/duplicates always mint a fresh random immutable local id (`q` + 32 hex), preserving title/content; a legacy title-derived id is migrated with `quiz-aliases.json` and its media moved. Cloud UIDs (`q_...`) stay untouched.
6. **Staged extraction & rollback**: extracts validated media into a temporary directory under `media/`, renames it to `media/<target_id>`, then writes `quizzes/<target_id>.json` atomically. If the JSON write fails, the staged `media/<target_id>` directory is deleted automatically.
7. Emits `quizzes_changed` and returns `data = {"id": target_id, "title": quiz.title, "media_count": N}`.

## Failure Behavior

- All media and bundle errors return `OperationResult.failure(russian_message)` without throwing or crashing.
- Temporary files (`.tmp`, `.tmp_*`, `.tmp_import_*`) are always cleaned up on failure.
- Existing quizzes and media on disk are never overwritten by failed imports, exports, or renames.

## Measured Sizes & Timings (`tools/verify_media.gd`)

Measured on Windows (Godot 4.7.2 console, headless):

| Operation                                                |   Measured Time | Notes                                                           |
| :------------------------------------------------------- | --------------: | :-------------------------------------------------------------- |
| 50 image imports (`512×384` PNG → WebP)                  | **1,681.52 ms** | ~33.63 ms/image (decode + WebP encode + SHA-256 + atomic write) |
| 100 media texture cache hits                             |     **1.99 ms** | ~19.86 µs/hit (in-memory LRU hit)                               |
| `.justquiz` export (25 questions + 10 images, `8,131 B`) |    **11.14 ms** | Includes ref scan, ZIP pack, atomic rename                      |
| `.justquiz` import (25 questions + 10 images, `8,131 B`) |    **24.94 ms** | Includes Zip-Slip check, image decode validation, staged commit |

Run verification with:

```powershell
& $Godot --headless --path . --script res://tools/verify_media.gd
```

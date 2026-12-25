# Save Format & Persistence Architecture

> The section below is the frozen Godot `v1.0-godot` contract. MeowQuiz reads the
> same quiz schema 2 and tolerates extra legacy keys (`id`, `options: []`,
> `correct: -1`) on load, but writes only the documented keys. On startup it also
> converts flat Godot `data/*.json` array/dict quizzes and the legacy
> extension-less `settings` into the canonical shape, keeps `media/<id>/`, and
> archives the source under `_legacy_backup/`. MeowQuiz's own `settings.json` is
> a separate schema (`themeMode`, `preset`, `teamCount`, `reducedMotion`,
> `lastQuizId`, `presenterMonitor`, `panelOpacity`, `presenterScale`, `uiScale`,
> `timerSeconds`, `verdictAutoReturn` (0, 3, 5, 8 or 10; 5 on a fresh install, 0 when an existing file lacks the key), window geometry, custom colours). `presenterFullscreenMigrated`
> records the one-time migration of old `presenterFullscreen: false` values to the
> fullscreen-by-default behaviour. The 15-key settings sample below documents the
> frozen Godot build. Quizzes may carry an optional host-only `notes` string;
> Godot ignores the extra key.

All persistence in `justgame` is owned by the `Saves` autoload (`src/services/save_store.gd`, `class_name SaveStore`), backed by `MediaStore` (`src/services/media_store.gd`) and `QuizBundle` (`src/services/quiz_bundle.gd`). UI screens never access `FileAccess` or `DirAccess` directly.

## Portable Storage Layout

By default, `SaveStore` uses a portable `data/` directory so quizzes, images, backgrounds, and settings travel alongside the application:

- **In editor**: `ProjectSettings.globalize_path("res://").path_join("data")` (`<project>/data/`)
- **Exported build**: `OS.get_executable_path().get_base_dir().path_join("data")` (`<exe_dir>/data/`)
- **Read-only fallback**: On startup, `SaveStore` probes writability by creating and deleting `.write_test` inside the portable directory. If the directory cannot be created or written (for example, under `Program Files` or read-only media), `SaveStore` falls back cleanly to `user://justgame_data` and sets `Saves.storage_fallback = true` (`Saves.is_portable = false`).
- **Public properties**: `Saves.storage_root`, `Saves.storage_path` (globalized OS path), `Saves.is_portable`, `Saves.storage_fallback`.

```text
<storage_root>/                     # <project>/data, <exe_dir>/data, or user://justgame_data
├── settings.json                   # Application preferences (compact 15-key JSON)
├── session.json                    # Reserved for future active-session persistence
├── quizzes/
│   └── <id>.json                   # User quizzes (compact schema-2 JSON)
├── media/
│   └── <id>/
│       └── <sha256_24>.webp        # Quiz inline images (or .png fallback)
├── backgrounds/
│   └── <sha256_24>.webp            # User background images (or .png fallback)
├── quiz-aliases.json               # MeowQuiz: old quiz id -> immutable local id redirects (keys are old ids)
└── _legacy_backup/                 # Archived flat legacy data/*.json after migration
```

- Encoding: UTF-8 without BOM, compact JSON (`JSON.stringify(data)` — no indentation, `sort_keys = true`, no trailing newline).
- **MeowQuiz immutable local quiz IDs**: newly created, imported, duplicated or migrated MeowQuiz quizzes use a 128-bit random URL-safe local id (`q` + 32 lowercase hex, `src/core/ids.ts`), stored as the immutable file name `quizzes/<id>.json` and media folder. The schema-2 JSON payload is unchanged (no `id` key is written, keeping the frozen Godot hash pins). Renaming, editing or changing UI language never changes the id; two quizzes with the same title get distinct ids and keep the same title. The old Godot title sanitizer (`SaveStore.make_id` / `safeId`) is retained only to read legacy names.
- Cloud library UIDs remain the separate protocol id (`q_<32 hex>`); private sync, public-library contracts and `.mquiz` backups keep using them unchanged. `.mquiz` backups carry local quiz file names, media and `quiz-aliases.json`.

## Current Schema (Schema 2 — Unchanged)

### Quiz File (`<storage_root>/quizzes/<id>.json`)

Schema version remains `2`. Formatted below for readability; stored on disk as a single compact line with keys in deterministic alphabetical order:

```json
{
  "schema": 2,
  "title": "Демо-набор",
  "version": "1.0.0",
  "themes": [
    {
      "name": "Тема 1",
      "questions": [
        {
          "type": "text",
          "text": "Сколько всего вопросов? [[img:de9250f64f8bf1fb51eae401.webp|m]]",
          "answer": "25"
        },
        {
          "type": "choice",
          "text": "Какая это тема?",
          "options": ["1", "2", "3", "4"],
          "correct": 0
        }
      ]
    }
  ]
}
```

- **Optional inline rich-text tokens**: `text`, `answer`, and `options[*]` may embed inline image tokens (`[[img:<file>]]`, `[[img:<file>|s]]`, `[[img:<file>|m]]`, `[[img:<file>|l]]`) parsed by `RichText` (`src/core/rich_text.gd`). `<file>` is always a bare filename inside `media/<id>/`. Plain-text quizzes without tokens remain 100% compatible. See [MEDIA.md](MEDIA.md) for the full media and `.justquiz` bundle specification.
- **Choice options: 2 to 6** (`QUIZ_LIMITS.minOptions`/`maxOptions`). The array length is the only change on disk: no schema bump, old saves, backups, `.justquiz` bundles and Godot-shaped imports load unchanged, and an older MeowQuiz round-trips such a document losslessly (it only lists the quiz as not playable, `val.optionRange`). The Godot build plays only 4-option choice questions; the `.justquiz` export warns when any choice question has another count. True/False is a 2-option `choice` whose words are written in the author's UI language at authoring time (quiz content, never re-translated).
- **Multiple-correct choices (schema 3)**: a new question type is written as `{"type":"multi","text":"...","options":[...],"correct":[0,2]}` on disk and internally as `MultiChoiceQuestion` with `correctIndexes: number[]`. Options stay 2–6 and unique; `correct` is a non-empty array of unique stored option indexes (order is not significant). Grading is exact set: the selected set must equal the correct set, with no partial credit. A document containing `multi` uses `schema: 3` (sticky; the editor bumps an existing schema-2 quiz when the first multi question is added). Schema-2 parsing stays frozen: a schema-2 `type: "multi"` object keeps its historical interpretation and hash. Unknown schema-3 question types remain `UnsupportedQuestion`, read-only and preserved verbatim. Older clients that support schema 3 but not `multi` parse it as unsupported and mark the quiz read-only (never edit, play or push); the library Worker derives `question-multiple` (plus `options-variable` when the option count is not 4) from content, and `WRITER_CAPABILITIES`/`KNOWN_CAPABILITIES` include both tokens. `.justquiz` export also warns now that Godot cannot play `multi` questions. Session checkpoints and views store multi selections as `pickedOptions`; the revealed projector view adds `correctOptions` only after reveal, keeping answer secrecy. Arena, connected rooms, public publishing/open and `.justquiz`/backup round-trips all consume the same parsed schema-3 document; modes that cannot present a question type (Godot, unsupported schema content) say so explicitly or reject it safely.
- **Forward compatibility (schema >= 3)**: a document with `schema >= 3` is parsed so that unknown question types (`UnsupportedQuestion`, kept as the raw object) and unknown keys on the quiz, themes and `text`/`choice`/`multi` questions are re-emitted verbatim on save (`extra`). Schema 2 parsing is frozen byte for byte (hash-pinned corpus in `src/core/quiz-compat.test.ts`). A quiz with an unsupported question, or with `schema` above `MAX_KNOWN_SCHEMA`, is read-only: listed with a localized notice, never opened in the editor, never played, never projected (`toAudienceQuiz` throws) and never pushed by library sync. The editor writes schema 3 when a quiz contains a multiple-correct question; schema-3 content with only known types remains editable, while unsupported question types stay read-only. The library Worker rejects a schema-2 commit over a schema >= 3 head with the existing `QUIZ_INVALID` code and `detail: "schema_downgrade"` (old clients treat `QUIZ_INVALID` as a terminal not-synced state, not a retry). An explicit revision restore is not guarded.
- **Compatibility declaration (schema >= 3)**: an optional quiz-level `requires: string[]` lists capabilities a reader must know (`options-variable`, `question-multiple` are the known content capabilities today). A client that does not know one opens such a quiz read-only with the "newer version" notice and preserves the key on any save. A malformed `requires` counts as unknown. The library Worker also refuses (`QUIZ_INVALID`, `detail: "capability_downgrade"`) a write that no longer declares a capability its head declares. The Worker interprets only the content capabilities it derives itself (see Server capability guard) and treats `requires` entries as opaque names; a writer that does not know a schema-3 capability is kept out client-side (a read-only quiz is never pushed) and server-side by `schema_downgrade`. Schema 2 documents ignore the key (frozen parsing). Importing a newer-format `.justquiz`/JSON keeps it unchanged and says it is read-only.
- **Quiz look (schema >= 3)**: an optional quiz-level `appearance` object `{ themeMode, backgroundColor, accentColor, focusColor, panelOpacity, background?, backgroundDim }` (`src/core/appearance.ts`). It is a complete set: a missing or invalid field takes the built-in default (`dark`, `""`, 0.96, none, 0.6; `panelOpacity` 0.55 to 1, `backgroundDim` 0.5 to 0.85), and a non-object is no look. `background` is exactly one media token (`[[img:<file>]]` or `[[video:<24 hex>.mp4|webm]]`) naming a file in the quiz's `media/<id>/` folder; `requires: ["appearance-media"]` is written only when it is present, so a client that would not see that file as referenced opens the quiz read-only. Schema 2 never has a look. A live room gets the colours only. Settings: `quizAppearance` (default true) lets the host ignore quiz looks, and `backgroundImage` may name an image or a video in `backgrounds/`.
- **Server capability guard**: the library Worker derives the capabilities a document REQUIRES from its content (`requiredCapabilities` in `src/core/quiz.ts`): `options-variable` (a choice or multi question without exactly 4 options: 2-6 options), `question-multiple` (any multiple-correct question), `question-unsupported`, `schema-3` (schema >= 3) and every schema >= 3 `requires` entry. Variable options ship under frozen schema 2, so a schema-2 head can require a capability with no schema bump. A commit is refused with `QUIZ_INVALID` and `detail: "capability_downgrade"` (`"schema_downgrade"` when `schema-3` itself is lost) when the stored head requires a capability the new document no longer carries; a 4-option schema-2 head requires nothing and stays byte-identical and writable by any client. The check applies only when the head is at the commit's `baseRev`; a stale writer is answered `CONFLICT` by the store's compare-and-set, so a concurrent writer cannot slip past it. Writer declaration: every library `PUT /quizzes/:uid` from this client carries `x-mq-capabilities: options-variable,question-multiple,appearance-media` (`WRITER_CAPABILITIES`, `src/contracts/quiz.ts`, only what this client can edit; schema-3 and unsupported content without known capabilities stay read-only here, so `schema_downgrade` is never satisfied by the header); a capability the writer declares counts as kept, so a current client may edit a 6-option question down to 4. The header is parsed strictly (`parseCapabilityHeader`: at most 256 chars, known tokens only, the rest ignored) and used for this check alone. An older client sends none and keeps the full guard. Room creation does not read it (it uses `SERVER_NEW_CONTENT`). An explicit revision restore stays unguarded. Rooms: `RoomCore.createRoom` refuses (`QUIZ_INVALID`) a quiz that `usesNewContent` while `SERVER_NEW_CONTENT` (`src/contracts/quiz.ts`, shared with the public library's `PUBLIC_NEW_CONTENT`) is false; flip it together with the client `NEW_CONTENT_DISTRIBUTION`, by hand. Private library writes of such content are not refused (that is sync, not distribution).
- **Option identity (Arena)**: the stored array index is an option's identity within a revision; the editor only ever reorders by `moveOption`/`removeOptionAt`/`shuffleOptionsOnce`, which remap `correct` atomically (removing the correct option leaves `-1`, never a silent promotion). A runtime shuffle (Arena, per question per room) must carry a server-held permutation `display index -> stored index` and grade by the stored index; `shuffleOptionsOnce` already returns such a `permutation`. No per-option id is added in this release: identity inside a game is `(question, stored index)` of the room's immutable quiz snapshot, and results embed that snapshot's option texts. When a feature needs the same option across quiz revisions, add the optional `optionIds?: string[]` parallel array under schema >= 3 with `opt.ids` in `requires` (design doc B.6); the index stays authoritative for correctness and wins on any disagreement.
- **Distribution guard released**: the compatibility guard is deployed, so `NEW_CONTENT_DISTRIBUTION` and `SERVER_NEW_CONTENT` are `true`. `usesNewContent` still identifies content an older client cannot play (2/3/5/6-option choice, `multi`, schema >= 3, unsupported questions) for explicit compatibility messaging and `.justquiz` warnings, while connected rooms, Arena and the public library now accept known schema-3 content. `distributionHeld(quiz, false)` remains the rollback predicate; unknown question types, unknown capabilities and invalid documents are still refused (`QUIZ_INVALID`) or held, never published or projected. Older clients round-trip them read-only or stop syncing on `QUIZ_INVALID`. The library Worker must still be redeployed with every release that emits a new question type or shape.
- **Host-only notes**: an optional per-question `notes` string is written by MeowQuiz, ignored by Godot and never copied into the audience payload.
- **Active session timer**: `session.json` may also carry `timerDuration`, `timerDeadline` and `timerRemainingMs`; older sessions without them load with the timer off.
- **Undo record**: `session.json` may also carry `lastUndo` (`themeIndex`, `questionIndex`, `teamId`, `awarded`) so undo survives a reload. It is restored only when the question is still answered and the referenced team still exists (including archived teams); sessions without it load with undo off. Older files that stored positional `teamIndex` are mapped to the deterministic team id on load; new saves always write `teamId`. `schema` stays `1`.
- **Team identity and mid-game management**: every `teams[]` entry carries an immutable `id` (unique string; old sessions without ids load with deterministic `team-1`…`team-N` by position, and saving/reloading keeps those ids stable), its palette slot `colorIndex` (0–11, persisted so recolouring survives reload) and optional `archived: true`. `currentTeamId` names the team whose turn it is (older files with only `currentTeamIndex` map it to the matching id). Answers record attribution in `answerHistory` (`{themeIndex, questionIndex, teamId, awarded}`), so archiving a team preserves its past answers and undo works across roster changes. Archived teams remain in `teams[]` (total still 2–12, at least one active) so they can be restored; active play, `SessionView`, projector views and standings include only active teams. Adding appends a zero-score team until 12 total; renaming requires a unique non-empty name; reordering swaps active neighbours while `currentTeamId` stays the current turn; a team with no participation history (no score, answer history or undo reference) can be removed and a team with history can be archived instead. Connected rooms send the same operations as `GameCommand`s keyed by `teamId`; legacy seed bodies with `currentTeamIndex` remain accepted while new seeds may carry `teamIds`, `colorIndexes`, `archived`, `currentTeamId` and `answerHistory`. An undo whose team was archived still restores its score and history; because an archived team cannot be on turn, the next active team in order takes the turn. Backups carry `session.json` verbatim, so ids, colours, active/archived state, order and history round-trip. Restart drops archived teams while keeping active ids, names and colours (adding default teams only if fewer than two active remain). Connected room clients and the room Worker deploy in lockstep: the public/privileged view shapes changed from `currentTeamIndex` to team ids/`currentTeamId`, so team management is not negotiated through a feature flag.
- **Structure constraints** (`QuizSet.validate_structure()`): non-empty `title`, `1..10` themes (`QuizSet.MIN_THEMES..MAX_THEMES`), and `1..10` questions per theme (`QuizTheme.MIN_QUESTIONS..MAX_QUESTIONS`; ragged counts across themes are allowed). Unfinished drafts that satisfy structure validation can be saved and edited; `Saves.list_playable_quizzes()` restricts the main menu to quizzes passing full content validation (`QuizSet.is_playable()`). New blank quizzes and the built-in demo default to 5×5.
- The quiz `id` is the immutable local file name (`<id>.json`) and is not duplicated inside the JSON payload. Legacy title/slug ids are migrated to random local ids on startup; `quiz-aliases.json` maps each old quiz id (keys are old ids, not hashes) to the new id. Old FNV bookmark refs are matched by hashing alias keys at lookup, and old ids keep resolving in `QuizLibrary.load`, the editor route, settings `lastQuizId`, saved-session `quizId` and editor draft keys. Alias additions are serialized and merged with exact-text CAS once the file exists; creating the file for the first time uses atomic create-if-absent (`writeTextIfAbsent`), so concurrent first writers merge instead of losing an alias.

### Settings File (`<storage_root>/settings.json`)

```json
{
  "accent": "f5b544ff",
  "background": "0b0c0fff",
  "background_dim": 0.35,
  "background_image": "",
  "fullscreen": false,
  "last_quiz_id": "",
  "panel_opacity": 0.96,
  "presenter_fullscreen": true,
  "presenter_scale": 1.2,
  "presenter_screen": -1,
  "reduced_motion": false,
  "team_count": 2,
  "theme_mode": "auto",
  "ui_scale": 1.0,
  "window_position": [-1, -1],
  "window_size": [1280, 720]
}
```

- `background`, `accent`: 8-digit RGBA hex (`Color.to_html(true)`). Defaults: `#0B0C0F` and `#F5B544`.
  On import, the legacy default accent (`#F5B544`) and canvas (`#0B0C0F`) are
  treated as unset so the current mint brand applies; any other value becomes a
  guarded custom colour (see `docs/BRAND.md`).
- `theme_mode`: `"auto"`, `"dark"`, or `"light"` (default `"auto"`).
- `panel_opacity`: clamped to `[0.55, 1.0]` (default `0.96`).
- `background_image`: sanitized bare filename under `backgrounds/` (default `""`).
- `background_dim`: clamped to `[0.0, 0.85]` (default `0.35`).
- `presenter_fullscreen`: `bool` (default `true`) — request fullscreen when the presenter window opens.
- `presenter_screen`: `int` monitor index for the presenter window (`-1` = current/default monitor).
- `ui_scale`: clamped to `[0.8, 1.4]` (default `1.0`).
- `team_count`: clamped to `[2, 12]` (default `2`).
- `window_size`: `[w, h]` clamped to `[960, 540]..[7680, 4320]` (default `[1280, 720]`).
- `window_position`: `[x, y]` (`[-1, -1]` = center; supports negative multi-monitor coordinates within `[-16384, 16384]`).
- `reduced_motion`: `bool` (default `false`).

Partial or legacy 5-key settings dictionaries load cleanly with defaults for missing fields and are upgraded in place to the compact settings format on first open.

**Team count (2-12).** `session.json` with 2-5 teams is unchanged byte for byte. A save with 6-12
teams is rejected by older clients (they restore only 2-5), which is acceptable: saves are local.
The rooms Worker (`rooms/protocol.ts`, create/seed bounds) must be deployed before a client that
creates rooms with more than 5 teams; connected mode is still flag-off.

## Migration Order & Legacy Compatibility

Startup migration (`_migrate_legacy_data()`) is **non-destructive and idempotent**, never overwrites existing target files, and emits `quizzes_changed` at most once:

> MeowQuiz implements the flat `data/` part of this contract (flat quizzes,
> legacy shapes, legacy `settings`, `_legacy_backup/`) plus canonical rewriting.
> On desktop it also scans Godot's `user://justgame` (and `user://justgame_data`)
> on the first launch that finds a Justgame project and copies quizzes, media,
> backgrounds and settings into the portable root without overwriting newer
> files; a `.godot-user-imported` marker makes it one-time, so deleted quizzes
> are not resurrected. The `user://` step below describes the frozen Godot build.

1. **Legacy `user://` → portable root** (when active root differs from `user://` and test overrides are not active):
   - If `<storage_root>/settings.json` does not exist and `user://settings.json` exists, imports and upgrades it.
   - If `<storage_root>/quizzes/` contains no `.json` files yet, imports all structurally valid `user://quizzes/*.json` files in compact schema-2 format. Original `user://` files are left untouched.
2. **Legacy flat `./data` directories** (portable root `<storage_root>` itself, plus executable-dir `./data` and `res://data`):
   - Converts flat `<dir>/<id>.json` (old game layout) to `<storage_root>/quizzes/<id>.json` (skipping `settings.json`, `session.json`, `backup.json`, `manifest.json`, `quiz.json` and any existing target; bundle-looking names are reported as skipped).
   - Converts `<dir>/settings` or `<dir>/settings.json` into `<storage_root>/settings.json` when the target does not exist yet.
   - When migrating flat files located directly inside the active portable root (`<storage_root>`), moves the legacy source file into `<storage_root>/_legacy_backup/` **only after** the converted target file is written successfully.

### Conversion Matrix

| Source                           | Input Shape                                                                                                                                     | Loaded By                           | In-Place / Migration Action                                                         |
| :------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------- | :---------------------------------------------------------------------------------- |
| Legacy array quiz                | `[version, [theme_name, q1..q5] ×5]` or `[[theme_name, q1..q5] ×5]`                                                                             | `QuizSet.from_variant()`            | Rewritten in place as compact schema-2 dict (`title` defaults to filename basename) |
| Legacy dict quiz                 | Dictionary missing `"schema"`, `schema != 2`, or extra `"id"` key                                                                               | `QuizSet.from_variant()`            | Rewritten in place as compact schema-2 dict                                         |
| Legacy question shapes           | `{"type": 0, "text", "answer": "..."}` or `{"type": 1, "text", "answer": [...], "correct": N}` or `{"type": 1, "options": [...], "correct": N}` | `QuestionData.from_variant()`       | Rewritten as `"type": "text"` or `"type": "choice"` with `"options"` + `"correct"`  |
| Pre-optimization pretty schema-2 | Tab/newline-formatted schema-2 JSON                                                                                                             | `load_quiz()` / `load_settings()`   | Compacted in place on first open; subsequent opens perform 0 writes                 |
| Legacy / partial settings        | `{"color": {"r", "g", "b"}}` or 5-key/partial settings dict                                                                                     | `AppSettings.from_variant()`        | Rewritten in place as compact 15-key settings JSON                                  |
| Legacy `user://` & flat `./data` | `user://quizzes/*.json`, `user://settings.json`, `data/*.json`, `data/settings`                                                                 | `_migrate_legacy_data()` on startup | Imported to portable `<storage_root>`; never overwrites newer files; idempotent     |
| Corrupt JSON / invalid structure | Syntax error, empty file, wrong theme/question count                                                                                            | `load_quiz()` / `load_settings()`   | **Never rewritten** — left untouched on disk; skipped by `list_quizzes()`           |

## Compact JSON vs. Binary / Compression

We intentionally use **compact UTF-8 JSON** (`JSON.stringify(data)`) instead of binary formats for on-disk quizzes and settings:

1. **Filesystem block floor**: A full 25-question quiz is **2,249 bytes** in compact JSON (**-35.9%**) and the 15-key `settings.json` is **366 bytes** (**-15.1%**) — well under a single 4 KB filesystem allocation unit.
2. **Human-readability, shareability, and safety**: Plain UTF-8 JSON avoids binary lock-in and untrusted `Object` deserialization risks. For single-file distribution with images, use `.justquiz` ZIP bundles (`QuizBundle`, documented in [MEDIA.md](MEDIA.md)).
3. **Deterministic diffing and skip-identical writes**: `JSON.stringify(data)` sorts keys deterministically, enabling exact string comparison to skip no-op writes completely.

### Measured Storage Sizes (`tools/verify_persistence.gd`)

| Payload                                               | Pretty (`\t`) | Compact |      Delta |
| :---------------------------------------------------- | ------------: | ------: | ---------: |
| Default 25-question quiz (`QuizSet.create_default()`) |       3,508 B | 2,249 B | **-35.9%** |
| Legacy pretty array quiz → compact schema-2           |       3,852 B | 3,187 B | **-17.3%** |
| App settings (15-key `AppSettings`)                   |         431 B |   366 B | **-15.1%** |

## Atomic Write Guarantees & Lifecycle Operations

### Atomic Write Flow (`SaveStore._write_json`)

1. Ensure the target directory exists.
2. Serialize once via `JSON.stringify(data)`.
3. **Skip identical writes**: if the target file already exists and its text equals the serialized payload, increment `save_stats["skipped"]` and return `OperationResult.success()` with **0 disk writes**.
4. Write the full payload to `<path>.tmp`, call `flush()`, check `file.get_error()`, and `close()`.
5. Replace `<path>` atomically via `MediaStore.replace_file_atomically()` (`DirAccess.rename_absolute` with `.bak` fallback).
6. On any failure, `<path>.tmp` is deleted so partial temp files are never left behind, and `OperationResult.failure(...)` is returned with a Russian message.

### Rename, Duplicate & Delete with Media

- **Title rename (including case-only on Windows)**: `save_quiz(quiz, previous_id)` keeps the immutable id for ordinary edits; a legacy title-derived previous id migrates to a fresh random id with its media folder and records an alias. Media moves/merges inside a rollback transaction; if the JSON write fails, both JSON and media changes roll back atomically.
- **Duplicate**: `duplicate_quiz(id)` deep-clones the quiz with a unique `"<title> (копия)"` / `"<title> (копия N)"` title under a NEW random local id, copies `media/<id>`, writes JSON atomically (removing copied media on JSON write failure), emits `quizzes_changed`, and returns `data = new_id`.
- **Delete**: `delete_quiz(id)` removes both `quizzes/<id>.json` and `media/<id>/` recursively and invalidates both quiz and texture caches.

### Web/desktop save queue (`src/services/save-queue.ts`)

`settings.json` and `session.json` are written through one ordered, coalescing queue each: writes
never overlap, a burst keeps only the newest value, the final value is always committed, a failed
write stays pending and is reported (never shown as saved) and retried by the next save or flush.
Each write stamps the file with `savedAt` (`max(now, storedStamp + 1, lastStamp + 1)`, assigned when
the value is produced); a write older than the stamp on disk (another tab saved later) is dropped and
the app reloads what is on disk. `savedAt` is ignored by readers and carried by backups. A
synchronous `localStorage` journal (`meowquiz:journal:<encoded-scope>` for settings and
`meowquiz:journal:<encoded-scope>:session` for the session; the scope is the hashed account key or
`local` for the device, URI-encoded in the key) survives a reload that kills an in-flight IndexedDB
transaction and is replayed on the next load if newer; session replay writes the snapshot before
its checkpoint through the normal save path, propagates write failures without dropping the
journal, and verifies the stored checkpoint (including a validated quarantine snapshot fallback)
before clearing. An equal-stamp unhealthy checkpoint repairs its snapshot from the journal; a
lower-stamp journal with a different revision throws only when the stored checkpoint is unhealthy,
while a healthy quarantine-backed checkpoint clears the journal normally. A newer journal stamp is
never overwritten by an older tab's delayed write; account removal clears only that account's
journals, and a successful restore drops both journals only when it replaced settings or session.
The queues are flushed on `visibilitychange`/`pagehide`, when Settings closes, and before a restore.

### Settings Write Debouncing (Godot, historical)

High-frequency UI controls call `Saves.schedule_settings_save()`, which arms a one-shot `0.4s` timer (`PROCESS_MODE_ALWAYS`) to coalesce bursts (e.g., 25 slider updates → 1 disk write). Discrete actions call `Saves.save_settings()` immediately, canceling any pending timer. Pending debounced writes are flushed on `NOTIFICATION_WM_CLOSE_REQUEST`, `_exit_tree()`, and `NOTIFICATION_PREDELETE`.

## Read Cache Decision & Measured Benchmarks

Benchmarked on Windows (Godot 4.7.2 console, headless, `tools/verify_persistence.gd` & `tools/verify_media.gd`):

| Operation                                                 |   Measured Time | Notes                                   |
| :-------------------------------------------------------- | --------------: | :-------------------------------------- |
| Atomic compact save ×100 quizzes                          |   **274.80 ms** | ~2.75 ms/quiz                           |
| `list_quizzes()` ×100 uncached (warm OS)                  |   **135.40 ms** | 100 reads + JSON parses + validations   |
| `list_quizzes()` ×100 cached (`mtime + size` + `clone()`) |    **36.95 ms** | **3.66× faster** (~98 ms saved)         |
| 50 image imports (`512×384` PNG → WebP)                   | **1,681.52 ms** | ~33.63 ms/img                           |
| 100 media texture cache hits (32-entry LRU)               |     **1.99 ms** | ~19.86 µs/hit                           |
| `.justquiz` bundle export (10 images, `8,131 B`)          |    **11.14 ms** | Atomic `.tmp` rename                    |
| `.justquiz` bundle import (10 images, `8,131 B`)          |    **24.94 ms** | Zip-Slip + image decode + staged commit |

`SaveStore` keeps an in-memory `(mtime, size, path, id) -> QuizSet` cache returning independent `.clone()` instances, with explicit case-insensitive invalidation on mutations and Git's racy-second guard (`mtime < now_sec`).

## Failure Behavior & Diagnostics

- **Unwritable portable directory**: falls back to `user://justgame_data` with `Saves.storage_fallback = true`; never crashes.
- **Corrupt quiz files**: left untouched on disk, skipped by `list_quizzes()`, error recorded in `Saves.last_error`.
- **Corrupt `settings.json`**: left untouched on disk; `load_settings()` returns default `AppSettings.new()`.
- **Failed `save_quiz()` / `save_settings()` / `import_quiz_bundle()`**: cleans up temporary files/dirs, rolls back any media move/staging or case-only rename, preserves existing files intact, and returns `OperationResult.failure(russian_message)`.
- **Diagnostics**: `Saves.save_stats` tracks `writes`, `skipped`, `bytes_written`, `upgraded`, `cache_hits`, `cache_misses`, `media_cache_hits`, and `media_cache_misses`.
- **Verification**:
  - `godot --headless --path . --script res://tools/verify_persistence.gd` (82 assertions, isolated in `user://__persistence_test__/`)
  - `godot --headless --path . --script res://tools/verify_media.gd` (92 assertions + benchmarks, isolated in `user://__media_test__/`)

## Web ordered writes and deleted sessions

Settings and sessions carry a monotonic `savedAt` stamp. BrowserStorage compares the stored
stamp and writes the candidate in one IndexedDB readwrite transaction; equal stamps retain the
first committed value. The queue coalesces intermediate values, serializes writes, retains a
failed candidate for retry, and reports superseded candidates. Scoped cloud adapters forward
this capability into their own data root. MemoryStorage performs the comparison synchronously.
Tauri runs the same comparison and write inside Rust under an exclusive OS file lock on
`.meowquiz.lock` in the active data root (`flock` on Unix, `LockFileEx` on Windows via
`std::fs::File::lock`). The lock file is opened without following symlinks/reparse points and
must be a regular file; its inode is never removed, and it is reserved from safe paths and hidden
from root listings. Safe storage paths reject symlinked or reparse-point components below the
root. The OS releases the lock if the process crashes. The command runs its I/O on a blocking
thread pool so synchronous Tauri command dispatch never stalls on lock acquisition. It reads the
current file with `TextDecoder`-compatible BOM stripping and invalid-UTF-8 replacement, evaluates
the supplied guard (savedAt, session generation/identity, or exact text), and writes temp + fsync
and rename, then fsyncs the parent directory on Unix where supported, only when newer. Equal
stamps keep the first committed value and a superseded writer returns `false`; IO and lock
failures reject the promise. Multiple desktop processes can share one portable root safely.

Every storage adapter also provides atomic `writeTextIfAbsent` (create only when missing) and
`removeTextIfEqual` (remove only when the exact text still matches). Memory and scoped adapters
perform them synchronously/forwarded; BrowserStorage uses one IndexedDB readwrite transaction;
Tauri runs both under the same process mutex and OS root lock, with `writeTextIfAbsent` returning
`false` when the target exists and `removeTextIfEqual` comparing decoded text before removing a
regular file. The GC ledger and alias maps use create-if-absent for their first write, and
snapshot deletion uses the conditional remove so a concurrent repair/restore wins.

Deleting a game writes `{ "savedAt": <stamp>, "deleted": true }` to `session.json` instead of
removing it. This is the deletion form of the stamped session envelope; it is not a schema-1
game. Readers treat it as no game, but preserve its stamp as the next queue's floor. Live games
also carry an optional `sessionGeneration` (its first save stamp), preserved on load; this
prevents a previously loaded game's later edits from replacing a tombstone or a newer game.
Finishing a game advances its generation once, so a copy loaded before the verdict can never
reopen it, while the tab that finished it may still undo its final answer and save the unfinished
game. A restart creates a new game identity. Legacy sessions without a generation use their saved
stamp on load.

Reader/writer audit: workspace loading and promotion use the guarded persistence service;
`GameSession.fromState` rejects tombstones, covering library media retention and promotion
readers. A library rename redirects only its exact session snapshot through CAS; a stale
in-memory save follows the stored renamed `quizId` (or is rejected by the CAS guard) and never
reverts it. Backups round-trip tombstones as opaque root files; restore clears the affected
scope's settings journal before writing. Storage stats measure quizzes, media, backgrounds and
`session-quiz` snapshots; root files (`settings.json`, `session.json` and its tombstone) are not
counted. Legacy import excludes `session.json`; account spaces preserve the same behavior
through the scoped adapter. Runtime UI fixtures use stamped snapshots or tombstones.

### Compact session checkpoints (web/desktop)

Gameplay saves no longer rewrite the quiz document. `session.json` is a compact
checkpoint envelope (`schema: 1` kept additively at the root):

```json
{
  "schema": 1,
  "checkpoint": {
    "version": 1,
    "sessionId": "…",
    "quizId": "Игра",
    "quizRevision": "<sha256 hex>",
    "teams": [{ "id": "team-1", "name": "A", "score": 100, "colorIndex": 0 }],
    "answered": ["0:0"],
    "currentTeamId": "team-2",
    "open": { "themeIndex": 1, "questionIndex": 2 },
    "reveal": true,
    "pickedOption": null,
    "pickedOptions": [],
    "timerDuration": 60,
    "timerDeadline": 65000,
    "timerRemainingMs": 60000,
    "timerStartsAt": null,
    "lastUndo": { "themeIndex": 0, "questionIndex": 0, "teamId": "team-1", "awarded": 100 },
    "answerHistory": [{ "themeIndex": 0, "questionIndex": 0, "teamId": "team-1", "awarded": 100 }],
    "updatedAt": 1760000000000
  },
  "sessionGeneration": 1,
  "savedAt": 1760000000001
}
```

- Multi-correct choices persist `pickedOptions` (stored option indexes) alongside `pickedOption`; a restored multi pick is accepted only when every index is an integer in range and unique. Older checkpoints without `pickedOptions` load as an empty selection.
- Quiz content lives in an immutable, content-addressed snapshot at
  `session-quiz/<quizRevision>.json`, where `<quizRevision>` is exactly 64 lowercase
  hex characters: `{"schema":1,"revision":"<sha256 hex>","quiz":<QuizWire>}`.
  `quizRevision` is `sha256Hex(serializeQuizText(parseQuiz(quiz)))` (the same
  `contentHash` used by library sync). The snapshot is written before the first
  checkpoint that references it and reused for every later gameplay save of
  that revision; an existing snapshot is validated (`schema: 1`, matching revision,
  quiz structure and `contentHash`) on every save and atomically rewritten if corrupt,
  while a valid unchanged snapshot is never touched. `session.json` is independent of
  quiz size. Checkpoint envelopes and snapshots both require root `schema: 1`.
- Resume first loads the snapshot named by the checkpoint. It accepts the snapshot only
  when `schema: 1`, the revision shape and value match, the quiz structure is valid and
  recomputed `contentHash(quiz)` equals `quizRevision`; a tampered or corrupt snapshot is
  rejected. If the primary snapshot is missing or corrupt, a validated GC quarantine copy
  at `session-quiz-quarantine/<quizRevision>.json` is accepted before any library fallback
  (with one primary recheck after a quarantine miss to bridge a concurrent recovery). If
  both are missing or corrupt, a library quiz at `quizzes/<quizId>.json` is accepted
  only when its `contentHash` equals `quizRevision`. Editing, renaming or deleting the
  library quiz therefore cannot change a running game. Library rename retargets
  `checkpoint.quizId` and keeps its media folder; a stale in-memory save follows the
  stored rename target during CAS instead of reverting `quizId`. Connected room seeds
  and promotion read the same hydrated session; room state still carries its own quiz
  copy.
- Snapshot garbage collection (`src/services/snapshot-gc.ts`):
  `collectSessionSnapshots(storage, options)` keeps a snapshot while it is referenced
  by the current saved checkpoint (`session.json`), by any library quiz whose
  canonical `contentHash` equals the revision (so aliases/renames and immutable ids
  need no special case), or by an optional caller-supplied `keepRevisions` lease for
  one run (not wired to production maintenance; the saved checkpoint and grace period
  protect a normal game). A bounded run inspects at most `limit` snapshots (default
  64, with a cursor in root `session-quiz-gc.json`) and does not touch names that are
  not lowercase 64-hex revision files. An unreferenced snapshot is first recorded in
  the ledger with the scan time and is deleted only on a later run once a configurable
  `graceMs` (default `DEFAULT_SNAPSHOT_GRACE_MS`, 7 days) has elapsed; referencing it
  again clears the ledger entry. The ledger's first write uses atomic create-if-absent
  and later writes use atomic text CAS (`exact` guard) with a fresh read on contention;
  a per-revision merge keeps `firstSeen` from moving earlier, records a `cleared`
  timestamp so stale writers cannot resurrect a cleared candidate, and ignores corrupt,
  malformed, negative or hostile entries. The cursor advances across a normal pass and
  is allowed to move backward on a wrapped batch so referenced leading snapshots do not
  starve later orphans forever. A failed metadata write aborts the sweep before any
  removal; a crash between ledger and deletion only delays the next collection by one
  grace period. Each removal uses atomic remove-if-equal against the exact inspected
  text, so a concurrent repair, save or restore replaces the bytes and wins. Before
  deleting validated snapshot bytes, GC durably copies them to
  `session-quiz-quarantine/<revision>.json`; referenced quarantine entries are restored to
  `session-quiz/` when missing and retained (not purged) while the revision remains
  referenced, because a concurrent GC removal may still be in flight; they are purged only
  after a successful reference scan confirms the revision unreferenced. A crash or failed
  restore leaves the quarantine copy for the next maintenance run, and loads fall back to
  it when the primary snapshot is missing. After the
  batch, the sweep rescans the checkpoint, the caller's keep set, the library and fresh
  ledger grace once (not per snapshot) and restores referenced/deferred removals using
  verified captured bytes, a snapshot reconstructed from a matching library quiz, or a
  concurrent valid repair; captured corrupt/tampered bytes are never restored, and
  absent-file restoration uses atomic create-if-absent. `saveSession` checks the
  snapshot text, commits the checkpoint, and repairs the snapshot from the verified
  text without parsing or hashing the whole quiz twice; a repair failure throws, and a
  retry with the same stamp recognizes the identical committed checkpoint so recovery
  remains retryable. Backup restore rebases ledger entries for every restored snapshot
  to a fresh grace before and after writing, writes `session.json` after its snapshots,
  and re-verifies/repairs the restored checkpoint's snapshot afterwards with
  create-if-absent/exact-CAS retries that keep an already valid same-revision snapshot,
  so a concurrent sweep cannot leave a restored save without its snapshot or start an
  orphan's grace from an old ledger deadline. Maintenance runs after workspace/library
  load on startup, after backup restore, and after deleting/clearing a saved game;
  `session-quiz-gc.json` is excluded from backups and legacy import, and each cloud
  account's scoped root has its own ledger. Wall-clock forward jumps can shorten or
  expire a grace period early (elapsed time is computed from `now - since`, with
  future/negative entries conservatively clamped); a backward clock delays collection
  until time catches up rather than deleting early.
- Performance: snapshot verification hashes the canonical quiz content when checking
  a corrupt/tampered snapshot, but a save reuses the verified snapshot text instead of
  parsing and hashing it a second time after the checkpoint commit. GC scans library
  files once for the initial reference set and at most once more after a batch removal
  (never per stale snapshot), and caches the 128 most recent raw library-text digests
  to skip JSON parse/validation/content hashing when a quiz is unchanged across
  repeated sweeps; the bounded cache trades memory for fewer hashes on large libraries.
- Limits: snapshots are no longer retained forever. Unreferenced snapshots survive a
  game deletion/tombstone for the recovery grace period and are then collected; each
  distinct referenced quiz revision still costs one snapshot roughly the size of the
  quiz file, while each gameplay save writes only the small checkpoint. Backup size
  limits are unchanged (`MAX_BACKUP` 512 MB), so retained snapshots count against that
  cap; backups export present snapshots and materialize a referenced validated
  quarantine-only snapshot under canonical `session-quiz/<revision>.json` (the quarantine
  directory itself is excluded), and restoring a backup writes its checkpoint and
  snapshots together.
- Durability and concurrency: `savedAt`, `sessionGeneration` and the deletion
  tombstone `{ "savedAt", "deleted": true }` stay at the root envelope, so the
  save queue, cross-tab CAS, superseded/stale write rejection, generation floor,
  finished-game generation advance and restart's fresh `sessionId` behave as
  before. A synchronous scoped `localStorage` journal keeps the newest queued session state
  (generation included) so a reload/close that kills the in-flight IndexedDB transaction replays
  snapshot + checkpoint on the next load; equal- and lower-stamp paths validate the checkpoint
  through primary-or-quarantine snapshots before clearing or repairing the journal; see
  `docs/DURABILITY.md` for real-browser measurements and failure-mode tests. A thrown snapshot write or checkpoint write fails the save: it never
  acknowledges success, and the queue keeps the value pending and reports the error
  for retry. A failed post-commit snapshot repair is retryable: the retry recognizes the
  identical committed checkpoint text and repairs the snapshot before acknowledging
  success. A checkpoint CAS returning `false` with different stored text means the
  candidate was superseded by a newer/stale-guard write: the queue drops that candidate,
  clears its journal and calls `onSuperseded`, without treating it as a failed pending
  write. Snapshot creation is idempotent and content-addressed, so concurrent tabs
  cannot overwrite another game's snapshot.
- Compatibility: legacy `session.json` files with an embedded `quiz` and
  `schema: 1` load unchanged through `GameSession.fromState`; the next save
  upgrades them to this checkpoint envelope (legacy positional
  `currentTeamIndex`, legacy undo `teamIndex` and missing `answerHistory` are
  handled as before). Restoring an old backup with embedded-quiz `session.json`
  keeps working; new backups include `session-quiz/*.json` (materializing a referenced
  validated quarantine-only snapshot under its canonical path) so a restored
  checkpoint resumes even without the library quiz. Backup path validation for
  session snapshots accepts only `session-quiz/<revision>.json` (lowercase 64-hex
  SHA-256 revision); restoring a tombstone still yields no game. `session-quiz/` is
  excluded from legacy import, but counted in storage stats.

Editor `/editor/<ref>` routes use the immutable local id itself for random local ids and cloud `q_` uids. Legacy title-derived ids keep the old 32-bit FNV-1a base36 ref even when URL-safe; after migration `quiz-aliases.json` (whose keys are old quiz ids, not hashes) resolves both the old id and its old hash ref to the new id by hashing alias keys, preserving old bookmarks/deep links. `resolveStoredQuizId` still returns an alias target id when the target quiz file was deleted, but orphan recovery draft scans run only in cloud spaces, so an old link finds an orphan recovery draft there; in local spaces the missing quiz does not load and its old link does not scan orphan drafts (deleted quiz itself never loads). Schema-2 parsing/serialization and content hashes are untouched; an existing bookmark cannot distinguish two legacy quizzes with the same old id, but old local filenames were unique on disk.

Editor recovery drafts are local only: `meowquiz:editor-draft:<scope>:<quiz uid/ref>` in
localStorage contains the quiz, base revision snapshot, timestamp and media id. A blank quiz
uses the `new` slot. When a legacy quiz id migrates, draft keys plus their `quiz.id` and `mediaId`
are rekeyed to the new id. Writes debounce for 900 ms and flush on blur, page hide and before leaving.
Reopening offers recovery/discard without changing the stored quiz. A successful explicit save
clears only its exact captured content; typing during a save remains recoverable. Drafts are
excluded from backup/export and cloud sync. Esc, backdrop and Back dismiss the recovery prompt
and keep the draft; only the explicit Discard button deletes it. A later edit of the same quiz
replaces that kept draft without asking again. Browser storage quota failures remain visible with
retry; the unload prompt remains a secondary protection.

# MeowQuiz — Web Design Spec (v0.4)

Visual and interaction rules for the React/Tauri build. The frozen Godot design
system lives in `alxnko/justgame` at tag `v1.0-godot` and is **not** a source of
truth for this repo. Tokens are generated from [`design/tokens.json`](../design/tokens.json)
into `src/styles/tokens.gen.css`; components never invent colours.

The generator also emits canonical shared `--meow-*` aliases without changing
existing local tokens: `--meow-color-*` in both the dark `:root` and
`[data-theme="light"]` blocks reference the local variables (`--bg`, `--accent`,
etc.) so inline appearance overrides still resolve, and root-only
`--meow-space-1..8`, `--meow-radius-sm/md/lg/xl`, and
`--meow-font-weight-regular/medium/semibold/bold` (400/500/600/700) live once at
`:root`. Existing local variables stay authoritative. `--meow-color-warning`
maps `--warning` (fills, dots, borders, tints), not `--warning-text`; warning
text semantics are unchanged. MeowQuiz has no type-scale tokens, so
`--meow-font-size-*` aliases are deferred until a typography pass defines them.
`bun run tokens:check` (`scripts/gen-tokens.mjs --check`) verifies the committed
CSS without rewriting it; `bun run check` runs that check.

## 1. Product shape

- One host on a laptop, one audience screen (projector/TV).
- Russian and English UI (`src/i18n`, autodetected, override in Settings). Identifiers and docs in English.
- The audience screen is a **stage**: it never shows controls, answer hints or
  host-only state.
- The host screen is a **cockpit**: dense, readable at arm's length, always one
  click away from the next action.

Two modes, chosen automatically:

| Projector        | Operator layout                                                        |
| ---------------- | ---------------------------------------------------------------------- |
| closed           | Single-screen stage: large question, reveal gate, verdict buttons      |
| open / connected | Split cockpit: compact prompt, private answer card, docked verdict bar |

## 2. Brand

- Mint `#3DDC97` is the only action colour. The cat mark is brand identity, not
  a button.
- Brand chrome (cat mark + «MeowQuiz» wordmark) appears **only** on the loading
  splash and the main menu. Game screens, the board, questions, results, the
  editor and the projector — including its waiting screen — carry no logo.
- Dark is the default; light is a first-class theme. Both are WCAG AA against
  every derived layer, including custom canvases.

### Contrast roles and guard

`src/styles/tokens.test.ts` guards both Quiet themes against `bg`, `surface`, `raised`,
`sunken`, and the tinted backgrounds used by status badges, verdicts, notes, and links.
Normal and status text clear 4.5:1; control edges, focus rings, and the decorative brand
mark clear 3:1. Text/fill roles stay separate like `accentText`/`accent`:

| Role                      | Token(s)                                       | Dark min                  | Light min                 | Floor       |
| ------------------------- | ---------------------------------------------- | ------------------------- | ------------------------- | ----------- |
| Body / muted              | `text` `muted`                                 | 15.11 / 6.72              | 14.96 / 5.34              | 4.5         |
| Indicator dots (non-text) | `faint`                                        | 4.66                      | 4.65                      | 4.5 (guard) |
| Links / focus / controls  | `accentText` `focus` `control`                 | 9.65 / 12.96 / 9.65       | 4.83 / 4.83 / 4.83        | 4.5 / 3 / 3 |
| Status text               | `success` `danger` `warningText` `info`        | 8.31 / 5.66 / 9.31 / 7.14 | 6.40 / 5.41 / 4.76 / 5.36 | 4.5         |
| Filled actions            | `accentInk` on `accent`; `brandInk` on `brand` | 10.72 / 10.72             | 10.72 / 4.52              | 4.5         |
| Brand mark                | `brand`                                        | 9.65                      | 3.60                      | 3           |

`warning` is the amber accent (`#F2B544` in both themes) for fills, status dots, borders,
and translucent tints; it is not a text colour. `warningText` carries text such as the
host-note label: dark `#F2B544`, light `#8A5D0A` (5.20 on `bg`, 5.75 on `surface`). The
light host-note tint also clears AA for muted body text: 5.12.

Light fixes from the Quiet contrast audit:

| Token                                  | Before    | After     | Before -> after on `bg` / `surface` |
| -------------------------------------- | --------- | --------- | ----------------------------------- |
| `warningText` (was `warning` for text) | `#F2B544` | `#8A5D0A` | 1.66 / 1.83 -> 5.20 / 5.75          |
| `faint` light                          | `#928C82` | `#6C675E` | 3.02 / 3.34 -> 5.08 / 5.62          |
| `faint` dark                           | `#6F6A62` | `#8B857C` | 3.65 / 3.43 -> 5.35 / 5.04          |
| `muted` light                          | `#6B675F` | `#625E56` | 5.09 / 5.63 -> 5.83 / 6.45          |
| `brandInk` light on `brand`            | `#07130D` | `#020E08` | 4.36 -> 4.52                        |

Custom canvases choose a single ink per text role (`--text`, `--muted`, `--faint`,
`--warning-text`, `--accent-text`) that clears 4.5:1 against the canvas, all derived
opaque layers, and the host-note tint; `--control` and `--focus` clear 3:1 against the
opaque layers (`src/core/palette.ts`). Sampled canvases, including near-threshold
`#0078cf`, are guarded in `src/core/palette.test.ts`.
Raw colours remain banned outside `design/tokens.json` and the generated CSS.

## 3. Layout

- Base viewport 1280×720, minimum 960×540, target 1920×1080.
- Content max width 1560 px, 1800 px from 1700 px viewport width (a dedicated
  1920×1080 tier scales board values, headers, question text and the menu
  card); dialogs 520–680 px.
- Board: category headers are sunken, uppercase and muted; tiles are raised and
  turn accent on hover/focus; answered tiles are dashed with a check. The team
  on turn has a tinted, accent-edged scoreboard card. The docked verdict bar's
  space is always reserved on the board (`--verdict-reserve`) so nothing shifts.
- 44 px minimum targets, 2 px focus ring using `--focus`.
- The projector is `100dvh`, full-bleed; the question stage takes the whole
  screen between the eyebrow and the bottom score strip. It scales prompt, option
  and answer type from text length and uses a dense 5–6 option layout so the
  target viewports fit before and after reveal; the options grid widens to 86vw
  and collapses to one column at 640 px.
- Viewer board tiles keep a 48 px minimum row height (page scroll is the safe
  fallback when rows do not fit), and short portrait hides the footer scoreboard
  so the board never collapses. Long scoreboard names, score-dialog team names
  and the remote header use a two-line clamp plus a full-name `title` tooltip.
- The operator never scrolls horizontally at 960 px. Long prompts scroll inside
  their own column.

### Many teams (2-12)

`QUIZ_LIMITS.maxTeams` is 12 (`src/contracts/quiz.ts`). There are 12 `--team-N` tokens
(`design/tokens.json`, generated). The team dot is a numbered badge (the number is drawn by CSS from
`data-n`, so it never enters text or accessible names): colour is never the only cue (WCAG 1.4.1).
Above `DENSE_TEAMS` (6) the layout compacts deliberately instead of scrolling: the score strip
(board footer, question, projector) becomes a wrapping grid with smaller type (the projector ignores
presenter scale there); the host score rail becomes a grid of turn pickers (+-100 stays in the score
dialog and in «Команды»/«Teams»); the final standings become two columns with a smaller winner block.
Team setup, the score dialog and the team dialog scroll. Stepper buttons are 44x44.

### Team management (mid-game)

Every team has an immutable id (minted at creation; old saves get deterministic ids on load) that
scores, answer history, the current turn, undo records, results, connected-room commands and saved
sessions reference instead of array positions. The board and results screens carry a **«Команды» /
«Teams»** action separate from the score dialog; the phone operator opens the same dialog from the
room panel. It adds a zero-score team at the end of turn order (max 12 total), renames with unique
non-empty validation, changes the palette slot (the numbered team badge changes with the colour, so
colour is never the only cue), reorders active teams with explicit up/down controls while the
current team keeps the turn, adjusts scores by ±100, removes a team with no participation history,
and archives a team with history. Archived teams stay in the saved session with their answers,
scores and history, disappear from active play, the projector and live standings, and are restored
from the dialog's archive section. The projector follows every change live over the host sync and
connected room broadcasts. Restart drops archived teams and preserves active ids, names and colours.
Connected room clients and the room Worker deploy in lockstep: the team-aware view shape is not
backwards-compatible, so there is no negotiated `team_management` capability.

## 4. Stage hierarchy (projector)

| Stage    | Top                             | Body                                                                                                                                                                                          | Bottom             |
| -------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| waiting  | —                               | «Ожидание игры» + one hint line                                                                                                                                                               | —                  |
| board    | quiz title + `answered / total` | full-bleed grid                                                                                                                                                                               | turn chip + scores |
| question | —                               | `Тема · 200` eyebrow, prompt + media, 2-column options (2-6; dense 5-6, multi-correct marks every correct option); reveal uses option cards, with a text answer panel only for text questions | turn chip + scores |
| verdict  | —                               | full-screen green/red, thumb, `+N`, team                                                                                                                                                      | —                  |
| results  | —                               | quiz title eyebrow, winner spotlight, standings                                                                                                                                               | scores             |

No role label («Экран зрителей»), no quiz title and no brand on a live question.
The fullscreen toggle is a floating corner button that fades out unless the
window is hovered or the button is focused.

### Arena and phone remote compactness

- Arena audience (`ar-viewer`) 5–6 option questions use a compact 3-column grid
  on wide screens and 2 columns on phones, with inline distribution bars and
  counts. Option verdicts are icons with visually hidden localized labels.
- Arena results tables keep a wide `max-content` table inside a labelled,
  focusable horizontal scroll region; headers and numeric cells stay on one line
  and names wrap only at spaces.
- The phone remote reserves its action bar in a flex row below the scrollable
  stage, so the private answer card and timer scroll above the bar instead of
  sitting behind it.

## 5. Host cockpit

Shown when a projector is connected (`viewerConnected`):

- Prompt at 20–30 px in a left column; options as single-column cards.
- Right card «Только для ведущего» always contains the correct answer. Its state
  pill reads «Не видно зрителям» or «Открыто зрителям».
- Choice options carry a host-only check icon with a visually hidden «верный» label; a multiple-correct question marks every correct option and lets the host toggle the team's selected set before revealing, with a «набор совпал/не совпал» exact-set hint after reveal. Revealed choice/multi cards replace the duplicate answer panel; notes and the exact-set result stay in a compact block, while text questions keep the full answer panel.
- Editor type toggle offers Text / Choice / Multiple answers; a multi question presents checkboxes labelled for each correct option, add/remove/reorder/shuffle/TF controls, live validation errors and the shared en/ru copy. New multi questions bump the quiz to schema 3. The same schema-3 document opens in Arena and connected rooms; Arena players toggle choices and submit the set, connected remote operators toggle via `toggle_option` and reveal through the existing answer gate. Godot export warns that schema-3 quizzes, including multi questions, are not playable there.
- Options (2-6): always a 2-column grid on the projector and the operator screen; an odd last card spans both columns (`.options-grid > :last-child:nth-child(odd)`), the narrow breakpoint and the cockpit stay one column. Text wraps and is never clamped. Phone remote: one full-width list. Labels are Latin A-F in both languages (`OPTION_LETTERS`), keys 1-6.
- Controls live in the host card: «Показать ответ», «Верно +N», «Неверно».
- The host card shows optional per-question notes («Заметка ведущего»), written
  in the editor and never included in the audience payload.
- A host-controlled timer chip (`30–300 с`) can start, pause, resume and reset;
  the projector mirrors the same countdown above the turn chip.
- After a verdict the operator gets a **docked bar** (thumb, team, `+N`,
  «Отменить», «Дальше»), not a fullscreen takeover. The projector celebrates
  full-bleed and waits for «Дальше».
- The board adds a host rail: click a team to give it the turn, `±100` to fix a
  score without opening a dialog.

Keyboard: `Space` reveal, `1/2` verdict, `1–6` pick or toggle an option, `Esc` back,
`F10` open/close projector, `F11` host fullscreen, `Ctrl+S` save in the editor.

## 6. Settings

Six visual sections, no debug-form look:

1. **Внешний вид** — segmented `Система | Тёмная | Светлая`, motion switch, three
   colour pickers with «Авто» reset, panel opacity (55–100%), operator UI scale
   (80–140%).
2. **Игра** — question timer (off / 30–300 s), host-started.
3. **Экран зрителей** — live connection status, open/close/move action, monitor
   picker (native only, `Авто · второй экран` by default), fullscreen switch,
   projector text scale (80–200%).
4. **Фон сцены** — 16:9 preview with the real scrim, drag-and-drop or upload,
   remove, dim slider.
5. **Данные** — portable backup export/restore, storage stats, data folder
   (native only), path and portability state.
6. **Горячие клавиши** — compact two-column reference.

Switches are real `role="switch"` buttons; theme choice is a segmented control.

## 7. Media

- Inline tokens `[[img:<file>|<s|m|l>]]` in prompt, answer and every option.
- Editor inserts at the caret, offers S/M/L, shows a live preview for prompt,
  answer and options, and opens a lightbox on click in play screens.
- `.justquiz` is the portable single-quiz archive; it carries every referenced
  image. Full-data backup (`.mquiz`) carries all quizzes, media, wallpaper,
  settings and the saved session.

## 8. Motion & accessibility

- 120–240 ms ease-out; every animation is disabled by «Меньше движения» and
  `prefers-reduced-motion`.
- Dialogs are native `<dialog>` (focus trap, inert background, focus back to
  the opener). Every one spreads `useDialogDismiss` (`src/ui/components.tsx`): Esc and a backdrop
  click dismiss it, the backdrop only when press and release both land on it (selecting text in a
  field and releasing outside keeps it open). Only the top dialog receives either. A locked dialog
  ignores both and nudges its panel (flattened by reduced motion); destructive confirms are
  `role="alertdialog"` and focus «Отмена» first. No swipe gesture exists, none is added.
- Browser Back (the mouse Back button): an open dialog owns one history entry (`useDialogDismiss`
  `open`, `src/ui/navigation.ts`), so Back closes only the topmost one and closing it any other way
  pops the entry; Forward never reopens it. A locked dialog ignores Back like Esc. Every locked dialog
  says why in a visible `aria-live` line («Восстанавливаем резервную копию. Подождите.»); the shake
  alone is invisible under reduced motion. Locks are bounded by the operation (network calls time out
  after 30 s and clear the busy state), never by letting the dialog be abandoned mid-restore.

| Dialog                                                                            | Where                       | Esc / backdrop / browser Back                        | Locked while                                                        | Close control   |
| --------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------- | --------------- |
| Settings                                                                          | `screens/settings.tsx`      | closes                                               | backup / restore running (Esc/backdrop only; «Готово» still closes) | «Готово»        |
| Shortcuts sheet                                                                   | settings (nested)           | closes only itself                                   | never                                                               | «Закрыть»       |
| Confirm (`ConfirmDialog`: reset, finish, delete, leave, fork, promotion, recover) | `components.tsx`            | cancels (never confirms)                             | never; closes on every action                                       | «Отмена»        |
| Scores                                                                            | `score-dialog.tsx`          | closes                                               | never                                                               | «Готово»        |
| Teams (host + remote operator)                                                    | `team-dialog.tsx`           | closes                                               | never                                                               | «Готово»        |
| Sheet (devices, remote panel)                                                     | `sheet.tsx`                 | closes                                               | never                                                               | × in the header |
| Image lightbox                                                                    | `components.tsx`            | closes                                               | never                                                               | ×               |
| Library panel                                                                     | `library/library-panel.tsx` | closes                                               | sync running or import selection chosen                             | «Закрыть»       |
| Sign-out                                                                          | `library/library-panel.tsx` | cancels                                              | sign-out / sync running                                             | «Отмена»        |
| Verdict overlay                                                                   | `screens/verdict.tsx`       | not a `<dialog>`: timed screen with its own «Дальше» | —                                                                   | «Дальше»        |

The editor has no text-input dialog (its fields are inline and guarded by the existing confirms),
so no dialog holds unsaved text today; a new one must pass its dirty state as `locked`.

- The answer never exists in the audience payload before reveal; this is
  enforced by the discriminated `SessionView` type and Playwright. For multiple-correct questions the audience view carries `pickedOptions` while open and adds `correctOptions` only on reveal; Arena exposes `correctIndexes` only after reveal.
- Custom colours are contrast-guarded across canvas, layers, and host-note tint; sampled canvases are unit-tested.

## 8a. Navigation

Real URLs (no hash) from the table in `src/ui/routes.ts`: `/` home, `/library` quiz list (editor
with no quiz open), `/editor/<ref>` (`ref` = immutable local quiz id or cloud uid; legacy
title-derived ids keep an opaque FNV hash matched by hashing the old-id keys of `quiz-aliases.json`
after migration, never titles),
`/setup`, `/play`, `/remote`; `/viewer` stays its own HTML entry. The audience window never uses
the router. Settings and every dialog have no URL. History state holds only counters
(`{mq, idx, layers}`); URLs and state never carry credentials, questions, answers, team names or titles.

| From               | Browser Back / Forward                                                             |
| ------------------ | ---------------------------------------------------------------------------------- |
| open dialog        | closes the topmost dialog only                                                     |
| editor             | saves pending changes, then returns; a failed save stays and offers «leave anyway» |
| setup              | previous page                                                                      |
| running local game | «Выйти из игры? Ваш прогресс сохранён» (Продолжить игру / Сохранить и выйти)       |
| results            | leaves; the finished game stays saved                                              |
| `/remote` room     | «Выйти из пульта?»: the room stays open                                            |
| home               | normal browser navigation                                                          |

Back/Forward never change game progress: opening a question, reveal, scoring and next question keep
the single `/play` entry; Undo stays the only reversal. Forward never re-enters a game that is not
in memory (stale `/play` and `/setup` entries go home). Reload on `/play` restores the saved game
(home if none); an unknown `/editor/<ref>` opens `/library` with a notice. The app's own Menu/Back
buttons are the same history step as the browser's, and the in-game Menu asks the same leave question.
Editor limits: unsaved edits are protected by a `beforeunload` prompt and a best-effort save when
the page is hidden; there is no local draft journal (a draft is whole question texts), so a write
killed by an unload can still lose the last edits. A save that finishes while the user types keeps
the newer text and leaves it dirty. Browser Back after a reload on `/play` is a full page load of
the previous entry (the game is saved), so it does not ask.

## 9. Do not

- Do not reintroduce the logo on game, editor or projector screens (the menu is
  the only screen besides the splash that carries it).
- Do not show a fullscreen verdict on the operator while the projector is open.
- Do not make the audience window interactive beyond fullscreen.
- Do not add a UI framework, icon pack or CSS-in-JS; plain CSS + tokens + inline
  SVG icons are the system.

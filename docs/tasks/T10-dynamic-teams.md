# T10 — Dynamic team management

**Status:** implemented on `feat/dynamic-teams`, ready for final gate.

- Base: `12d5d8ff56677ee81d0b83f43e8bcd137d659d29` (`origin/main`)
- Feature commit: `38ba530319ae8f07ed2eba002c9b279b51620650` (`feat(teams): dynamic team management with stable ids`)
- This handoff commit is the branch tip; push `feat/dynamic-teams` to `origin` without opening a PR.

## Done

- **Stable ids:** every team has an immutable `id` minted at creation (`team-1`…); state,
  `SessionView`, `answerHistory`, `currentTeamId`, undo records, results, room commands and room
  seeds reference ids. Old sessions/seeds without ids (or with legacy `currentTeamIndex` /
  `lastUndo.teamIndex`) load deterministically and save stable ids. Colours persist.
- **Core rules:** add (zero score, appended to turn order, max 12 total), rename (unique, non-empty,
  whitespace/invisible cleaned), recolor (palette slot 0–11), move up/down (swaps active neighbours,
  current turn stays on its id), adjust score by id, remove only teams with no participation
  history (total stays ≥2), archive only teams with history (at least one active remains), restore
  from archive, undo across roster changes (archived targets restore their score/history and the
  next active team takes the turn). Finished results remain correct across edits; archived teams
  stay out of active play, `SessionView`, projector and standings while their history is kept.
- **UI:** board/results host action **«Команды» / «Teams»** separate from the score dialog; new
  `src/ui/team-dialog.tsx` shared with the phone operator from the room panel. Quick ±100 rail
  stays for ≤6 active teams; >6 shows a compact dense rail with a hint pointing to the dialogs.
  Native dialog, 44px targets, RU/EN copy, numbered `TeamDot` badges, mobile 12-team layout fits
  375×667 and 1280×720 including open projector rail; no raw colours.
- **Connected rooms:** new commands `add_team`, `rename_team`, `set_team_color`, `move_team`,
  `remove_team`, `archive_team`, `restore_team`; `adjust_score`/`set_turn` keyed by `teamId`;
  public views strip archived teams; privileged `priv.session` keeps active+archived state;
  seed carries `teamIds`, `colorIndexes`, `archived`, `currentTeamId`, `answerHistory` while
  legacy `currentTeamIndex` remains accepted. Team management is not a negotiated capability:
  the SessionView/session/seed shapes changed incompatibly, so the room Worker and web client
  deploy in lockstep. Viewer and inactive-device auth unchanged and tested.
- **Persistence/docs:** `docs/SAVE_FORMAT.md` documents ids, `currentTeamId`, `answerHistory`,
  archive/restore, add/remove rules, connected seed and additive legacy loading; `docs/DESIGN.md`
  documents the Teams dialog and dense-rail hint. Backups round-trip `session.json` verbatim.
- **Tests added:** core session/commands, persistence + backup round-trip, old-save compatibility,
  room protocol + connected room commands/auth, Playwright host management/projector/undo/reload/
  12-team layouts at 375×667 & 1280×720, connected phone-operator + TV + reload.

## Pending / known issues

- Final complete gate (`bun run check`, `bun test src ./library/ ./tools/ ./rooms/`,
  `bun run build`, `npx playwright test --workers=2`, `bun run e2e:connected`) is run on this
  committed tip by the worker; record its result in the hand-back report.
- `GameSession.currentTeamIndex` remains a derived read-only getter for old callers/tests; no
  persisted state or protocol uses it.
- An archived team cannot hold the turn; if undo's target team was archived, its score/history is
  restored and the turn goes to the next active team in order.
- Likely merge-conflict files with concurrent PR #61 (arena/public library):
  `src/ui/operator.tsx`, `src/i18n/en.ts`, `src/i18n/ru.ts`, possibly `src/ui/screens/board.tsx` /
  `results.tsx` and `src/styles/base.css` / `play.css`; all edits were kept localized/minimal.

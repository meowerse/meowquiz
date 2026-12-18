# Accessibility audit

Scope: menu, editor, team setup, board, question, verdict (full-screen and docked), viewer/projector,
results, settings/data, library panel and sign-out, public library/discover and moderation, Arena
setup/live/results, and the phone remote. The earlier pass left visual tokens, CSP, Trusted Types,
offline behaviour and bundle budget unchanged; the Quiet contrast follow-up below updates only
contrast tokens, one warning-text CSS reference, and the contrast guards.

## Existing coverage kept

- Axe WCAG A/AA scans on menu, settings tabs, editor, setup, board, question, reveal, verdict,
  presenter mode, results and projector at 1280/1920 and 320/390/844 phone sizes; English scans;
  dynamic teams, settings/confirm dialogs and Arena results at phone/desktop sizes.
- 44×44 touch targets, 320 px overflow, 960/1280/1920 geometry, themes, reduced motion and
  `prefers-reduced-motion`, projector answer redaction, verdict focus trap/restoration, modal
  Esc/backdrop/browser Back and locked-dialog announcements.
- Static colour guard (`bun tools/check-colours.ts`) plus token tests own contrast and raw-colour
  bans; the Quiet contrast follow-up expands those token checks (see `docs/DESIGN.md` §2).

## Fixes in this pass

- **Menu skip link** now moves real focus to the main menu panel (`tabindex="-1"` target, no focus
  ring around the panel), not just scroll position.
- **Editor category tabs** are a complete ARIA tablist: roving `tabindex`, `aria-controls`, an
  `id`/`aria-labelledby` tabpanel, and ArrowLeft/ArrowRight/Home/End keyboard movement. The editor
  screen receives focus when opened from the menu.
- **Screen-entry focus** after SPA navigation: editor, results and public library focus their main
  landmark when nothing else holds focus. A closing dialog that briefly retains focus is waited out
  with bounded animation-frame retries until it releases focus, instead of stealing focus from a
  user control.
- **Settings switches** use `aria-labelledby` + `aria-describedby` so visible hints are announced
  without polluting the switch name; Space toggles and the shortcuts dialog relies on native
  `<dialog>` focus return to its opener.
- **Timers**: operator, projector and Arena countdowns expose `role="timer"` with
  `aria-live="off"`; operator pause/resume works from the keyboard, and paused time stays put.
- **Full-screen verdict** dialog is named by its headline and described by the award and team, so a
  screen reader hears the score as well as correct/incorrect.
- **Score edits** in the score dialog, team dialog and host rail use polite, atomic live updates
  that include the team name; the results screen receives focus after finishing early.
- **Form errors**: team rename and Arena nickname errors are linked to their inputs with
  `aria-invalid` + `aria-describedby`. Team rename keeps `role="alert"`; Arena nickname validation
  stays visible and described without an assertive alert while typing.
- **Live feedback**: persistent polite status regions for operator/library/editor notices and Arena
  results, so notices inserted after a save/error/copy are announced rather than mounted with text.
  Editor notices include option removal and restore inside the persistent status region.
- **Public library** root is a `<main>` landmark, receives focus on entry and hides its programmatic
  focus ring; its discover screen is tested axe-clean at 320 px.

## Compactness and projector pass

- Viewer board tiles are `role="img"` with the theme, value and answered status
  in their accessible name, fixing `aria-prohibited-attr` on answered tiles at
  320/390/desktop; tiles keep a 48 px floor and short portrait hides the dense
  footer scoreboard instead of crushing the grid.
- The projector scales long prompts, dense/5–6 options and text answers to fit
  960×540, 1280×720, 1920×1080, 390×844 and 320×640 without page scroll; options
  become one column at 640 px, and choice/multi reveals no longer duplicate the
  answer text already marked on the cards (notes and exact-set results remain).
- Arena audience dense options use compact columns with inline distributions and
  icon-only verdicts carrying visually hidden labels; the results table is a
  labelled, focusable `region` with horizontal scrolling and space-only name
  wrapping.
- The phone remote action bar reserves its own layout row with safe-area bottom
  padding, so it never covers the private answer card or timer at 390 or 1280.
- Long scoreboard names, score-dialog names and the remote header keep full-name
  `title` tooltips and a two-line clamp; host option check tags are icon-only
  with screen-reader text. Russian copy uses «набор» consistently, English uses
  Correct/Incorrect, and host notes use «Заметка ведущего» / Host note.

## Tests added

- `e2e/a11y-keyboard.spec.ts`: skip link, editor tablist keyboard semantics, switch description and
  keyboard toggle, shortcuts-sheet focus return, timer roles/pause/resume, verdict description,
  team-error association, results focus (including delayed dialog close) and score announcements,
  persistent editor save and option-removed live regions.
- `e2e-library/a11y.spec.ts`: public discover main landmark, entry focus, 320 px fit and axe clean.
- `e2e-connected/arena.spec.ts`: non-assertive invalid nickname association and non-live Arena
  timer.
- `e2e/compactness.spec.ts`: ru/en projector fit for long 4/5/6-option and text questions at all
  five target viewports before/after reveal, viewer board min-height/axe answered labels at
  320/390/1280, dense scoreboard and score-dialog tooltips/clamps.
- `e2e-connected/compactness.spec.ts`: ru/en Arena audience 6-option layout, setup select/import
  controls, remote bar non-overlap at 390/1280, and Arena results table scroll/word-wrap checks at
  390/320.

## Quiet contrast follow-up

- Light `warning` text moved to a separate `warningText` token: the amber `warning` accent
  stays for fills, dots, borders, and tints; warning text, host notes, and warning badges
  clear 4.5:1 on their actual backgrounds. The host-note label now uses `--warning-text`.
- `faint` now clears 4.5:1 on every opaque layer in both themes (and custom canvases nudge
  it to 4.5:1); light `muted` and `brandInk` values were nudged to close the tint and
  brand-fill gaps without changing hue.
- `src/styles/tokens.test.ts` guards text/status roles on all four opaque layers, status
  and accent tints used by the UI, fill ink pairs, and 3:1 control/focus/brand edges for
  both themes. `e2e/a11y.spec.ts` adds a light-theme axe pass over the editor, a rendered
  host note, and results.

## Remaining owner / hardware checks

- Real screen-reader passes (NVDA on Windows, VoiceOver on macOS/iOS, TalkBack on Android) are not
  possible in headless Chromium here; automated role/name/description assertions are the proxy.
- Physical projector overscan, Tauri second-monitor fullscreen, high-contrast/forced-colors and
  200% OS zoom on real devices remain owner checks.
- WebKit/Firefox reduced-motion and picker quirks are covered by the existing cross-browser scripts,
  not by this Linux Chromium run.

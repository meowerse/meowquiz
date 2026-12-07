# T3 — Split host cockpit

**Status:** shipped in 0.3.

## Owned files

- `src/ui/screens/question.tsx`, `src/ui/screens/board.tsx`
- `src/ui/screens/verdict.tsx` (`VerdictBar`)
- `src/ui/operator.tsx`
- `src/core/session.ts` (+ test)
- `src/styles/base.css` (cockpit / rail / verdict bar)

## Delivered

- When a projector is connected the operator renders `host-cockpit`: compact
  prompt, single-column options with a host-only «верный» tag, and an always
  visible «Только для ведущего» answer card with
  «Не видно зрителям» → «Открыто зрителям».
- Text questions can be judged without revealing; the projector still gets the
  full verdict.
- Verdict on the operator is a docked bar with thumb, team, `+N`, «Отменить» and
  «Дальше»; it never replaces the board.
- Board host rail: click a team to pass the turn, `±100` to fix a score.
  `GameSession.setCurrentTeam` persists the turn in `session.json`.

## Acceptance

- E2E `split.spec.ts`: private answer visible to host only; reveal flips the
  pill; operator verdict bar + full-bleed projector verdict; rail changes turn
  and score.
- Unit: `setCurrentTeam` validates indices and survives a state round trip.

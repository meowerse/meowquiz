# T2 — Projector stage

**Status:** shipped in 0.3.

## Owned files

- `src/ui/screens/viewer.tsx`, `src/ui/screens/verdict.tsx`
- `src/styles/base.css` (viewer sections)

## Delivered

- Waiting screen: cat mark + `MeowQuiz` + «Ожидание игры», centered.
- Board: quiz title and `answered / total`; question: no topbar, no brand, no
  quiz title; results: small quiz-title eyebrow.
- Verdict is full-bleed `100dvh` on the projector (no topbar, no rounded box).
- One floating fullscreen control: hidden while fullscreen, revealed on
  hover/focus, true on/off toggle via `viewer_is_fullscreen`.

## Acceptance

- E2E: question stage has no `.viewer-topbar`, no brand text and no quiz title;
  verdict bounding box matches the viewport; board keeps the quiz title.
- Probe: no horizontal overflow at 960×540.

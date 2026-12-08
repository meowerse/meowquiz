# MeowQuiz mark v2: exploration notes

Final: `final.svg`, a bold question mark whose hook is a cat head, round dot.
Built by `qmark.py` (`python3 qmark.py` rewrites `final.svg`; pass
`out.svg key=value ...` to try variants). Sheet: `render.sh` -> `contact-sheet.png`
(dark / light / app tile at 512, 128, 32, 16 and 16 at x6). Rasters:
`export.sh`. Concept files were removed once the owner chose; this file is the
record.

## Why v1 failed

Generic mascot head (blob + two triangles), the "?" pasted on as an ink
sticker, no internal structure, ears with a convex kink where they meet the
head, and a 16 px read of "green square with a smudge".

## Round 1: six directions

- M monogram, peaks as ears: read as a house with an arched door. Killed.
- "?" whose hook carries ears: clearest quiz + cat idea; ears thin and horn-like. Kept.
- minimal face in a head: competent but a generic cat emoji, no quiz. Killed.
- circle head + ears + speech tail + small "?": three ideas at once, busy. Killed.
- sitting cat curling into a "?": read as "b"; noise at 16 px. Killed.
- ring "Q" with ears: strongest silhouette, but the round tail on the 45 deg radius made it a magnifying glass. Kept to fix.

## Rounds 2-6: refine both survivors

- ?-cat: wider ear bases stopped the devil-horn read.
- Q-cat: tail started inside the counter (a letter, not a handle); ears rebuilt
  with the outer edge tangent to the head circle and a fixed apex angle, so
  they grow out of the head with no kink, one tip radius everywhere. This
  construction became the house method.
- Killed on the way: double-tangent ears (head turns into a shield), cat-tail
  Q (noise at 16 px), butt-cut tail (vanishes at 16 px).

## Rounds 7-9: owner picks the ?-cat

The owner chose the "?" with cat ears and a round dot (the round-6 sheet's
runner-up). It was rebuilt with the tangent-ear method:

- A sharp or soft triangular "nose" dot was tried; the owner prefers the round dot. Dropped.
- Upright narrow ears (20 deg) and short ears read as nubs at 32 px. Ears set
  wider (32 deg) and taller (1.52 x the head radius) with a 60 deg apex, which
  also deepens and flattens the notch between them: they read as ears at 32 px,
  like the owner's pick, without its kinks.
- Hook radius 13.5 with an 11.5 stroke (before fitting): bold, and the hook's
  counter stays open at 32 px.
- Stem-to-dot gap 5.5 units: at 16 px (favicon, 90%) the dot stays a separate
  pixel block. A bigger gap forced the glyph smaller and thinner.
- Everything is fitted to y 2.5-61.5 of the 64 box, centred on x = 32.

## Why it won

One idea: the question mark is the cat. Quiz reads first (a "?" is
universal), cat second. One colour, one stroke, one tip radius, no pasted
parts.

Honest weaknesses: the glyph is tall and narrow, so it fills only about half
the width of a square tile; at 16 px the ears are 1-2 px bumps, legible as
ears only because the "?" carries the read. The Q-cat had the stronger
16 px silhouette but needed the name to read as "quiz".

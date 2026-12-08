# MeowQuiz mark v2: exploration notes

Final: `final.svg` (Q-cat). Runner-up: `runner-up.svg` (?-cat).
Construction source: `qcat.py` (writes `final.svg`), sheet: `render.sh`,
raster export: `export.sh`. Sheet: `contact-sheet.png` (dark / light / app
tile; 512, 128, 32, 16 and 16 at x6).

## Why v1 failed

Generic mascot head (blob + two triangles), the "?" pasted on as an ink
sticker, no internal structure, ears with a convex kink where they meet the
head, and a 16 px read of "green square with a smudge".

## Round 1: six directions

- `a-mhead` M monogram, peaks as ears: reads as a house with an arched door. Killed.
- `b-qcat` "?" whose hook carries ears: the clearest quiz+cat idea; ears thin, horn-like, lost at 16 px. Kept.
- `c-face` minimal face in a head: competent but generic cat emoji, no quiz. Killed.
- `d-bubble` circle head + ears + speech tail + small "?": three ideas, busy, tail clumsy. Killed.
- `e-sitting` sitting cat curling into a "?": reads as "b"; noise at 16 px. Killed.
- `f-qring` / `g-qeyes` ring "Q" with ears: strongest silhouette, but the round-capped tail on the 45 deg radius makes it a magnifying glass ("search"). Kept to fix.

## Rounds 2-3: refine survivors

- `b2`/`b3`/`b4`: wider ear bases stop the devil-horn read; at 16 px the 2-unit stem/dot gap fuses, the ears become a bump. Works large, weak small.
- `f2`/`f4`/`f5`: tail moved to start inside the counter (letter, not handle). Still pasted ears: visible kink where triangles meet the ring.
- `f3` cat-tail curl as the Q tail: cute, asymmetric, noise at 16 px. Killed.
- `f6` butt-cut tail: tail vanishes at 16 px, reads as "o" with ears. Killed.

## Rounds 4-6: build the ears from the ring (`qcat.py`)

- Double-tangent ears (q1-q5, files not kept): no kink, but the head becomes a shield/badge. Killed.
- Outer ear edge tangent to the head circle, inner edge at a fixed 50 deg apex,
  every convex corner the same radius (shape inset by 2, then fill + 4-unit
  round stroke): ears grow out of the head (q6-q10, only q8 kept).
- `q11` = q8 with a larger counter (Ri 12): clearer hole at 16 px. `q12`
  (taller ears) and `q13` (steeper, longer tail) were heavier for no gain.
- Final = q11 nudged up 0.5 for optical centre (bbox centre 31.9, 31.8).

## Why the final won

One idea: the cat's head is the letter Q of Quiz. One ring, two ears, one
tail, one corner radius, one colour. It is the only concept whose outer
silhouette (round head, two upright ears, a notch at bottom-right) still
reads as a cat at 16 px, and it fills a square tile where the tall "?" leaves
half of it empty.

Honest weakness: the quiz reading relies on "Q" for Quiz, which a viewer
who does not know the name may not connect; the "?" runner-up is universal
but does not survive 16 px. The tail can still evoke a search handle at a
glance, softened by starting it inside the counter and keeping it short.

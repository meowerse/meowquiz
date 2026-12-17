# MeowQuiz brand

MeowQuiz is a **working app**, not a marketing page. Screens are quiet, dense and
functional; the only copy is the label a host needs to act.

## Name

**MeowQuiz** — one word, camel case, always in Latin. Do not write “QuizMeow”,
“Meow Quiz” or “MEOWQUIZ” in body copy.

## Mark

The mark is a bold question mark whose hook is a cat's head: two ears grow
tangent out of the hook, the dot is round. One flat colour, one stroke weight,
one tip radius, no gradients; at 16 px it is a bold "?" whose ears shrink to 1–2 px bumps.
Source of truth: `design/logo/v2/final.svg`, built by
`design/logo/v2/qmark.py`; the exploration is recorded in
`design/logo/v2/NOTES.md`.

| Token | Dark      | Light     |
| ----- | --------- | --------- |
| Mark  | `#3DDC97` | `#178A5E` |

The mark is decorative: `aria-hidden`, never the only label for a control.

## Action colour

Meow mint is the single action/brand accent, in both themes, with dark ink:

| Token                       | Dark      | Light     |
| --------------------------- | --------- | --------- |
| `accent` (fill)             | `#3DDC97` | `#3DDC97` |
| `accentInk` (text on fill)  | `#07130D` | `#07130D` |
| `accentText` (links)        | `#3DDC97` | `#14734F` |
| `control` (borders, radios) | `#3DDC97` | `#14734F` |
| `focus`                     | `#7CF7C4` | `#14734F` |

Never put white text on mint; it fails AA. Success keeps its own emerald and
check icon so “correct” never relies on colour alone.

## Canvas

Quiet Stage, dark by default:

| Token     | Dark      | Light     |
| --------- | --------- | --------- |
| `bg`      | `#0B0C0F` | `#F7F3EC` |
| `surface` | `#121419` | `#FFFFFF` |
| `raised`  | `#191C23` | `#FFFFFF` |
| `text`    | `#F4F1EA` | `#15161A` |
| `muted`   | `#A7A29A` | `#625E56` |
| `faint`   | `#8B857C` | `#6C675E` |

Type: **Golos Text** (bundled). One accent, no gradients, no glow, no glass.

## Voice

- Russian, short labels: «Начать игру», «Команды», «Ответ», «Скорость».
- No marketing lines on app screens, no “Викторина для своих”, no explanatory
  paragraphs under controls.
- Empty states are one sentence: «Ожидание игры», «Набор не выбран».
- The mark (with the «MeowQuiz» wordmark) appears only on the loading splash and
  the main menu; game chrome, the editor and the projector do not repeat the logo.
- The projector shows only the game: quiz title, question/board, score, and the
  host-controlled green/red verdict screen.

## Files

- `public/favicon.svg` — mint ?-cat at 90% of the dark `#0B0C0F` rounded tile, sharp at 16–64 px.
- `public/icon-192.png`, `public/icon-512.png` — PWA icons, mark at 80% of the dark tile (maskable-safe).
- `src-tauri/icons/icon.ico` — Windows icon, 16/24/32/48/64 (mark at 90%) and 128/256 (80%).
- `src-tauri/icons/*.png` — same tile at 32 (90%), 128, 256 and 512 px (80%).
- `assets/branding-catuser.png` — mark alone on transparent, 256 px.
- `src/ui/icons.tsx` — `BrandMark`, inline SVG with the same paths, coloured by `currentColor`.
- Rebuild all rasters with `design/logo/v2/export.sh` (rsvg-convert + ImageMagick).

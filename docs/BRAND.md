# MeowQuiz brand

MeowQuiz is a **working app**, not a marketing page. Screens are quiet, dense and
functional; the only copy is the label a host needs to act.

## Name

**MeowQuiz** — one word, camel case, always in Latin. Do not write “QuizMeow”,
“Meow Quiz” or “MEOWQUIZ” in body copy.

## Mark

The mark is a flat mint cat head (two pointed ears) with an ink question mark
cut into the face: a cat that asks. One shape, no gradients; it stays legible
at 16 px. Source of truth: `design/logo/candidate-1.svg` (the other concepts
are kept there as rejected alternatives).

| Token                    | Dark      | Light     |
| ------------------------ | --------- | --------- |
| Mark                     | `#3DDC97` | `#178A5E` |
| Mark ink (question mark) | `#07130D` | `#07130D` |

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
| `muted`   | `#A7A29A` | `#6B675F` |

Type: **Golos Text** (bundled). One accent, no gradients, no glow, no glass.

## Voice

- Russian, short labels: «Начать игру», «Команды», «Ответ», «Скорость».
- No marketing lines on app screens, no “Викторина для своих”, no explanatory
  paragraphs under controls.
- Empty states are one sentence: «Ожидание игры», «Набор не выбран».
- The mark appears only on the loading splash; game chrome, the editor and the
  projector do not repeat the logo.
- The projector shows only the game: quiz title, question/board, score, and the
  host-controlled green/red verdict screen.

## Files

- `public/favicon.svg` — mint cat head + “?” on the dark tile, sharp at 16–64 px.
- `public/icon-192.png`, `public/icon-512.png` — PWA icons, mark at 80% of the dark `#0B0C0F` tile (maskable-safe).
- `src-tauri/icons/icon.ico` — Windows icon, 16/24/32/48/64/128/256.
- `src-tauri/icons/*.png` — same tile at 32, 128, 256 and 512 px.
- `assets/branding-catuser.png` — mark alone on transparent, 256 px.
- `src/ui/icons.tsx` — `BrandMark`, inline SVG locked to the same shape.

# MeowQuiz brand

MeowQuiz is a **working app**, not a marketing page. Screens are quiet, dense and
functional; the only copy is the label a host needs to act.

## Name

**MeowQuiz** — one word, camel case, always in Latin. Do not write “QuizMeow”,
“Meow Quiz” or “MEOWQUIZ” in body copy.

## Mark

The cat is mint, matching the existing `catuser` artwork and app icon.

| Token                 | Dark      | Light     |
| --------------------- | --------- | --------- |
| Mark                  | `#3DDC97` | `#178A5E` |
| Mark ink (eyes/mouth) | `#1A1206` | `#1A1206` |

The mark is decorative: `aria-hidden`, never the only label for a control.

## Action colour

Amber is the single action/brand accent, in both themes, with warm dark ink:

| Token                       | Dark      | Light     |
| --------------------------- | --------- | --------- |
| `accent` (fill)             | `#F5B544` | `#F5B544` |
| `accentInk` (text on fill)  | `#1A1206` | `#1A1206` |
| `accentText` (links)        | `#F5B544` | `#8A5A12` |
| `control` (borders, radios) | `#F5B544` | `#8A5A12` |
| `focus`                     | `#FFD479` | `#8A5A12` |

Never put white text on amber; it fails AA. Never use mint as a second action
colour — green is reserved for “correct”.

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
- The projector shows only the game: brand mark, quiz, question/board, score.

## Files

- `public/favicon.svg` — mint cat, sharp at 16–64 px.
- `public/icon-192.png`, `public/icon-512.png` — PWA icons from the cat artwork.
- `src-tauri/icons/icon.ico` — Windows executable/installer icon.
- `src/ui/icons.tsx` — `BrandMark`, inline SVG locked to the same shape.

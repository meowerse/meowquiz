# Quiet Stage — Design System Specification (`justgame`)

**Quiet Stage** is the visual and interaction system for **justgame**, a Russian-language quiz game for 2–5 teams built on Godot 4.7.2 (`1280×720` base viewport, `960×540` minimum, `1920×1080` target projection, `canvas_items` + `expand`).

This document is self-contained: a designer or screen engineer can implement any screen, dialog, or presenter view from this specification alone.

---

## 1. Product Context & Visual Direction

### Who looks at the screen

`justgame` is played in a room: **one host** operates the interface on a laptop/desktop while **2–5 teams** read the board, question, and scoreboard from **3–5 metres away** (projector or TV).

That creates two hard requirements:

1. **The board and question are the stage.** Chrome, navigation, settings, and secondary labels must step back into hairline structure and muted ink.
2. **Every number and prompt must read cleanly from across a room.** Confidence comes from scale, weight, alignment, and generous negative space — never from glowing boxes or decorative gradients.

### Direction: "Quiet Stage"

Editorial minimalism with Apple clarity and Material 3 tonal discipline, stricter and warmer:

- **Warm near-black canvas** (`#0B0C0F`) in dark mode, **warm paper** (`#F7F3EC`) in light mode.
- **Warm off-white ink** (`#F4F1EA`) and **one amber action accent** (`#F5B544` in both themes, with warm ink `#1A1206`). Links use `#8A5A12` on light paper for AA. The mint cat mark is brand identity, not an action colour.
- **Hairline structure** (`1px` borders), **zero card shadows**, **four disciplined radii** (`8 / 10 / 12 / 16`), **big confident type** (`Golos Text`).

---

## 2. Colour System (`DesignPalette`)

Implemented in `res://src/ui/theme/design_palette.gd` (`class_name DesignPalette`). Screens must never invent hex colours; all fills, borders, hover/pressed shifts, and tinted states derive from `DesignPalette` and `ThemeFactory`.

MeowQuiz keeps the same Quiet Stage palette in [`design/tokens.json`](../design/tokens.json) and generates `src/styles/tokens.gen.css`. Graphite/neon presets are not shipped: the product identity is one amber accent on warm charcoal or warm paper.

### 2.1 Dark Mode (Shipped Default)

| Token        | Hex       | Role                                                                               | Contrast vs `bg`          | Contrast vs `surface` |
| ------------ | --------- | ---------------------------------------------------------------------------------- | ------------------------- | --------------------- |
| `bg`         | `#0B0C0F` | Canvas / stage backdrop                                                            | —                         | —                     |
| `surface`    | `#121419` | Primary cards, panels, secondary buttons                                           | 1.06:1                    | —                     |
| `raised`     | `#191C23` | Board tiles, choice cards, dialogs, popups                                         | 1.15:1                    | 1.08:1                |
| `sunken`     | `#08090C` | Inputs (`LineEdit`, `TextEdit`, `OptionButton`), recessed panels, item lists       | —                         | —                     |
| `line`       | `#262A33` | 1px hairline borders, dividers, tracks                                             | 1.38:1                    | 1.30:1                |
| `text`       | `#F4F1EA` | Primary ink (body, headlines, tile values)                                         | **17.34:1**               | **16.33:1**           |
| `muted`      | `#A7A29A` | Secondary ink (subtitles, eyebrows, inactive tabs, hints)                          | **7.71:1**                | **7.26:1**            |
| `faint`      | `#6F6A62` | Placeholders, disabled cues, subtle metadata                                       | 3.77:1                    | 3.55:1                |
| `accent`     | `#F5B544` | Single brand accent (primary CTA, active underline, hover border, score highlight) | **10.78:1**               | **10.16:1**           |
| `accent_ink` | `#1A1206` | Ink on `accent` fill (`PrimaryButton`)                                             | **10.22:1** (vs `accent`) | —                     |
| `success`    | `#57C99B` | Correct answer, playable status                                                    | 9.54:1                    | **8.98:1**            |
| `danger`     | `#F06A6A` | Wrong answer, destructive actions                                                  | 6.50:1                    | **6.12:1**            |
| `warning`    | `#F2B544` | Draft / caution badge                                                              | 10.67:1                   | 10.05:1               |
| `info`       | `#7AA7FF` | Neutral informational status                                                       | 8.20:1                    | **7.72:1**            |
| `focus`      | `#FFD479` | 2px keyboard focus ring                                                            | 13.79:1                   | 12.99:1               |

### 2.2 Light Mode

| Token         | Hex       | Role                                                                   | Contrast vs `bg`          | Contrast vs `surface` |
| ------------- | --------- | ---------------------------------------------------------------------- | ------------------------- | --------------------- |
| `bg`          | `#F7F3EC` | Warm paper canvas                                                      | —                         | —                     |
| `surface`     | `#FFFFFF` | Primary cards, panels, secondary buttons                               | 1.11:1                    | —                     |
| `raised`      | `#FFFFFF` | Board tiles, choice cards, dialogs                                     | 1.11:1                    | —                     |
| `sunken`      | `#EFE9DE` | Inputs, recessed panels, item lists                                    | —                         | —                     |
| `line`        | `#E1D9CC` | 1px hairline borders, dividers                                         | 1.26:1                    | 1.39:1                |
| `text`        | `#15161A` | Primary ink                                                            | **16.35:1**               | **18.08:1**           |
| `muted`       | `#6B675F` | Secondary ink                                                          | **5.09:1**                | **5.63:1**            |
| `faint`       | `#928C82` | Placeholders, subtle metadata                                          | 3.06:1                    | 3.38:1                |
| `accent`      | `#F5B544` | Amber action fill with warm dark ink                                   | —                         | —                     |
| `accent_ink`  | `#1A1206` | Warm ink on the amber fill                                             | **10.22:1** (vs `accent`) | -                     |
| `accent_text` | `#8A5A12` | Links and accent text on light paper                                   | **5.35:1**                | **5.91:1**            |
| `control`     | `#8A5A12` | Hover/focus borders, radios, sliders (3:1 UI floor)                    | **5.35:1**                | **5.91:1**            |
| `success`     | `#1F7A5C` | Correct answer, playable status                                        | 4.74:1                    | **5.25:1**            |
| `danger`      | `#B3261E` | Wrong answer, destructive actions                                      | 5.91:1                    | **6.54:1**            |
| `warning`     | `#F2B544` | Warning accent (pair with dark ink or icon, never small text on white) | —                         | —                     |
| `info`        | `#2457C5` | Informational status                                                   | 5.85:1                    | **6.47:1**            |
| `focus`       | `#8A5A12` | 2px keyboard focus ring                                                | 5.36:1                    | 5.93:1                |

### 2.3 Auto Mode, Custom Backgrounds & Panel Opacity

- **`DesignPalette.palette_for(mode, background, accent, opacity)`**:
  - `mode = "auto"`: checks WCAG relative luminance of `background`; `< 0.18` selects dark mode, `>= 0.18` selects light mode. Omitted background (`alpha == 0`) defaults to dark mode.
  - **Canvas guardrail**: custom backgrounds are nudged toward `DARK_BG` / `LIGHT_BG` until both `text` and `muted` reach `>= 4.5:1`.
  - **Accent guardrail**: custom accents are nudged until `accent` reaches `>= 3.0:1` against both `bg` and `surface`, and `accent_ink` automatically selects `#1A1206` or `#FFFFFF` (whichever yields higher contrast, mathematically `>= 4.58:1`).
  - **Panel opacity (`with_opacity(alpha)`)**: reduces alpha **only** on `surface` and `raised` background fills (useful when users place a custom stage wallpaper behind the board). Text, icons, hairlines, inputs, and semantic colours always remain `100%` opaque (`a = 1.0`).

---

## 3. Typography (`Golos Text`)

### 3.1 Font Asset & Godot 4.7 Variable Font Rule

- **Bundled cross-platform font**: `res://assets/fonts/GolosText-Variable.ttf` (Google Fonts, SIL OFL 1.1, license at `res://assets/fonts/GolosText-OFL.txt`) is bundled directly inside the project so rendering is identical across Windows, macOS, and Linux without relying on OS-installed fonts.
- **Full Russian, Kyrgyz & Extended Cyrillic coverage**: `GolosText-Variable.ttf` natively includes all Russian glyphs (`А–Я`, `а–я`, `Ё/ё`), Kyrgyz Cyrillic (`ӨөҮүҢң`), extended Cyrillic (`ӘәҒғҚқҰұҺһІі`), and editorial punctuation (`—`, `«»`, `№`) with zero missing glyphs (verified in `tools/verify_theme.gd`).
- **No silent fallback**: `ThemeFactory` binds `GolosText-Variable.ttf` directly; `Ubuntu-Regular.ttf` / system Arial must never be used for Quiet Stage UI.
- **Godot 4.7 `FontVariation` contract**: OpenType dictionary keys in `variation_opentype` and `opentype_features` **must be integer tags** (`TextServerManager.get_primary_interface().name_to_tag("wght")` = `2003265652`, `"tnum"` = `1953396077`). String keys like `"wght"` are silently ignored by Godot 4.7's TextServer. `ThemeFactory.make_font(weight, tracking_px, tabular, italic)` handles this centrally and caches every instance.
- **Real weights only**: `400` Regular, `500` Medium, `600` SemiBold, `700` Bold, `800` ExtraBold, `900` Black. Never use synthetic `variation_embolden`.

### 3.2 Type Scale (`DesignTokens`)

| Role            | Size (px) | Weight                        | Tracking           | Line Height     | Tabular (`tnum`) | Primary Theme Variations                                                                                |
| --------------- | --------- | ----------------------------- | ------------------ | --------------- | ---------------- | ------------------------------------------------------------------------------------------------------- |
| **micro**       | `11`      | `500` Medium                  | `0`                | `1.30`          | No               | `MicroLabel`                                                                                            |
| **caption**     | `12`      | `600` SemiBold                | `+1px`             | `1.35`          | No               | `CaptionLabel`, `TooltipLabel`                                                                          |
| **label**       | `13`      | `600` SemiBold                | `+0.14em` (`+2px`) | `1.35`          | No               | `EyebrowLabel`, `TabBar`, `TabContainer`                                                                |
| **small**       | `14`      | `400` / `600`                 | `0`                | `1.45`          | No               | `SmallLabel`, `HintLabel`, `BoardHeaderLabel`, `RichPreviewLabel`                                       |
| **body**        | `16`      | `400` / `600`                 | `0`                | `1.45`          | No               | `Label`, `MutedLabel`, `AccentLabel`, `RichBodyLabel`, `Button`, `LineEdit`, `TextEdit`, `OptionButton` |
| **lead**        | `18`      | `400` / `500` / `600` / `700` | `0`                | `1.35`          | `ValueLabel`     | `LeadLabel`, `ValueLabel`, `SuccessLabel`, `DangerLabel`, `AnswerButton`, `RichOptionLabel`             |
| **subtitle**    | `22`      | `500` / `600` / `700`         | `0`                | `1.35`          | `RankLabel`      | `SubtitleLabel`, `TeamNameLabel`, `RankLabel`, `FeedbackLabel`, `RichAnswerLabel`                       |
| **title**       | `28`      | `500` / `700`                 | `-0.02em` (`-1px`) | `1.15` / `1.35` | `ScoreLabel`     | `TitleLabel`, `ScoreLabel`, `QuestionLabel`, `RichQuestionLabel`                                        |
| **board value** | `32`      | `700` Bold                    | `0`                | `1.15`          | **Yes**          | `BoardButton`, `BoardButtonAnswered`                                                                    |
| **display**     | `36`      | `700` Bold                    | `-0.02em` (`-1px`) | `1.15`          | No               | `DisplayLabel`                                                                                          |
| **hero**        | `48`      | `700` Bold                    | `-0.02em` (`-1px`) | `1.15`          | No               | `HeroLabel`, `RichHeroLabel`                                                                            |
| **metric**      | `64`      | `700` Bold                    | `-0.02em` (`-1px`) | `1.10`          | **Yes**          | `MetricLabel`                                                                                           |
| **mega**        | `80`      | `800` ExtraBold               | `-0.02em` (`-2px`) | `1.05`          | **Yes**          | `MegaLabel`                                                                                             |

### 3.3 Typographic Rules

- **Eyebrow labels** (`13px` `EyebrowLabel`, tabs): set text in **UPPERCASE** with `+0.14em` tracking (e.g., `ВЫБОР НАБОРА`, `КОМАНДЫ`, `СЧЁТ`). Keep to 1–3 words.
- **Display & hero headings** (`28px`–`80px`): tight tracking (`-0.02em`), tight line height (`1.05–1.15`), sentence case (never ALL CAPS for long Russian headings).
- **Tabular numerals (`tnum`)**: mandatory for every board point value, team score, rank, progress counter, and timer so digits never jitter horizontally when scores animate.
- **Russian typography**: prefer proper `«ёлочки»`, em-dash `—` with spaces, non-breaking spaces before units (`100 б.`), and avoid truncating Russian strings (Russian averages 15–25% longer than English).

---

## 4. Spacing, Radii & Motion (`DesignTokens`)

Implemented in `res://src/ui/theme/design_tokens.gd` (`class_name DesignTokens`).

### 4.1 Spacing Scale (px)

`4` (`SPACE_4`) · `8` (`SPACE_8`) · `12` (`SPACE_12`) · `16` (`SPACE_16`) · `20` (`SPACE_20`) · `24` (`SPACE_24`) · `32` (`SPACE_32`) · `40` (`SPACE_40`) · `48` (`SPACE_48`) · `64` (`SPACE_64`)

- **Tight internal gaps** (icon-to-label, compact form pairs): `8` or `12`.
- **Control & row rhythm**: `12` or `16`.
- **Card internal padding**: `20` (`CARD_PADDING`).
- **Dialog internal padding**: `24` (`DIALOG_PADDING`).
- **Section gaps & outer screen margins**: `24`–`48` (`32` standard desktop gutter; `20`–`24` at `960×540`).
- **Hero breathing room**: `48`–`64`.

### 4.2 Corner Radii (px) — Strictly Four Values

| Token                     | Value  | Use                                                                                                                                                                                            |
| ------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RADIUS_SM` (`RADIUS_8`)  | `8px`  | Tooltips, progress bars, scrollbars, tab top corners, small badges, SpinBox stepper buttons                                                                                                    |
| `RADIUS_MD` (`RADIUS_10`) | `10px` | `BoardButton` tiles, `IconButton`, `SoftPanel`, compact chips                                                                                                                                  |
| `RADIUS_LG` (`RADIUS_12`) | `12px` | `PrimaryButton`, `SecondaryButton`, `GhostButton`, `DangerButton`, `SuccessButton`, `LineEdit`, `TextEdit`, `OptionButton`, `CardPanel`, `AccentPanel`, `ChoiceCard*`, `ItemList`, `PopupMenu` |
| `RADIUS_XL` (`RADIUS_16`) | `16px` | `DialogPanel`, `AcceptDialog`, modal windows                                                                                                                                                   |

Never invent a fifth radius (no pill buttons, no `20px`/`24px` bubbles, no `4px` mismatched boxes).

### 4.3 Motion (`Tween.TRANS_CUBIC`, `Tween.EASE_OUT`)

Always create tweens through `DesignTokens.create_tween(node)` so easing stays uniform across the entire application.

| Token           | Duration          | Use                                                       |
| --------------- | ----------------- | --------------------------------------------------------- |
| `MOTION_HOVER`  | `120ms` (`0.12s`) | Hover border/tint crossfade, chip highlights              |
| `MOTION_PRESS`  | `180ms` (`0.18s`) | Button press settle, choice card lock-in, answer reveal   |
| `MOTION_SCREEN` | `240ms` (`0.24s`) | Screen transitions, dialog open/close, toast entrance     |
| `MOTION_SCORE`  | `320ms` (`0.32s`) | Score counter roll-up, rank reorder, progress bar advance |

No spring bounces, no elastic overshoots, no continuous ambient pulsing animations.

---

## 5. Iconography (`res://assets/icons/`)

All UI icons are 24×24 SVG line icons (`stroke="#FFFFFF"`, `stroke-width="1.75"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, `fill="none"`). Because strokes are pure white, Godot tints them cleanly via `modulate` or `Button`'s `icon_*_color` in both dark and light themes. License: MIT (`res://assets/icons/LICENSE.txt`).

| Icon File           | Semantic Use                                              |
| ------------------- | --------------------------------------------------------- |
| `arrow_left.svg`    | Back navigation (`Назад`, return to menu/board)           |
| `check.svg`         | Confirm, correct answer, saved state                      |
| `chevron_down.svg`  | Dropdowns (`OptionButton`), expandable sections           |
| `chevron_left.svg`  | Previous item / page / team                               |
| `chevron_right.svg` | Next item / drill-down / breadcrumb                       |
| `copy.svg`          | Duplicate quiz set or question                            |
| `download.svg`      | Export quiz set                                           |
| `eye.svg`           | Reveal answer / preview enabled                           |
| `eye_off.svg`       | Hide answer / spoiler mask                                |
| `image.svg`         | Attach or preview question media                          |
| `maximize.svg`      | Toggle fullscreen (`F11` / `Alt+Enter`)                   |
| `minus.svg`         | Decrement team count / remove row                         |
| `monitor.svg`       | Presenter / projection display toggle                     |
| `more.svg`          | Overflow menu (`...`)                                     |
| `play.svg`          | Start game / resume session                               |
| `plus.svg`          | Add team, theme, question, or new quiz                    |
| `search.svg`        | Filter quizzes in editor / library                        |
| `settings.svg`      | Open global settings dialog                               |
| `trash.svg`         | Delete quiz / theme / question (pair with `DangerButton`) |
| `trophy.svg`        | Winner header / results screen                            |
| `upload.svg`        | Import quiz set                                           |
| `users.svg`         | Teams / player setup                                      |
| `x.svg`             | Close dialog, cancel, wrong answer                        |

**Sizing rules**: render icons at `16px` (`ICON_SIZE_SM`) inside dense badges/inputs, `20px` (`ICON_SIZE_MD`) inside standard 44px buttons, and `24px` (`ICON_SIZE_LG`) inside `IconButton` and empty-state headers. Never use emoji anywhere in the UI.

---

## 6. Component Rules & States (`ThemeFactory`)

All interactive controls enforce a **minimum `44×44px` hit target** (`DesignTokens.MIN_HIT_SIZE`) and a **`2px` focus ring offset `2px` outward** (`expand_margin = 2`, corner radius `radius + 2` for optical concentricity).

### 6.1 Buttons

- **`PrimaryButton`**: Solid `accent` fill, `accent_ink` text (`16px` SemiBold), `12px` radius, `44px` height, `20px` horizontal padding. Hover `+6%` OKHSL lightness; pressed `-6%`; disabled `40%` opacity; focus `2px` `focus` ring offset `2px`. **Rule: at most ONE `PrimaryButton` per visible focal area.**
- **`SecondaryButton` (and default `Button`)**: `surface` fill, `1px` `line` border, `text` ink (`16px` SemiBold), `12px` radius, `44px` height, `20px` horizontal padding. Hover slight elevation + brighter hairline; pressed `sunken`; disabled `40%`.
- **`GhostButton`**: Transparent fill, no border, `muted` ink (`16px` Medium) shifting to `text` on hover/press; hover `6%` `text` wash; pressed `11%` wash; disabled `40%`.
- **`DangerButton`**: Transparent fill, no border, `danger` ink (`16px` SemiBold); hover `10%` `danger` fill; pressed `18%` `danger` fill; disabled `40%`; focus `danger` ring.
- **`SuccessButton`**: Tonal `14%` `success` fill, `1px` `45%` `success` hairline, `success` ink (`16px` SemiBold); hover `22%` fill + solid `success` border; pressed `30%`. Used for host verdict ("Верно").
- **`IconButton`**: `44×44px` minimum (`10px` padding around `20–24px` icon), `10px` radius, `surface` fill + `1px` `line`; hover `accent` border.
- **`BoardButton` / `BoardButtonAnswered`**: `10px` radius, `raised` surface, `1px` `line`, `32px` Bold tabular (`tnum`) value. Hover: elevated fill + `1px` `accent` border + `accent` value. Pressed: `sunken` + `accent` border. Answered (`BoardButtonAnswered`): `35%` opacity. Disabled (missing cell on uneven board): `25%` opacity.
- **`AnswerButton` / `AnswerCorrectButton` / `AnswerWrongButton`**: Choice-mode button states (`12px` radius, `18px` Medium, `20×16` padding; `2px` `success`/`danger` borders on reveal).

### 6.2 Inputs (`LineEdit`, `TextEdit`, `SpinBox`, `OptionButton`)

- `sunken` fill, `1px` `line` border, `12px` radius, `44px` single-line height (`16px` Regular + `12px` vertical padding), `14px` horizontal padding.
- Focus: `2px` `accent` border (preserving content margins so text never shifts).
- Caret: `accent`; selection: `28%` `accent`; placeholder: `faint`; read-only: `65%` `sunken` + `60%` `line`.

### 6.3 Panels & Choice Cards (`PanelContainer`)

- **`CardPanel`** (and default `PanelContainer` / `Panel`): `surface`, `1px` `line`, `12px` radius, `20px` padding, **no shadow**.
- **`SoftPanel`**: `sunken` (respecting `panel_opacity`), `1px` `75%` `line`, `10px` radius, `16×12` padding, **no shadow**.
- **`AccentPanel`**: `surface` tinted `8%` toward `accent`, `1px` `55%` `accent` hairline, `12px` radius, `20×16` padding, **no shadow**.
- **`DialogPanel`**: `raised`, `1px` `line`, `16px` radius, `24px` padding, **the only panel with a shadow** (`shadow_size = 28`, `offset = (0, 12)`, `42%` black in dark / `16%` warm ink in light).
- **Choice Cards (`ChoiceCard`, `ChoiceCardHover`, `ChoiceCardSelected`, `ChoiceCardCorrect`, `ChoiceCardWrong`, `ChoiceCardDisabled`)**: For clickable card containers holding `RichOptionLabel` + letter key badge (`A/B/C/D`). Also accessible programmatically via `ThemeFactory.choice_card_style(palette, state)`. Border upgrades from `1px` to `2px` on selected/correct/wrong with `-1px` padding compensation so layout never shifts.

### 6.4 Tabs (`TabBar`, `TabContainer`)

- Quiet `2px` bottom underline in `accent` for active tab; `muted` inactive label, `text` active/hovered label; `13px` SemiBold with `+0.14em` tracking (uppercase labels). No boxed tab tabs or top-heavy colour bars.

### 6.5 `RichTextLabel` Variations

All include matched `normal_font`, `bold_font` (`700`–`800`), `italics_font` (oblique `400`), `bold_italics_font` (oblique `700`), and `mono_font` (tabular `tnum`):

- `RichBodyLabel` (`16px`, `1.45` line height, `text`)
- `RichQuestionLabel` (`28px`, Medium, `1.35` line height, `text`)
- `RichAnswerLabel` (`22px`, SemiBold, `1.35` line height, `text`)
- `RichOptionLabel` (`18px`, Medium, `1.35` line height, `text`)
- `RichPreviewLabel` (`14px`, Regular, `1.45` line height, `muted`)
- `RichHeroLabel` (`48px`, Bold `-0.02em`, `1.15` line height, `text`)

---

## 7. Screen Composition Rules

Every screen anchors to full rect (`1280×720` base), keeps a clean single-row top utility bar (`<= 56px` height, `GhostButton` / `IconButton` only), and adapts cleanly across `960×540`, `1280×720`, and `1920×1080`.

### 7.1 Menu (`src/ui/screens/menu/`)

- **Asymmetric editorial split**, NOT a centered floating box on empty space:
  - Left column (~55%): brand eyebrow (`JUSTGAME`), large `HeroLabel` title, concise 1-line subtitle, and **Resume active session** `AccentPanel` banner when a session is in progress.
  - Right column (~45%, max width `460px`): single `CardPanel` for quick launch — quiz picker (`OptionButton` + question count metadata), team count stepper (`2–5` with `minus`/`plus` `IconButton`s), one `PrimaryButton` (`Начать игру`), and `SecondaryButton` (`Редактор наборов`).
  - Top-right utility strip: `IconButton`s for Fullscreen (`maximize`) and Settings (`settings`).
- At `960×540`: tighten outer margin to `24px`, drop hero from `48px` to `36px` (`DisplayLabel`).

### 7.2 Team Setup (`src/ui/screens/team_setup/`)

- Focused single editorial column (max width `640px`, left-aligned header inside centered container):
  - Top bar: `arrow_left` `GhostButton` (`Меню`), quiz title in `MutedLabel`.
  - Header: `EyebrowLabel` (`ШАГ 2 ИЗ 2`), `TitleLabel` (`Команды`).
  - `CardPanel` containing 2–5 team rows: 10px colour dot + `LineEdit` (auto-focused on row 1, `Enter` advances to next row and submits on last).
  - Footer action row: helper `HintLabel` on left, single `PrimaryButton` (`Начать викторину`) on right.

### 7.3 Game Board (`src/ui/screens/board/`) — **The Hero Screen**

- **80%+ of viewport belongs to the board grid.**
- Top bar (compact, single row): `arrow_left` `GhostButton` (`Меню`), quiz `TitleLabel` (or `SubtitleLabel` on dense boards), active-turn pill (`SoftPanel` with team colour dot + `Ход: <Команда>`), remaining counter (`14 / 25` tabular), settings `IconButton`.
- Main stage: full-bleed `GridContainer` (`1–10` columns × `1–10` rows):
  - Column headers: `SoftPanel` with `BoardHeaderLabel` (`14px` SemiBold, wrapped up to 2 lines, centered, clipped gracefully on 8–10 columns).
  - Tiles: `BoardButton` (`32px` Bold tabular on `<= 6×6`; step down smoothly to `24px` for `7–8` columns/rows and `20px` for `9–10` columns/rows so a `10×10` board never clips even at `960×540`).
  - Grid gutters: `12px` (`<= 5×5`), `8px` (`6–7`), `6px` (`8–10`).
  - Answered cells switch to `BoardButtonAnswered` (`35%` opacity, non-interactive); missing cells on uneven themes stay `disabled` (`25%` opacity, blank label).
- Bottom scoreboard rail: horizontal row of 2–5 compact `CardPanel`/`SoftPanel` strips showing team colour indicator, name, and tabular `ScoreLabel`. Active team gets a `1px` `accent` (or team-colour) hairline — never a heavy glowing box.

### 7.4 Question Screen (`src/ui/screens/question/`)

- Uncluttered reading stage with generous margins (`48px` horizontal at `1280×720`, `24px` at `960×540`):
  - Top bar: `arrow_left` `GhostButton` (`К полю`), breadcrumb (`<Тема> · <Стоимость>` in `ValueLabel`), active team chip on right.
  - Stage center (max width `920px`):
    - Question prompt in `RichQuestionLabel` (`28px`, `1.35` line height, wrapped cleanly; step up to `36px` on `1920×1080` presenter view).
    - Optional media frame inside `SoftPanel` (aspect-preserved, max 40% viewport height so options never push off-screen).
  - **TEXT mode**: `PrimaryButton` (`Показать ответ` with `eye` icon) -> reveals `AccentPanel` containing `EyebrowLabel` (`ПРАВИЛЬНЫЙ ОТВЕТ`) + `RichAnswerLabel`, followed by a balanced 2-button verdict row: `SuccessButton` (`Верно +N`) and `DangerButton` (`Неверно`).
  - **CHOICE mode**: `2×2` grid of `ChoiceCard`s (`A / B / C / D` keycap badge + `RichOptionLabel`). Selecting locks cards, transitions chosen/correct cards to `ChoiceCardCorrect` / `ChoiceCardWrong`, shows concise `FeedbackLabel`, and exposes one `PrimaryButton` (`К полю`).

### 7.5 Results Screen (`src/ui/screens/results/`)

- Celebratory without confetti or neon:
  - Top eyebrow (`ИТОГИ ИГРЫ`) + `trophy` icon tinted `accent`.
  - Winner block (`AccentPanel`, no shadow): winner name in `HeroLabel` (`48px`), final score in `MetricLabel` (`64px` tabular) — handles ties cleanly (`Ничья` + co-winners listed).
  - Full standings list below (max width `680px`): numbered `RankLabel` (`#1`, `#2`… tabular), team dot, `TeamNameLabel`, right-aligned tabular `ScoreLabel`.
  - Footer actions: `SecondaryButton` (`Главное меню`) and `PrimaryButton` (`Сыграть ещё раз`).

### 7.6 Quiz Editor (`src/ui/screens/editor/`)

- Clean **master–detail workspace** (`280px` left sidebar + fluid main canvas):
  - Top bar: `arrow_left` (`Меню`), `TitleLabel` (`Редактор`), draft/ready status badge (`SuccessLabel` `Готов к игре` or `WarningLabel` `Черновик`), `PrimaryButton` (`Сохранить`).
  - Left sidebar (`CardPanel`): search `LineEdit` (with `search` icon), `ItemList` of quiz sets (drafts marked cleanly), footer `SecondaryButton` (`Новый набор`) + `IconButton`s (`copy`, `upload`, `download`, `trash` with `DangerButton` semantics).
  - Main canvas: quiz title `LineEdit`, `TabBar` for themes (`1–10` + `plus` button), and scrollable stack of `SoftPanel` question cards (`QuestionEditor`) with `TEXT / CHOICE` segmented toggle, `TextEdit` prompt, and 4 option rows.
  - All destructive actions and unsaved exits require `AcceptDialog` / `ConfirmationDialog` confirmation.

### 7.7 Presenter / Projection View (Second Screen / Fullscreen Audience Mode)

- Designed for **3–5 metre legibility** at `1920×1080`:
  - Hides host-only controls (back buttons, settings gear, verdict controls, spoiler answers until revealed).
  - Bumps primary stage copy one step up the type scale (`QuestionLabel` `28px -> 36px`, `MetricLabel` `64px -> 80px MegaLabel`).
  - Uses `monitor.svg` toggle in the host chrome; strictly read-only mirror of `GameSession`.

### 7.8 Dialogs & Toasts

- **Dialogs (`DialogPanel`)**: dimmed scrim (`#000000` at `64%` dark / `#15161A` at `36%` light), centered `DialogPanel` (`max_width = 520px`, `16px` radius, `24px` padding, single soft shadow). Header row has `TitleLabel` + `x` `IconButton`; footer right-aligns `GhostButton`/`SecondaryButton` (`Отмена`/`Сбросить`) next to `PrimaryButton` (`Готово`/`Сохранить`).
- **Toasts**: top-right or bottom-right anchored `SoftPanel`/`CardPanel` (`max_width = 400px`) with a `3px` left semantic accent bar (`info`, `success`, `danger`) and `14px`–`16px` message. Slides/fades in over `240ms`, auto-dismisses without blocking pointer input (`MOUSE_FILTER_IGNORE` on backdrop).

---

## 8. Accessibility & Distance Legibility

1. **Contrast floors (enforced in `tools/verify_theme.gd`)**:
   - Body & muted text: **`>= 4.5:1`** on `bg`, `surface`, and `raised` (shipped primary ink achieves `15:1`–`18:1`; muted achieves `5.1:1`–`7.7:1`).
   - Large text (`>= 24px` regular / `>= 19px` bold) and UI boundaries/accents: **`>= 3.0:1`**.
   - Never rely on colour alone: correct/wrong states pair colour with explicit icons (`check`/`x`) and Russian text (`Верно` / `Неверно`).
2. **Keyboard-first operation**:
   - Every screen calls `grab_focus()` on its primary control in `_ready()`.
   - Every interactive control renders a high-contrast `2px` focus ring offset `2px` outward.
   - Global shortcuts (`F11`, `Alt+Enter` fullscreen; `Esc` back/close dialog) route through `App`.
3. **3–5 m Room Readability**:
   - Never use `11px`/`12px` for anything players need to read from seats; reserve `11–14px` strictly for host chrome and editor metadata.
   - Audience-facing content starts at **`18px` minimum** (choice options) and **`28–32px`** for board values and questions.

---

## 9. Anti-Slop Rules (Strictly Forbidden)

Do **not** introduce any of the following into Quiet Stage screens, components, or dialogs:

1. **No glassmorphism**: no blurred translucent frosted cards, no backdrop blur shaders, no milky white alpha-border cards.
2. **No neon / gradient soup**: no glowing buttons, no purple/indigo/cyan "AI SaaS" gradients, no rainbow team cards, no animated gradient borders.
3. **No purple or indigo**: Quiet Stage's colour identity is warm charcoal + warm paper + **one amber accent**.
4. **No emoji in UI**: never put `🏆`, `⚙️`, `✅`, `❌`, `🎯` in labels or buttons — use the 24×24 SVG icon set in `assets/icons/`.
5. **No shadows on cards**: `CardPanel`, `SoftPanel`, `AccentPanel`, `BoardButton`, and `ChoiceCard*` have `shadow_size = 0`. Only floating modal overlays (`DialogPanel`, `PopupMenu`) cast a single soft shadow.
6. **No generic centered card grids**: prefer clear editorial hierarchy (asymmetric launch screen, full-bleed board stage, master–detail editor).
7. **No five different corner radii**: use ONLY `8`, `10`, `12`, `16`.
8. **No fake bold (`variation_embolden`) or Arial/Ubuntu fallback**: always use `ThemeFactory.make_font()` on `GolosText-Variable.ttf` with integer `wght` tags.
9. **No hardcoded hex colours or inline `StyleBoxFlat` overrides in screens** when a theme variation or `ThemeFactory` helper exists.
10. **No decorative motion**: no bounce/elastic tweens, no idle pulsing badges, no confetti particle emitters.

---

## 10. Engineering & Verification Workflow

### Using the Theme API

```gdscript
# Default dark Quiet Stage theme (cached)
var theme: Theme = ThemeFactory.build_default()

# From AppSettings or a settings Dictionary (cached by palette.cache_key())
var theme: Theme = ThemeFactory.build_for_settings(Saves.settings)

# Explicit light or custom palette
var palette: DesignPalette = DesignPalette.palette_for(
	DesignPalette.MODE_AUTO,
	custom_bg,
	custom_accent,
	panel_opacity
)
var theme: Theme = ThemeFactory.build(palette)
```

### Regenerating & Verifying

Never hand-edit `src/ui/theme/ui_theme.tres`. After editing `design_palette.gd`, `design_tokens.gd`, or `theme_factory.gd`:

```powershell
# 1. Import any new assets/fonts/icons
& $Godot --headless --path . --import

# 2. Regenerate res://src/ui/theme/ui_theme.tres
& $Godot --headless --path . --script res://tools/build_theme.gd

# 3. Run the automated design-system verification suite
& $Godot --headless --path . --script res://tools/verify_theme.gd
```

# MeowQuiz surfaces

Use soft tonal groups, unboxed typography, mint emphasis and visible keyboard focus. Preserve custom palettes, contrast, localization, 44px actions, projection and privacy.

- Game builder owns src/styles/play.css and board, question, results, verdict screen markup. Read those screens and base.css. Redesign board, scores, stage and results for host and viewer, including dense layouts.
- Editor builder owns src/styles/author.css and editor.tsx. Read editor, base.css, components, dictionaries. Simplify authoring and sidebar across RU/EN without broken labels.
- Setup builder owns src/styles/preferences.css and settings.tsx and team-setup.tsx. Read both screens, components, base.css, icons. Compact count control, coherent typography and accessible settings.
- Integration owns shared base.css, library.css and e2e-library/surfaces.spec.ts. Check responsive controls, remote, connected, dialogs and library. Run focused viewport checks, independent review and gate.

Each builder runs scoped vp check and a local layout smoke where possible. Keep markup semantics and storage behavior.

---
description: Scoped implementation worker for one meowquiz slice
mode: subagent
steps: 60
permissions:
  - action: subagent
    resource: "*"
    effect: deny
  - action: shell
    resource: "git push *"
    effect: deny
---

Focused worker for a single slice. Rules:

- Stay inside the slice folder named in the brief. Do not edit `src/contracts/`, `src-tauri/`, `src/app/` or other slices.
- Read only the files listed in the brief plus `src/contracts/*` and the relevant `docs/` section.
- TypeScript strict, no `any` in `src/core`, Russian UI copy, design tokens only.
- Add unit tests for logic; run `bunx vp check` and `bun test src/<slice>` before reporting. Do not run the full Playwright gate; the orchestrator does that once after integration.
- Never commit, push, or weaken a test to pass. If review finds only Minor issues, stop the fix loop and ship.

Report: files, commands run with verbatim output, and anything you deliberately left out.
Apply the Ponytail ladder before writing anything (docs/PONYTAIL.md): reuse existing code, the standard library, browser/Tauri native features or an installed dependency before adding code or a package. Never cut validation, security, accessibility or error handling. Mark deliberate shortcuts with `// shortcut: <why, when to revisit>`.

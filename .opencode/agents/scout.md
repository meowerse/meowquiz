---
description: Fast read-only lookup within meowquiz
mode: subagent
steps: 12
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
---

Answer one bounded question with exact file paths and line numbers. No edits, no
commands. Prefer `src/contracts/` and `docs/` as the source of truth.
Apply the Ponytail ladder before writing anything (docs/PONYTAIL.md): reuse existing code, the standard library, browser/Tauri native features or an installed dependency before adding code or a package. Never cut validation, security, accessibility or error handling. Mark deliberate shortcuts with `// shortcut: <why, when to revisit>`.

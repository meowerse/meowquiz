# Desktop (Tauri) smoke checklist

Automated: `bun run test` asserts the desktop CSP (`tools/csp.test.ts`: string present, no
`unsafe-eval`/`unsafe-inline`, no remote origin except Tauri's `http://ipc.localhost`, equal to
the web CSP in `public/_headers` apart from IPC). `cargo test --manifest-path src-tauri/Cargo.toml`
covers storage.

CSP notes: the desktop CSP mirrors the web one, which the e2e suite proves covers everything the
app loads (bundled font, blob/data images, `BroadcastChannel`, no `fetch` to anywhere). The only
addition is `connect-src ipc: http://ipc.localhost` for Tauri commands. `devCsp` is null so
`tauri dev` (Vite HMR websocket) is unrestricted. The service worker is web only.

Manual, on a Windows build (`bunx @tauri-apps/cli@2 build`, then run the installer or exe). If the
window is blank or buttons do nothing, open DevTools (right-click, Inspect) and look for CSP errors first.

1. App starts, menu shows the demo set; no console CSP errors.
2. Start a game, open a question, reveal, give a verdict: full-screen verdict shows, focus is sane.
3. F10 opens the projector window (async window creation, no blank window); with a second monitor it
   lands there; closing it returns the host to single-screen layout.
4. With the projector open the answer card appears for the host only; the projector shows the
   answer only after «Показать ответ».
5. Presenter mode switch (eye icon) hides the toolbar without a projector and the answer stays hidden
   before reveal.
6. Settings, Данные: «Скачать копию» writes a `.mquiz`; «Восстановить» restores it.
7. Close and reopen: window geometry and the saved game resume; `data/` sits next to the exe.
8. Images in questions and a wallpaper render (blob/data images allowed by CSP).
9. No «Доступно офлайн» line (service worker is web only).

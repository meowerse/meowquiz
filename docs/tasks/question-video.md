# Card: video in questions and answers

Owner approved 2026-12-23. Local video files (not YouTube). One capability, one PR.

## Outcome

The host attaches a video wherever an image can be attached today (question, answer, each
option), plays it on the player screen with reliable sound, and makes it big with one click.

## Acceptance

1. Editor: each field that takes an image gets two icon buttons, image and video (localised
   `aria-label` + tooltip, at least 44x44). MP4 (H.264/AAC) or WebM, up to 100 MiB each. Drag and
   drop works too. The host can preview and remove it.
2. Token `[[video:<24-hex>.mp4|webm]]` in the same rich-text strings; files in `media/<quiz-id>/`.
3. Every path that handles image refs handles videos: save staging, prune, duplicate, delete,
   `.justquiz` export/import, full backup/restore, saved-session snapshot, plain-text rendering in
   lists. No path may drop a referenced video or show a raw token.
4. Player screen plays the sound. Host screen shows the same video muted and mirrors play, pause
   and seek, with: play/pause, restart, seek bar with time, volume, **Big screen**. Without a
   connected player window the host screen plays it with sound and Big screen fills that window.
5. Big screen fills the player window (CSS overlay, not the Fullscreen API, which needs a gesture
   in that window); Esc or the button returns. Aspect ratio kept (`contain`).
6. Keys (use `event.code`, so the Russian layout works): K play/pause, J restart, B big screen.
   Esc closes big screen first. Existing keys keep working; no key or focused seek/volume control
   may reveal an answer, pick an option or leave the question by accident.
7. Sound: player window shows an "Enable sound" overlay until it has had a gesture, when the quiz
   contains video. If `play()` is still rejected, the host sees a plain warning saying what to do.
8. Never autoplay. Nothing plays after leaving a question; reveal stops the question's video. Two
   videos never play at once.
9. A player window opened or reloaded late gets the current video state (paused at position is
   fine) and can be told to play.
10. If the question timer autostarts, it does not autostart for a question with a video.
11. ru + en strings; keyboard accessible; axe clean; geometry checks of AGENTS.md pass.

## Backup file names

Every export has one `YYYY-MM-DDTHHMMSS` stamp shared by its parts (`-partNofM`); "Restore last"
checks that all parts exist before writing any.

## Invariants

- The answer (including an answer video's file name) never reaches the player window before the
  host reveals. Add a Playwright assertion.
- The player window stays a read-only replica of game state; it may only report playback status.
- Import is a trust boundary: check container magic bytes and size, reject everything else,
  keep the existing zip-slip allowlist strict. In the editor also reject a file the browser cannot
  load metadata for (e.g. HEVC where unsupported).
- Images keep their current limits and behaviour. Existing quizzes, bundles and backups load
  unchanged.

## Out of scope (refuse with a clear message, never silently drop)

Public library publishing, online copies and connected rooms do not carry video. A quiz with video
is blocked there the way text-only mode blocks images. No YouTube/URL videos, no transcoding.

## Known traps (verify)

- `TauriStorage` moves bytes over IPC as number arrays; 100 MiB that way is not acceptable. Use
  Tauri 2 raw binary IPC, keeping `safe_join`, locking and atomic write.
- `.justquiz` currently caps 64 MiB total and 16 MiB per entry; raise for video (bundle 512 MiB
  total, 100 MiB per video, images unchanged) and store video entries uncompressed.
- Check both CSPs allow `media-src blob:` (web headers and `tauri.conf.json`).
- Object URLs must be revoked; do not load a video into memory before its question opens.

## Backups with video

A full backup above 512 MiB is written as several `.mquiz` parts (`-partNofM`), each a valid
archive on its own: media first, then quizzes, snapshots, session and settings. Restore every part,
in any order. A single file larger than a part stops the export with its name.

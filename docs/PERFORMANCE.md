# Performance

`bun run bench` exercises the pure data paths with the in-memory adapter. Disk
adapters add I/O; the algorithms are the same.

Measured on 2026-12-07, Windows 11, Bun 1.4.5:

```text
list 200 quizzes: 38.8 ms
10k palette resolutions: 6.2 ms
migrate 50 flat quizzes: 5.3 ms (50)
backup 5 MB export: 32.8 ms
backup 5 MB restore: 9.4 ms
stats: 0.3 ms (21 files, 5247104 bytes)
```

Notes:

- `QuizLibrary.list()` reads and parses every quiz exactly once; migration then
  parses them once more only to detect a non-canonical file, with the rewrite
  skipped when the compact text is unchanged.
- Media blobs are cached per storage root (48 MB LRU) and invalidated on quiz
  save, delete and backup restore.
- Backup media is stored uncompressed (`level: 0`) because it is already WebP,
  PNG or JPEG; JSON is deflated.
- Projector/operator scaling and panel opacity are CSS variables; changing them
  does not re-parse quiz data, though a new appearance snapshot is still
  broadcast to the projector.

Run it yourself:

```bash
bun run bench
```

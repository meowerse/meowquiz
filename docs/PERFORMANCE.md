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

Web bundle budget (`bun run build`, raw / gzip), before and after the standalone-completion batch:

```text
main chunk   80.8 kB / 23.9 kB  ->  83.8 kB / 24.9 kB
base chunk  265.1 kB / 83.2 kB  ->  265.1 kB / 83.2 kB   (unchanged: React)
CSS          50.4 kB /  9.8 kB  ->  51.5 kB / 10.0 kB
dist/assets 478.0 kB            ->  482.2 kB
```

Connected-product batch (E1): main 83.8 kB -> 87.5 kB raw / 25.3 kB gzip, CSS 55.6 kB / 10.8 kB,
dist/assets 583.7 kB. The host screen is a lazy chunk (`connect`, 20.8 kB raw / 6.6 kB gzip), so
offline play only pays the main-chunk growth.

Keep the first-load JS (main + base) under 400 kB raw; the editor stays lazy.

Run it yourself:

```bash
bun run bench
```

Real browser IndexedDB vs MemoryStorage timing (median/p95, environment and limits) is in
[`DURABILITY.md`](DURABILITY.md); reproduce it with `bun tools/bench-storage.ts --samples=50 --batch=25`.

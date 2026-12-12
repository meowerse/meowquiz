# P2 — Public library UI

Base 359d248. Work stays off by default. Parent owns routes, app, operator, build
flags and private library integration. The public UI owner has the new public
screens, styles, client, RU/EN strings and public journey tests.

Read docs/PUBLIC-LIBRARY.md, library/public/routes.ts, library/public/protocol.ts,
src/services/library-api.ts and src/ui/library/library-panel.tsx. Current server
contract and owner addenda override the original sign-in requirement for play.

Accept searchable and filterable discovery, unlisted links, preview, anonymous
play, signed-in copy and report, clean revision publishing with explicit
acknowledgment, publisher management, and role-aware moderation. Preserve
anonymous isolation, answer secrecy and safe errors. No public media.

Verify the scoped tests and library journey before integration. Record outstanding
work and the integrated gate here.

## Public client checkpoint

The lazy screen now covers discovery, filters and pagination, direct unlisted
links, presenter play, local .justquiz downloads, cloud copy and reporting.
Publishing checks the supplied revision against cloud history and requires
acknowledgment. The publisher can edit metadata, update a version, withdraw and
appeal. Moderators can review the queue, inspect an explicitly selected version,
and confirm decisions. The server retains authority for roles and fresh auth.

Anonymous requests omit credentials. The plain "Not found" gate used for
allowlist and disabled mode permits one same-origin retry. JSON listing errors
never trigger that retry. No flag or server configuration changed.

Scoped verification passed with two CPUs. The public API suite passed 9 tests
and 25 assertions. Scoped vp check and strict TypeScript passed. Playwright
listed the Chromium public journey. The parent owns its browser run after wiring
the library panel, /discover route, test Worker and play/copy callbacks. The
journey expects an Опубликовать button in the cloud history panel, team setup
after Play, and a new private cloud uid after Copy.

Integrated gate, visual checks, independent review and shipping remain with
the parent. The shared branch acquired the concurrent E1 commit 0627e98 during
this slice. It was left intact.

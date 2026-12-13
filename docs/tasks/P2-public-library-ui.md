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

## Integration checkpoint

The library test build opts in with VITE_MQ_PUBLIC=1 and VITE_MQ_LIBRARY=1.
Production and offline builds leave discovery disabled. The local fake issuer
and real Worker/BFF serve the text-only journey with an in-memory moderator.
No production Worker settings or policies changed. The SPA rewrite serves
/discover and the host returns home when the flag is off.

Publish checks the closed cloud file against the acknowledged hash and revision
when loading history and again on entry. A public game goes through local team
setup without importing a quiz. Copy uses the signed-in account engine even in
device view, creates a fresh uid and reports pending sync if unacknowledged.
Sign-in returns to the selected listing.

Scoped checks on two CPUs passed with 76 tests and 485 assertions, app and
library-test TypeScript, scoped vp check, repository guards and local builds
for production and offline. The production bundle had no public API path.
Using MQ_LIBRARY_PORT=4293 and one Chromium worker, journey.spec.ts and
public.spec.ts passed together (2 passed in 39.6s). Coverage includes the
projector before and after reveal, device/cloud isolation, moderator inspection
and dismissal with confirmation. The service worker test now fakes its cache
miss fetch so it cannot leak a network rejection into the next test. A named
session import keeps the disabled synthetic sign-in stub out of production.

T3 opened /discover but failed twice to obtain screenshot frames. A local
Chromium screenshot verified the English discovery layout. The parent owns
the full gate, independent review and any further browser checks. No deployment
or public media activation.

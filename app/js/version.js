/* ShiftMate — the one version constant.
 *
 * Sent to the Sheet as status.version (docs/API.md), shown on the Manager screen, and
 * imported by sw.js to build CACHE_VERSION. Bumping this number IS the release
 * (CLAUDE.md rule 9) — tests/e2e/sw-version.spec.js proves a tablet picks up a change
 * here even though sw.js itself has not changed a byte.
 */
'use strict';
var APP_VERSION = '1.1.0-rc1';

if (typeof module !== 'undefined') module.exports = { APP_VERSION: APP_VERSION };

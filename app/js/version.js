/* ShiftMate — the one version constant.
 *
 * Sent to the Sheet as status.version (docs/API.md) and shown on the Manager screen.
 * sw.js CACHE_VERSION must be bumped to match on every release (CLAUDE.md rule 9);
 * M4 tests whether sw.js can importScripts('js/version.js') and still pick up updates.
 */
'use strict';
var APP_VERSION = '1.0.0';

if (typeof module !== 'undefined') module.exports = { APP_VERSION: APP_VERSION };

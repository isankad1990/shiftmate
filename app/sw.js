/**
 * ShiftMate — the service worker that makes the tablet open with no Wi-Fi.
 *
 * It keeps a copy of the whole app shell (CLAUDE.md rule 6). Everything in SHELL is
 * cached on install and served from the cache first, so start-up never waits for, or
 * depends on, the network. The staff list and today's taps are not here — they live in
 * IndexedDB (app/js/db.js), written from the last bootstrap.
 *
 * VERSION — CLAUDE.md rule 9 says bump CACHE_VERSION on every release. Rather than trust
 * that, the one constant in js/version.js is imported and the cache name is built from
 * it. `tests/e2e/sw-version.spec.js` proves on Chromium that the update check compares
 * the bytes of imported scripts too, so changing only js/version.js really is enough for
 * a tablet to pick up a new release. The page registers this file with
 * updateViaCache:'none' (app/js/update.js) so that check can never be answered from the
 * HTTP cache, and app/_headers asks Netlify for no-cache as well.
 *
 * NEVER CACHED — anything that is not a same-origin GET goes straight to the network and
 * is not touched: that is every call to the Apps Script web app (script.google.com and
 * script.googleusercontent.com). A cached sync reply would be a wrong reply.
 *
 * This worker does NOT call skipWaiting() on install. A new version sits in `waiting`
 * until app/js/update.js says the tablet is safe to reload — on Home, nobody signed in,
 * no tap being saved. Reloading mid-PIN or on My day would throw away someone's screen.
 */
'use strict';
importScripts('js/version.js');                    // defines APP_VERSION

var CACHE_VERSION = 'shiftmate-v' + APP_VERSION;   // never written by hand: rule 9 by construction

/**
 * Every file index.html pulls in, plus the manifest and its icons.
 * `tests/sw.test.js` fails if index.html or manifest.json reference anything missing here.
 */
var SHELL = [
  './',
  'index.html',
  'css/app.css',
  'js/version.js',
  'js/state.js',
  'js/pin.js',
  'js/auth.js',
  'js/db.js',
  'js/sync.js',
  'js/ui.js',
  'js/manager.js',
  'js/update.js',
  'js/app.js',
  'manifest.json',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
];

/** Hosts that answer the sync. Never cached, never intercepted. */
var NEVER_CACHE = /(^|\.)(script\.google\.com|googleusercontent\.com)$/;

/** The folder this worker was served from — '/' on Netlify, whatever it is in a test. */
var ROOT = new URL('./', self.location.href).pathname;

/**
 * The app's own two addresses, and only those. The home-screen icon opens `start_url`
 * ('./' in manifest.json) and a reload asks for index.html; nothing else on this origin is
 * a screen. Answering EVERY navigation with index.html meant that opening a file by its
 * URL — js/version.js, to read which release a tablet is on — showed the app instead of
 * the file (M5b).
 */
function isAppRoute(pathname) {
  return pathname === ROOT || pathname === ROOT + 'index.html';
}

self.addEventListener('install', function (event) {
  // reload:'reload' — the shell must come from the network, not from the HTTP cache that
  // may still hold the previous release's files
  event.waitUntil(caches.open(CACHE_VERSION).then(function (cache) {
    return cache.addAll(SHELL.map(function (url) {
      return new Request(url, { cache: 'reload' });
    }));
  }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.map(function (k) {
          return k === CACHE_VERSION ? undefined : caches.delete(k);
        }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;                       // the sync POST: network only

  var url;
  try { url = new URL(request.url); } catch (err) { return; }
  if (NEVER_CACHE.test(url.hostname)) return;                 // Apps Script: never cached
  if (url.origin !== self.location.origin) return;            // anything else off-site

  // A reload or an install launch asks for a document: the cached index.html answers it,
  // so the app opens with no Wi-Fi. Any other navigation falls through to the cache-first
  // branch below, which serves that file if we hold it and asks the network if we do not.
  if (request.mode === 'navigate' && isAppRoute(url.pathname)) {
    event.respondWith(
      caches.match('index.html', { cacheName: CACHE_VERSION })
        .then(function (hit) { return hit || fetch(request); })
        .catch(function () { return caches.match('index.html', { cacheName: CACHE_VERSION }); })
    );
    return;
  }

  // Cache first. The shell only ever changes with a new CACHE_VERSION, so there is
  // nothing to revalidate — and a tablet with no Wi-Fi must not wait for a timeout.
  event.respondWith(
    caches.match(request, { cacheName: CACHE_VERSION, ignoreSearch: true })
      .then(function (hit) { return hit || fetch(request); })
  );
});

/**
 * app/js/update.js sends this once the tablet is idle on Home, and then reloads when the
 * new worker takes over. Nothing else can activate a waiting version.
 */
self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SM_ACTIVATE_UPDATE') self.skipWaiting();
});

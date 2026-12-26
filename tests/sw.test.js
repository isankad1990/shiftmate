/**
 * Unit tests for the PWA plumbing (run: node --test tests/*.test.js).
 *
 * These are file-shape tests, not behaviour tests — the behaviour is in
 * tests/e2e/pwa.spec.js and tests/e2e/sw-version.spec.js. What they catch is the mistake
 * that costs a whole release: adding a file to index.html and forgetting it in the
 * service worker's SHELL. The tablet would then open offline with a missing script and
 * a blank screen, and nothing else in the suite would notice.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');
const { ROOT, load } = require('./helpers');

const APP = path.join(ROOT, 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const html = read('index.html');
const sw = read('sw.js');
const manifest = JSON.parse(read('manifest.json'));
const headers = read('_headers');

/** The SHELL array out of sw.js, without running it (it needs a worker global). */
function shellList() {
  const block = sw.match(/var SHELL = \[([\s\S]*?)\];/);
  assert.ok(block, 'sw.js must declare `var SHELL = [ ... ];`');
  return block[1].match(/'([^']*)'/g).map((s) => s.slice(1, -1));
}

/** Every local file index.html pulls in: scripts, stylesheets, the manifest, the icons. */
function htmlReferences() {
  const found = [];
  const attribute = /(?:src|href)\s*=\s*"([^"]+)"/g;
  let hit;
  while ((hit = attribute.exec(html))) {
    const url = hit[1];
    if (/^(https?:|data:|mailto:|#)/.test(url)) continue;
    found.push(url.replace(/^\.\//, ''));
  }
  return [...new Set(found)];
}

const SHELL = shellList();

// ------------------------------------------------------------------ the precache list
test('every file index.html references is precached', () => {
  const missing = htmlReferences().filter((file) => !SHELL.includes(file));
  assert.deepStrictEqual(missing, [],
    `index.html references ${missing.join(', ')} — add them to SHELL in app/sw.js`);
});

test('every icon in manifest.json is precached', () => {
  const icons = manifest.icons.map((i) => i.src.replace(/^\.\//, ''));
  const missing = icons.filter((file) => !SHELL.includes(file));
  assert.deepStrictEqual(missing, [], `manifest icons not in SHELL: ${missing.join(', ')}`);
});

test('every precached file exists on disk', () => {
  const missing = SHELL
    .filter((file) => file !== './')
    .filter((file) => !fs.existsSync(path.join(APP, file)));
  assert.deepStrictEqual(missing, [], `SHELL lists files that are not there: ${missing.join(', ')}`);
});

test('the app shell, index.html and the manifest are all precached', () => {
  ['./', 'index.html', 'manifest.json'].forEach((file) => {
    assert.ok(SHELL.includes(file), `SHELL must include ${file}`);
  });
});

// ------------------------------------------------------------------ CLAUDE.md rule 9
test('CACHE_VERSION is built from APP_VERSION, so a release cannot ship a stale cache', () => {
  // tests/e2e/sw-version.spec.js proves Chromium notices a change in an imported script,
  // which is what lets this be derived instead of copied by hand every release.
  assert.match(sw, /importScripts\('js\/version\.js'\)/);
  assert.match(sw, /var CACHE_VERSION = 'shiftmate-v' \+ APP_VERSION;/);
});

test('sw.js hard-codes no version of its own', () => {
  const body = sw.replace(/^[\s\S]*?'use strict';/, '');       // skip the header comment
  const literals = body.match(/\d+\.\d+\.\d+/g) || [];
  assert.deepStrictEqual(literals, [],
    `sw.js contains a version literal (${literals.join(', ')}) — it must use APP_VERSION`);
});

test('APP_VERSION is three numbers, with an optional -rc suffix before a release', () => {
  assert.match(load('app/js/version.js').APP_VERSION, /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
});

// ------------------------------------------------------------------ never from a stale cache
test('_headers keeps sw.js, version.js and index.html out of the HTTP cache', () => {
  ['/sw.js', '/js/version.js', '/index.html'].forEach((route) => {
    const rule = new RegExp('^' + route.replace(/[.\/]/g, '\\$&') + '\\s*\\n\\s+Cache-Control:\\s*no-cache', 'm');
    assert.match(headers, rule, `app/_headers must serve ${route} with Cache-Control: no-cache`);
  });
});

test('the page registers the worker with updateViaCache: none', () => {
  // the default, 'imports', lets the HTTP cache answer the update check for the one file
  // that actually changes between releases
  assert.match(read('js/update.js'), /updateViaCache:\s*'none'/);
});

// ------------------------------------------------------------------ the manifest
test('manifest.json is a landscape, standalone app with the CSS colours', () => {
  assert.strictEqual(manifest.name, 'ShiftMate');
  assert.strictEqual(manifest.display, 'standalone');
  assert.strictEqual(manifest.orientation, 'landscape');

  const css = read('css/app.css');
  const token = (name) => css.match(new RegExp('--' + name + ':\\s*(#[0-9A-Fa-f]{6})'))[1];
  assert.strictEqual(manifest.background_color, token('ground'));
  assert.strictEqual(manifest.theme_color, token('ink'));
  assert.match(html, new RegExp('<meta name="theme-color" content="' + token('ink') + '">'));
});

test('manifest.json offers 192, 512 and a maskable icon', () => {
  const sizes = manifest.icons.map((i) => `${i.sizes} ${i.purpose}`);
  assert.ok(sizes.includes('192x192 any'), 'a 192 icon is needed for the home screen');
  assert.ok(sizes.includes('512x512 any'), 'a 512 icon is needed for the splash screen');
  assert.ok(sizes.includes('512x512 maskable'),
    'Android crops the icon to the launcher shape: one must be marked maskable');
});

// ------------------------------------------------------------------ the sync is never cached
test('sw.js never caches the Apps Script hosts', () => {
  assert.match(sw, /script\\?\.google\\?\.com/);
  assert.match(sw, /googleusercontent\\?\.com/);
  assert.match(sw, /request\.method !== 'GET'/);
});

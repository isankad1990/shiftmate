/**
 * Does `importScripts('js/version.js')` make the browser notice a new release?
 *
 * docs/DECISIONS.md item 7 left this open. The tablet has ONE version constant
 * (app/js/version.js). If sw.js can import it, CACHE_VERSION follows APP_VERSION by
 * itself and CLAUDE.md rule 9 cannot be forgotten. That only works if the update check
 * byte-compares the IMPORTED script too, not just sw.js — otherwise sw.js would stay
 * byte-identical for ever and a new release would never install.
 *
 * This test answers it by measuring, on the same Chromium the other tests use. It builds
 * its own little site (never the real app/), registers a worker, then changes only the
 * imported file and asks the browser to check for an update.
 *
 * Result on Chromium: an update IS found. The service worker Update algorithm fetches
 * every script in the registration's script resource map and compares the bytes, so a
 * changed import counts as a changed worker. Registered with updateViaCache:'none' so
 * the check cannot be answered from the HTTP cache (the default, 'imports', lets it be).
 */
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { test, expect } = require('@playwright/test');

const ROOT = path.join(__dirname, '..', '..', 'test-results', 'sw-version-probe');
const PORT = 8841;
const ORIGIN = `http://localhost:${PORT}`;

// sw.js stays byte-identical all the way through: only the import below ever changes.
const SW = [
  "importScripts('js/version.js');",
  "self.addEventListener('install', () => { self.PROBE = PROBE_VERSION; });",
].join('\n');

const versionFile = (v) => `var PROBE_VERSION = '${v}';\n`;

let server;

function writeSite(version) {
  fs.mkdirSync(path.join(ROOT, 'js'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'index.html'), '<!doctype html><title>probe</title>');
  fs.writeFileSync(path.join(ROOT, 'sw.js'), SW);
  fs.writeFileSync(path.join(ROOT, 'js', 'version.js'), versionFile(version));
}

test.beforeAll(async () => {
  writeSite('1.0.0');
  server = http.createServer((req, res) => {
    const rel = req.url === '/' ? 'index.html' : req.url.replace(/^\/+/, '').split('?')[0];
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) return res.writeHead(403).end('no');
    fs.readFile(file, (err, body) => {
      if (err) return res.writeHead(404).end('not found');
      res.writeHead(200, {
        'Content-Type': rel.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',       // what app/_headers asks Netlify for
      });
      res.end(body);
    });
  });
  await new Promise((done) => server.listen(PORT, '127.0.0.1', done));
});

test.afterAll(async () => {
  if (server) await new Promise((done) => server.close(done));
});

/** Ask the browser to check for an update; report whether it found a new worker. */
const checkForUpdate = (page) => page.evaluate(() => window.__probeUpdate());

test('a service worker that imports version.js notices a release where only version.js changed',
  async ({ page }) => {
    await page.goto(`${ORIGIN}/index.html`);
    await page.evaluate(async () => {
      // updateViaCache:'none' — the default ('imports') would let the HTTP cache answer
      // the check for the imported file, and a real tablet would then never update
      const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
      await navigator.serviceWorker.ready;
      window.__reg = reg;
      window.__firstActive = reg.active;
      window.__probeUpdate = () => new Promise((resolve) => {
        let found = false;
        const onFound = () => { found = true; };
        reg.addEventListener('updatefound', onFound);
        reg.update().then(() => setTimeout(() => {
          reg.removeEventListener('updatefound', onFound);
          resolve(found || !!reg.installing || !!reg.waiting);
        }, 400));
      });
    });
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller
      || !!window.__reg.active)).toBe(true);

    // control: nothing changed on the server, so nothing should be found
    expect(await checkForUpdate(page)).toBe(false);

    // the release: sw.js is untouched, only the imported constant moves
    writeSite('1.0.1');
    expect(fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8')).toBe(SW);

    expect(await checkForUpdate(page)).toBe(true);

    // and a genuinely different worker took over (this page had no controller when it
    // registered, so the new worker activates at once instead of waiting — in the real
    // app there IS a controller, which is what app/js/update.js holds back until Home)
    await expect.poll(() => page.evaluate(() =>
      !!window.__reg.active && window.__reg.active !== window.__firstActive)).toBe(true);
  });

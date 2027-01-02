/**
 * The tablet as it actually runs: installed, served by its own service worker, and often
 * with no Wi-Fi (CLAUDE.md rules 1, 2, 6 and 9; docs/PLAN.md M4).
 *
 * The other specs exercise the app with the page loaded straight from the server. These
 * run it the way the shop will: the service worker answers every request, including the
 * reload after someone pulls the plug on the router.
 *
 * Everything here uses its own origin (port 8850) and its own fake Apps Script, because a
 * service worker belongs to an origin — sharing 8800 with the rest of the suite would let
 * one test's worker answer another test's page.
 */
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const appServer = require('./static-server');
const h = require('./helpers');

const PORT = 8850;
const ORIGIN = `http://localhost:${PORT}`;

let server;        // the fake Apps Script
let site;          // the static server for app/, with overridable files

test.beforeAll(async () => {
  site = await appServer.start({ port: PORT });
  server = await fake.start({ execPort: 8851, echoPort: 8852, employees: h.STAFF });
});

test.afterAll(async () => {
  await Promise.all([server.stop(), site.stop()]);
});

test.beforeEach(async ({ context }) => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  server.state.loseNextReply = false;
  Object.keys(site.overrides).forEach((k) => delete site.overrides[k]);
  await context.setOffline(false);
});

// ------------------------------------------------------------------ helpers

/** Save the connection the way the manager screen does, then reload into Home. */
async function connect(page) {
  await page.goto(`${ORIGIN}/index.html`);
  await page.waitForSelector('#screen-setup:not([hidden])');
  await page.evaluate(({ url, key }) => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({ k: 'conn', url, key, device: 'Shop tablet' });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }), { url: server.url, key: server.key });
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
}

/**
 * Wait until this page is being served by the service worker — reloading if it is taking its time.
 *
 * A worker that has installed takes control at the next navigation, so a reload is the thing that
 * actually finishes the job; waiting longer only waits longer. That matters because the whole suite
 * runs in one Chromium on one worker, and late in a run the first registration can take tens of
 * seconds — which used to surface as a random failure in whichever service-worker test was unlucky
 * (a different one in each of three runs while M6a was being built). A real tablet reloads too.
 */
async function controlled(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller),
        { timeout: 10000, intervals: [100, 250, 500] }).toBe(true);
      return;
    } catch (err) {
      if (attempt === 2) throw err;
      await page.reload();
      await page.waitForSelector(h.READY);
    }
  }
}

/** What the service worker has put away, newest cache only. */
const cachedUrls = (page) => page.evaluate(async () => {
  const names = await caches.keys();
  const cache = await caches.open(names[names.length - 1]);
  return (await cache.keys()).map((r) => new URL(r.url).pathname).sort();
});

/** A marker that does not survive a page load — proof of whether we reloaded. */
const mark = (page) => page.evaluate(() => { window.__alive = true; });
const stillAlive = (page) => page.evaluate(() => window.__alive === true);

// ------------------------------------------------------------------ install

test('the service worker installs and puts the whole app shell away', async ({ page }) => {
  await connect(page);
  await controlled(page);

  const cached = await cachedUrls(page);
  for (const file of ['/', '/index.html', '/css/app.css', '/js/app.js', '/js/db.js',
                      '/js/manager.js', '/js/pin.js', '/js/state.js', '/js/sync.js',
                      '/js/ui.js', '/js/update.js', '/js/version.js', '/manifest.json',
                      '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']) {
    expect(cached, `${file} should be precached`).toContain(file);
  }

  // the cache is named for the release, so a new version never serves the old files
  const names = await page.evaluate(() => caches.keys());
  const version = await page.evaluate(() => APP_VERSION);
  expect(names).toEqual([`shiftmate-v${version}`]);

  // and the manager panel can say so in plain words
  await page.click('#btn-manager');
  await page.click('#use-pairing-key');
  for (const d of server.key) await page.click(`.key[data-key="${d}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
  await expect(page.locator('#manager-details dt:text-is("Works offline") + dd'))
    .toHaveText('Yes');
});

test('nothing sent to Apps Script is ever cached', async ({ page }) => {
  await connect(page);
  await controlled(page);
  await expect.poll(() => server.state.posts).toBeGreaterThan(0);

  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const all = [];
    for (const name of names) {
      const cache = await caches.open(name);
      (await cache.keys()).forEach((r) => all.push(r.url));
    }
    return all;
  });
  // the fake stands in for script.google.com; nothing from it may be in a cache
  expect(cached.filter((u) => u.includes('8851') || u.includes('8852'))).toEqual([]);
});

test('a file URL gets the file, not the app dressed up as one', async ({ page }) => {
  await connect(page);
  await controlled(page);

  // typing js/version.js into the address bar is a navigation, and until 1.0.0-rc3 the
  // worker answered every navigation with index.html — so the one way to read a tablet's
  // release showed the app instead (M5b)
  const file = await page.goto(`${ORIGIN}/js/version.js`);
  const body = await file.text();
  expect(body).toContain('APP_VERSION');
  expect(body).not.toContain('<!doctype html');

  // the app's own two addresses still open the app, worker and all
  for (const route of ['/index.html', '/']) {
    await page.goto(ORIGIN + route);
    await page.waitForSelector('#screen-home:not([hidden])');
  }
});

// ------------------------------------------------------------------ opening with no Wi-Fi

test('with no Wi-Fi the tablet still opens, still knows the staff, and still takes a PIN',
  async ({ page, context }) => {
    await connect(page);
    await controlled(page);
    await expect(page.locator('.staff-tile')).toHaveCount(h.STAFF.length);

    // the router dies, and someone restarts the tablet
    await context.setOffline(true);
    await page.reload();

    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#home-banner-text')).toContainText('Wi-Fi is down.');

    // the staff list and the PIN hashes came out of IndexedDB, not the network
    await expect(page.locator('.staff-tile')).toHaveCount(h.STAFF.length);
    await expect(page.locator('.staff-tile[data-emp="E004"] .chip')).toContainText('On break');

    // a wrong PIN is still refused, offline
    await h.signIn(page, 'E003', '0000');
    await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");

    // and the right one still works
    for (const d of '5678') await page.click(`.key[data-key="${d}"]`);
    await page.waitForSelector('#screen-day:not([hidden])');
    await expect(page.locator('#day-main-label')).toHaveText('In');
  });

test('taps made offline survive a restart and reach the Time log once, when Wi-Fi is back',
  async ({ page, context }) => {
    await connect(page);
    await controlled(page);

    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('#screen-home:not([hidden])');

    await h.signIn(page, 'E003', '5678');
    await page.waitForSelector('#screen-day:not([hidden])');
    await page.click('#day-main-btn');                       // In
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#foot-sync')).toContainText('1 waiting');

    // restart again, still with no Wi-Fi: the tap must not be lost
    await page.reload();
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#foot-sync')).toContainText('1 waiting');
    await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Working');
    expect(server.state.sheet).toEqual([]);

    await h.signIn(page, 'E003', '5678');
    await page.click('#day-main-btn');                       // Start break
    await page.waitForSelector('#screen-home:not([hidden])');

    // --- Wi-Fi is back
    await context.setOffline(false);
    await expect.poll(() => h.logFor(server, 'E003'), { timeout: 15000 })
      .toEqual(['in', 'break_start']);
    await expect.poll(() => h.pendingCount(page)).toBe(0);
    expect(h.duplicateIds(server)).toEqual([]);
    await expect(page.locator('#home-banner')).toBeHidden();
  });

test('a reply lost on the way back is re-sent after a restart, and still no duplicate row',
  async ({ page, context }) => {
    await connect(page);
    await controlled(page);
    await h.signIn(page, 'E003', '5678');

    // the server writes the row, then the connection drops before the tablet hears back
    server.state.loseNextReply = true;
    await page.click('#day-main-btn');                       // In
    await page.waitForSelector('#screen-home:not([hidden])');

    await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
    await expect.poll(() => h.pendingCount(page)).toBe(1);   // never confirmed: still waiting

    // the tablet is restarted with no Wi-Fi, so it comes up from the service worker cache
    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#foot-sync')).toContainText('1 waiting');

    // Wi-Fi returns and it tries again; the server already holds that event_id
    await context.setOffline(false);
    await expect.poll(() => h.pendingCount(page), { timeout: 15000 }).toBe(0);
    expect(h.logFor(server, 'E003')).toEqual(['in']);
    expect(h.duplicateIds(server)).toEqual([]);
  });

// ------------------------------------------------------------------ a new version

test('a new version waits while someone is signed in, and lands once the tablet is back on Home',
  async ({ page }) => {
    await connect(page);
    await controlled(page);
    const before = await page.evaluate(() => APP_VERSION);
    await mark(page);

    // someone walks up and starts signing in
    await page.click('.staff-tile[data-emp="E003"]');
    await page.waitForSelector('#screen-pin:not([hidden])');

    // meanwhile a new release is published. sw.js itself does not change — only the one
    // version constant it imports (tests/e2e/sw-version.spec.js proves that is enough).
    site.overrides['js/version.js'] = "'use strict';\nvar APP_VERSION = '9.9.9';\n" +
      "if (typeof module !== 'undefined') module.exports = { APP_VERSION: APP_VERSION };\n";
    await page.evaluate(() => SMUpdate.check());

    // it installs in the background and then waits: no reload under someone's finger
    await expect.poll(() => page.evaluate(() => SMUpdate.isWaiting()), { timeout: 15000 })
      .toBe(true);
    await expect(page.locator('#screen-pin')).toBeVisible();
    expect(await stillAlive(page)).toBe(true);

    // ...not mid-PIN...
    for (const d of '5678') await page.click(`.key[data-key="${d}"]`);
    await page.waitForSelector('#screen-day:not([hidden])');
    expect(await page.evaluate(() => SMUpdate.safeToReload())).toBe(false);
    expect(await page.evaluate(() => SMUpdate.isWaiting())).toBe(true);

    // ...and not on My day, not even while a tap is being saved
    await page.click('#day-main-btn');                        // In
    await page.waitForSelector('#screen-confirm:not([hidden])');
    expect(await stillAlive(page)).toBe(true);

    // the confirmation goes back to Home by itself: now the tablet is idle and it lands
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect.poll(() => stillAlive(page).catch(() => false), { timeout: 15000 }).toBe(false);
    await page.waitForSelector('#screen-home:not([hidden])');

    const after = await page.evaluate(() => APP_VERSION);
    expect(after).toBe('9.9.9');
    expect(after).not.toBe(before);

    // the old cache is gone, so the tablet cannot serve a mix of two releases
    expect(await page.evaluate(() => caches.keys())).toEqual(['shiftmate-v9.9.9']);

    // and the tap made just before the update is still on its way, not lost
    await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
    expect(h.duplicateIds(server)).toEqual([]);
  });

test('a new version lands straight away when nobody is using the tablet', async ({ page }) => {
  await connect(page);
  await controlled(page);
  await mark(page);

  site.overrides['js/version.js'] = "'use strict';\nvar APP_VERSION = '9.9.9';\n";
  await page.evaluate(() => SMUpdate.check());

  await expect.poll(() => stillAlive(page).catch(() => false), { timeout: 15000 }).toBe(false);
  await page.waitForSelector('#screen-home:not([hidden])');
  expect(await page.evaluate(() => APP_VERSION)).toBe('9.9.9');
});

test('with no Wi-Fi the update check fails quietly and the app carries on',
  async ({ page, context }) => {
    await connect(page);
    await controlled(page);
    await mark(page);
    await context.setOffline(true);

    // a release goes out while the shop's router is down: the tablet cannot see it, and
    // must not break trying. SMUpdate.check() swallows the failure on purpose.
    site.overrides['js/version.js'] = "'use strict';\nvar APP_VERSION = '9.9.9';\n";
    expect(await page.evaluate(() => SMUpdate.check().then(() => 'settled'))).toBe('settled');

    expect(await page.evaluate(() => SMUpdate.isWaiting())).toBe(false);
    expect(await stillAlive(page)).toBe(true);              // nothing reloaded
    await expect(page.locator('#screen-home')).toBeVisible();
    await expect(page.locator('.staff-tile')).toHaveCount(h.STAFF.length);
    expect(await page.evaluate(() => APP_VERSION)).not.toBe('9.9.9');
  });

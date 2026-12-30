// CLAUDE.md rule 8: an idle tablet must keep telling the Sheet it is alive, every 5
// minutes, with nothing waiting and nobody touching it. The backend emails the owner
// "tablet offline" after two quiet hours, so a heartbeat that stops is a false alarm on
// every quiet morning — which is exactly what the M5b emulator run saw (app 1.0.0-rc2:
// "Last seen" moved only on start-up and on Sync now).
//
// Time is faked with page.clock so eleven minutes pass in a moment.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8841, echoPort: 8842, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async ({ context }) => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  server.state.heartbeats = 0;
  server.state.failNext = false;
  await context.setOffline(false);
});

/** Eleven fake minutes, in one-minute steps so every interval really fires in turn. */
async function pass11Minutes(page) {
  for (let i = 0; i < 11; i++) await page.clock.runFor(60 * 1000);
}

test('an idle tablet heartbeats on its own, and the footer says when it last did',
  async ({ page }) => {
    await page.clock.install();
    await h.connect(page, server);
    await expect(page.locator('#foot-sync')).toContainText('0 waiting');

    // the hello a restarted tablet sends (docs/DECISIONS.md "Storage and sync")
    await expect.poll(() => server.state.heartbeats).toBe(1);
    const atStartUp = await page.locator('#foot-sync').textContent();
    server.state.heartbeats = 0;

    await pass11Minutes(page);

    // 5 min and 10 min: two heartbeats, with nothing waiting and nobody signed in
    await expect.poll(() => server.state.heartbeats).toBeGreaterThanOrEqual(2);
    expect(server.state.lastStatus).toMatchObject({ pending: 0 });

    // a heartbeat IS successful contact with the server: the footer must move
    await expect(page.locator('#foot-sync')).not.toHaveText(atStartUp);
    await expect(page.locator('#foot-sync')).toContainText('Last synced');
  });

test('the heartbeat survives the reload that installs a new version', async ({ page }) => {
  await page.clock.install();
  await h.connect(page, server);
  await expect.poll(() => server.state.heartbeats).toBe(1);

  // app/js/update.js reloads the page when the new worker takes over; everything the old
  // page had armed goes with it, so the new page has to arm its own timers
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
  server.state.heartbeats = 0;

  await pass11Minutes(page);
  await expect.poll(() => server.state.heartbeats).toBeGreaterThanOrEqual(2);
});

test('the heartbeat comes back after no Wi-Fi, and after a POST the server refuses',
  async ({ page, context }) => {
    await page.clock.install();
    await h.connect(page, server);
    await expect.poll(() => server.state.heartbeats).toBe(1);

    // --- no Wi-Fi for a while: the heartbeats fail, and nothing is left stuck
    await context.setOffline(true);
    server.state.heartbeats = 0;
    await pass11Minutes(page);
    expect(server.state.heartbeats).toBe(0);

    await context.setOffline(false);
    await pass11Minutes(page);
    await expect.poll(() => server.state.heartbeats).toBeGreaterThanOrEqual(2);

    // --- the server refuses one POST (a rotated pairing key, a stale deployment)
    server.state.failNext = true;
    server.state.heartbeats = 0;
    await pass11Minutes(page);
    await expect.poll(() => server.state.heartbeats).toBeGreaterThanOrEqual(1);
  });

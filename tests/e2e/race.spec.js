// A bootstrap reply that was built before a tap synced must not erase that tap.
//
// The window is real: refreshBootstrap() runs at start-up, every 10 minutes and on the
// `online` event — and `online` fires a sync at the same moment. If the server builds its
// view of today before the POST lands, but the reply arrives after it, the older list
// would overwrite the newer one and the tap would vanish from the screens even though the
// server has it and the outbox has already dropped it.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8831, echoPort: 8832, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async () => {
  server.state.sheet.length = 0;
  server.state.held.length = 0;
  server.state.holdBootstrap = false;
  server.state.today = h.seededToday();
});

test('a bootstrap reply built before a tap synced does not erase that tap', async ({ page }) => {
  await h.connect(page, server);
  const firstBootstrap = await h.bootstrapAt(page);

  // a bootstrap goes out and is held: its view of today was taken before the tap below
  server.state.holdBootstrap = true;
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => server.state.held.length).toBe(1);

  // tap while that reply is still in flight; it syncs and leaves the outbox
  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
  await expect.poll(() => h.pendingCount(page)).toBe(0);
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Working · in');

  // now the older reply arrives
  server.state.holdBootstrap = false;
  expect(server.releaseBootstraps()).toBe(1);
  await expect.poll(() => h.bootstrapAt(page)).not.toBe(firstBootstrap);

  // the tap is on the server and must still be on the tablet
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Working · in');
  await h.signIn(page, 'E003', '5678');
  await expect(page.locator('#day-main-label')).toHaveText('Start break');
});

test('a bootstrap still replaces taps the server no longer has (a manager deleted the row)',
  async ({ page }) => {
    await h.connect(page, server);
    await h.signIn(page, 'E003', '5678');
    await page.click('#day-main-btn');                   // In
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Working · in');

    // the manager deletes that row in the Sheet, so the next bootstrap no longer lists it
    const before = await h.bootstrapAt(page);
    server.state.sheet.length = 0;
    await page.evaluate(() => SMSync.refreshBootstrap());
    await expect.poll(() => h.bootstrapAt(page)).not.toBe(before);

    await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toHaveText('Not in yet');
  });

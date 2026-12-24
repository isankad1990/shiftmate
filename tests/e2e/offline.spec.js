// With no Wi-Fi the tablet keeps working: taps are saved, the banner counts them, and
// they reach the Time log once the network is back — once each, never twice.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8821, echoPort: 8822, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async ({ context }) => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  server.state.loseNextReply = false;
  await context.setOffline(false);
});

test('taps made with no Wi-Fi are saved, counted on the banner, and sync when it is back',
  async ({ page, context }) => {
    await h.connect(page, server);
    await expect(page.locator('#home-banner')).toBeHidden();

    await context.setOffline(true);
    await expect(page.locator('#home-banner')).toBeVisible();
    await expect(page.locator('#home-banner-text')).toContainText('Wi-Fi is down.');
    await expect(page.locator('#home-banner-text')).toContainText('0 entries will sync');

    // signing in still works: the employee list and PIN hashes came from the last bootstrap
    await h.signIn(page, 'E003', '5678');
    await page.waitForSelector('#screen-day:not([hidden])');
    await page.click('#day-main-btn');                       // In
    await page.waitForSelector('#screen-home:not([hidden])');

    await expect(page.locator('#home-banner-text')).toContainText('1 entry will sync');
    await expect(page.locator('#foot-sync')).toContainText('1 waiting');
    await h.shot(page, '7-home-offline');

    await h.signIn(page, 'E003', '5678');
    await page.click('#day-main-btn');                       // Start break
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#home-banner-text')).toContainText('2 entries will sync');

    // nothing has reached the server yet, but the tablet shows the right state
    expect(server.state.sheet).toEqual([]);
    await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('On break · since');

    // --- Wi-Fi comes back
    await context.setOffline(false);
    await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in', 'break_start']);
    await expect.poll(() => h.pendingCount(page)).toBe(0);
    await expect(page.locator('#home-banner')).toBeHidden();
    await expect(page.locator('#foot-sync')).toContainText('0 waiting');
    expect(h.duplicateIds(server)).toEqual([]);
  });

test('a reply lost on the way back does not create a duplicate row', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');

  // the server will store the row but the tablet will never hear the answer
  server.state.loseNextReply = true;
  await page.click('#day-main-btn');                         // In
  await page.waitForSelector('#screen-home:not([hidden])');

  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
  await expect.poll(() => h.pendingCount(page)).toBe(1);      // still waiting: no confirmation came
  await expect(page.locator('#foot-sync')).toContainText('1 waiting');

  // the tablet re-sends on the next start-up; the server already has that event_id
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.pendingCount(page)).toBe(0);
  expect(h.logFor(server, 'E003')).toEqual(['in']);
  expect(h.duplicateIds(server)).toEqual([]);
});

test('a tap made during a sync does not wait for the next 30-second timer', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');                          // In
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.pendingCount(page)).toBe(0);

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');                          // Start break, right after
  await page.waitForSelector('#screen-home:not([hidden])');

  // well inside the 30 s timer: the follow-up sync must have carried it
  await expect.poll(() => h.pendingCount(page), { timeout: 8000 }).toBe(0);
  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in', 'break_start']);
  expect(h.duplicateIds(server)).toEqual([]);
});

test('a whole offline shift reaches the Time log in order, with no duplicates',
  async ({ page, context }) => {
    await h.connect(page, server);
    await context.setOffline(true);

    for (let i = 0; i < 4; i++) {
      await h.signIn(page, 'E003', '5678');
      await page.click('#day-main-btn');
      await page.waitForSelector('#screen-home:not([hidden])');
    }
    expect(server.state.sheet).toEqual([]);
    await expect(page.locator('#foot-sync')).toContainText('4 waiting');

    await context.setOffline(false);
    await expect.poll(() => h.logFor(server, 'E003'), { timeout: 15000 })
      .toEqual(['in', 'break_start', 'break_end', 'out']);
    expect(h.duplicateIds(server)).toEqual([]);
    await expect.poll(() => h.pendingCount(page)).toBe(0);

    // sent oldest first, as docs/API.md asks
    const times = server.state.sheet.filter((r) => r.emp_id === 'E003').map((r) => r.tablet_time);
    expect(times).toEqual([...times].sort());
  });

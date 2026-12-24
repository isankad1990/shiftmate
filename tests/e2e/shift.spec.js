// A whole shift on the tablet, and a shift that ends with no break.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8801, echoPort: 8802, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async ({ context }) => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  await context.clearCookies();
});

test('Home shows the staff grid with who is working, on a break and finished', async ({ page }) => {
  await h.connect(page, server);

  await expect(page.locator('h1', { hasText: 'Tap your name' })).toBeVisible();
  await expect(page.locator('#home-shop')).toHaveText('Sunrise Café · Time clock');
  await expect(page.locator('.staff-tile')).toHaveCount(6);

  const tile = (id) => page.locator(`.staff-tile[data-emp="${id}"] .chip`);
  await expect(tile('E001')).toHaveText('Working · in 7:58 am');
  await expect(tile('E004')).toHaveText('On break · since 12:40 pm');
  await expect(tile('E005')).toHaveText('Not in yet');
  await expect(tile('E006')).toHaveText('Finished · out 11:30 am');
  await expect(page.locator('#home-summary')).toHaveText('2 working now · 1 on break');

  // nothing waiting and the staff screens show no sync noise
  await expect(page.locator('#home-banner')).toBeHidden();
  await expect(page.locator('#foot-sync')).toContainText('0 waiting');

  await h.shot(page, '1-home');
});

test('the PIN screen greets the staff member and takes four digits', async ({ page }) => {
  await h.connect(page, server);
  await page.click('.staff-tile[data-emp="E004"]');

  await expect(page.locator('#pin-greeting')).toHaveText('Kia ora, Sam');
  await expect(page.locator('#pin-avatar')).toHaveText('SW');
  await expect(page.locator('.key')).toHaveCount(12);

  await page.click('.key[data-key="2"]');
  await page.click('.key[data-key="4"]');
  await expect(page.locator('#pin-dots span.on')).toHaveCount(2);
  await h.shot(page, '2-pin');

  await page.click('.key[data-key="back"]');
  await expect(page.locator('#pin-dots span.on')).toHaveCount(1);
  await page.click('.key[data-key="clear"]');
  await expect(page.locator('#pin-dots span.on')).toHaveCount(0);
});

test('a full shift: In, Start break, End break, Out', async ({ page }) => {
  await h.connect(page, server);

  // --- In
  await h.signIn(page, 'E003', '5678');
  await page.waitForSelector('#screen-day:not([hidden])');
  await expect(page.locator('#day-name')).toHaveText('Priya Shah');
  await expect(page.locator('#day-status')).toHaveText('Not in yet');
  await expect(page.locator('#day-main-label')).toHaveText('In');
  await expect(page.locator('#day-secondary-btn')).toBeHidden();

  await page.click('#day-main-btn');
  await expect(page.locator('#screen-confirm')).toBeVisible();
  await expect(page.locator('#confirm-text')).toContainText('Clocked in');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Working · in');

  // --- Start break (the "clock out without a break" option is offered here only)
  await h.signIn(page, 'E003', '5678');
  await expect(page.locator('#day-status')).toContainText('Working · since');
  await expect(page.locator('#day-main-label')).toHaveText('Start break');
  await expect(page.locator('#day-main-hint')).toHaveText('Tap when you leave for your meal break');
  await expect(page.locator('#day-secondary-btn')).toBeVisible();
  await expect(page.locator('.step').nth(0)).toHaveClass(/is-done/);
  await expect(page.locator('.step').nth(1)).toHaveClass(/is-next/);
  await h.shot(page, '3-myday');

  await page.click('#day-main-btn');
  await expect(page.locator('#confirm-text')).toContainText('Break started');
  await h.shot(page, '5-confirm');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('On break · since');

  // --- End break
  await h.signIn(page, 'E003', '5678');
  await expect(page.locator('#day-status')).toContainText('On break · since');
  await expect(page.locator('#day-main-label')).toHaveText('End break');
  await expect(page.locator('#day-secondary-btn')).toBeHidden();
  await page.click('#day-main-btn');
  await expect(page.locator('#confirm-text')).toContainText('Break ended');
  await page.waitForSelector('#screen-home:not([hidden])');

  // --- Out
  await h.signIn(page, 'E003', '5678');
  await expect(page.locator('#day-main-label')).toHaveText('Out');
  await page.click('#day-main-btn');
  await expect(page.locator('#confirm-text')).toContainText('Clocked out');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toContainText('Finished · out');

  // --- the Time log holds the four taps, once each, in order
  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in', 'break_start', 'break_end', 'out']);
  expect(h.duplicateIds(server)).toEqual([]);
  await expect.poll(() => h.pendingCount(page)).toBe(0);

  // and the shift reads the same on a second day's tap: In is offered again
  await h.signIn(page, 'E003', '5678');
  await expect(page.locator('#day-main-label')).toHaveText('In');
});

test('clock out without a break: Go back changes nothing, Yes records no_break then out',
  async ({ page }) => {
    await h.connect(page, server);

    await h.signIn(page, 'E003', '5678');
    await page.click('#day-main-btn');                       // In
    await page.waitForSelector('#screen-home:not([hidden])');

    await h.signIn(page, 'E003', '5678');
    await page.click('#day-secondary-btn');
    await expect(page.locator('#screen-nobreak')).toBeVisible();
    await expect(page.locator('#nb-title')).toHaveText('Clock out without a break?');
    await expect(page.locator('#nb-body')).toContainText('Priya, you haven’t recorded a break today');
    await expect(page.locator('#nb-body')).toContainText('No break');
    await expect(page.locator('#nb-summary')).toContainText('Today: In ');
    await expect(page.locator('#nb-summary')).toContainText('→ Out ');
    await h.shot(page, '4-nobreak');

    // --- Go back: still on My day, nothing recorded
    await page.click('#nb-back');
    await expect(page.locator('#screen-day')).toBeVisible();
    await expect(page.locator('#day-main-label')).toHaveText('Start break');
    expect(h.logFor(server, 'E003')).toEqual(['in']);

    // --- Yes, clock out
    await page.click('#day-secondary-btn');
    await page.click('#nb-yes');
    await expect(page.locator('#confirm-text')).toContainText('Clocked out');
    await page.waitForSelector('#screen-home:not([hidden])');

    await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in', 'no_break', 'out']);
    expect(h.duplicateIds(server)).toEqual([]);

    // no_break is stamped 1 ms before the out it belongs to
    const rows = server.state.sheet.filter((r) => r.emp_id === 'E003');
    const noBreak = rows.find((r) => r.action === 'no_break');
    const out = rows.find((r) => r.action === 'out');
    expect(Date.parse(out.tablet_time) - Date.parse(noBreak.tablet_time)).toBe(1);

    // the finished shift shows "No break" in the Today panel
    await h.signIn(page, 'E003', '5678');
    await expect(page.locator('.step').nth(1)).toHaveClass(/is-no_break/);
    await expect(page.locator('.step').nth(1).locator('.step-time')).toHaveText('No break');
  });

test('pressing the main button twice records only one tap', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');

  const button = page.locator('#day-main-btn');
  await button.click();
  // the button is disabled the instant it is pressed, so a second press cannot register
  await expect(button).toBeDisabled();
  await button.dispatchEvent('click');               // a determined double tap
  await page.waitForSelector('#screen-home:not([hidden])');

  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
  expect(h.duplicateIds(server)).toEqual([]);
});

test('the heartbeat reports the tablet status even with an empty outbox', async ({ page }) => {
  await h.connect(page, server);
  await expect.poll(() => server.state.lastStatus).not.toBeNull();
  expect(server.state.lastDevice).toBe('Shop tablet');
  expect(server.state.lastStatus).toMatchObject({ pending: 0, oldest: null });
  expect(typeof server.state.lastStatus.version).toBe('string');
  expect(typeof server.state.lastStatus.persisted).toBe('boolean');
});

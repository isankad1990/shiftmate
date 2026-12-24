// Wrong PINs, the 1-minute lockout, and the idle timeouts. The clock is faked so the
// test does not have to wait out a real minute.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;
const FROZEN = new Date('2026-12-09T08:31:00+13:00');

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8811, echoPort: 8812, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async ({ page }) => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  await page.clock.install({ time: FROZEN });
});

test('a wrong PIN shakes and says so, and does not sign anybody in', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '0000');

  await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");
  await expect(page.locator('#screen-pin')).toBeVisible();
  await expect(page.locator('#pin-dots span.on')).toHaveCount(0, { timeout: 5000 });
  expect(server.state.sheet).toEqual([]);
});

test('three wrong PINs lock that employee for one minute', async ({ page }) => {
  await h.connect(page, server);

  await h.signIn(page, 'E003', '0000');
  await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");
  for (const digit of '1111') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");
  for (const digit of '2222') await page.click(`.key[data-key="${digit}"]`);

  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');
  await expect(page.locator('#keypad')).toHaveAttribute('inert', '');
  await h.shot(page, '6-pin-locked');

  // the lock is kept in IndexedDB, so leaving the screen or restarting does not clear it
  await page.click('#pin-back');
  await page.waitForSelector('#screen-home:not([hidden])');
  await page.click('.staff-tile[data-emp="E003"]');
  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');

  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
  await page.click('.staff-tile[data-emp="E003"]');
  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');

  // another employee is unaffected
  await page.click('#pin-back');
  await page.click('.staff-tile[data-emp="E004"]');
  await expect(page.locator('#pin-error')).toHaveText('');
  await expect(page.locator('#keypad')).not.toHaveAttribute('inert', '');
});

test('after the minute the lock lifts by itself and the right PIN works', async ({ page }) => {
  await h.connect(page, server);

  await h.signIn(page, 'E003', '0000');
  for (const digit of '1111') await page.click(`.key[data-key="${digit}"]`);
  for (const digit of '2222') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');

  await page.clock.fastForward(61_000);              // the minute passes (and the idle timeout)
  await page.waitForSelector('#screen-home:not([hidden])');

  await h.signIn(page, 'E003', '5678');
  await page.waitForSelector('#screen-day:not([hidden])');
  await expect(page.locator('#day-name')).toHaveText('Priya Shah');
});

test('a correct PIN clears the earlier wrong tries', async ({ page }) => {
  await h.connect(page, server);

  await h.signIn(page, 'E003', '0000');
  for (const digit of '1111') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");

  for (const digit of '5678') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-day:not([hidden])');
  await page.click('#day-done');

  // two more wrong tries must not lock: the count started again
  await h.signIn(page, 'E003', '0000');
  for (const digit of '1111') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#pin-error')).toHaveText("That PIN didn't match");
});

test('the PIN screen goes back Home after 30 seconds with no input', async ({ page }) => {
  await h.connect(page, server);
  await page.click('.staff-tile[data-emp="E003"]');
  await expect(page.locator('#screen-pin')).toBeVisible();

  await page.clock.fastForward(29_000);
  await expect(page.locator('#screen-pin')).toBeVisible();
  await page.clock.fastForward(2_000);
  await page.waitForSelector('#screen-home:not([hidden])');
});

test('My day goes back Home after 20 seconds idle', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');
  await page.waitForSelector('#screen-day:not([hidden])');

  await page.clock.fastForward(19_000);
  await expect(page.locator('#screen-day')).toBeVisible();
  await page.clock.fastForward(2_000);
  await page.waitForSelector('#screen-home:not([hidden])');
  expect(server.state.sheet).toEqual([]);            // leaving the screen records nothing
});

test('the no-break dialog also times out back Home', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');                 // In
  await page.clock.runFor(2_100);                    // the 2 s confirmation
  await page.waitForSelector('#screen-home:not([hidden])');

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-secondary-btn');
  await expect(page.locator('#screen-nobreak')).toBeVisible();

  await page.clock.fastForward(21_000);
  await page.waitForSelector('#screen-home:not([hidden])');
  expect(h.logFor(server, 'E003')).toEqual(['in']);  // the dialog itself clocked nobody out
});

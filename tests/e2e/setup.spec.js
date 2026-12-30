// First-time setup: nothing is saved until the link and the key both work.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;
const GOOD_URL = 'https://script.google.com/macros/s/AKfycbxShiftMateTest/exec';

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8841, echoPort: 8842, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async () => {
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  // one shop tablet per shop (M6-0): without this, the second test to connect is refused
  server.state.devices.length = 0;
});

async function fillSetup(page, { url, key, device }) {
  await page.fill('#setup-url', url);
  await page.fill('#setup-key', key);
  if (device !== undefined) await page.fill('#setup-device', device);
}

test('with no connection saved, the app opens straight to setup', async ({ page }) => {
  await page.goto('/index.html');
  await expect(page.locator('#screen-setup')).toBeVisible();
  await expect(page.locator('#setup-title')).toHaveText('Connect this tablet');
  await expect(page.locator('#screen-home')).toBeHidden();
  await expect(page.locator('#setup-device')).toHaveValue('Shop tablet');
  await expect(page.locator('#setup-cancel')).toBeHidden();
  await h.shot(page, '8-setup');
});

test('the pairing key is masked, with a show toggle', async ({ page }) => {
  await page.goto('/index.html');
  await page.fill('#setup-key', '12345678');
  await expect(page.locator('#setup-key')).toHaveAttribute('type', 'password');

  await page.click('#setup-key-show');
  await expect(page.locator('#setup-key')).toHaveAttribute('type', 'text');
  await expect(page.locator('#setup-key-show')).toHaveText('Hide');

  await page.click('#setup-key-show');
  await expect(page.locator('#setup-key')).toHaveAttribute('type', 'password');
});

test('a link that is not the web app link is refused without a network call', async ({ page }) => {
  await page.goto('/index.html');
  await fillSetup(page, { url: 'https://docs.google.com/spreadsheets/d/abc/edit', key: '12345678' });
  await page.click('#setup-save');

  await expect(page.locator('#setup-result')).toHaveClass(/result-bad/);
  await expect(page.locator('#setup-result')).toContainText('not the web app link');
  await expect(page.locator('#setup-url')).toHaveClass(/is-bad/);
  expect(server.state.bootstraps).toBe(0);
  await expect.poll(() => h.savedConn(page)).toBe(null);
  await h.shot(page, '9-setup-bad-link');
});

test('a /dev link is refused too', async ({ page }) => {
  await page.goto('/index.html');
  await fillSetup(page, { url: 'https://script.google.com/macros/s/AKfycbx/dev', key: '12345678' });
  await page.click('#setup-save');
  await expect(page.locator('#setup-result')).toContainText('/exec');
  await expect.poll(() => h.savedConn(page)).toBe(null);
});

test('a key that is not 8 digits is refused without a network call', async ({ page }) => {
  await page.goto('/index.html');
  await fillSetup(page, { url: GOOD_URL, key: '1234' });
  await page.click('#setup-save');

  await expect(page.locator('#setup-result')).toContainText('8 digits');
  await expect(page.locator('#setup-key')).toHaveClass(/is-bad/);
  expect(server.state.bootstraps).toBe(0);
  await expect.poll(() => h.savedConn(page)).toBe(null);
});

test('a wrong pairing key is refused by the Sheet and nothing is saved', async ({ page }) => {
  await page.goto('/index.html');
  await h.proxyToFake(page, server, GOOD_URL);
  await fillSetup(page, { url: GOOD_URL, key: '87654321' });
  await page.click('#setup-save');

  await expect(page.locator('#setup-result')).toHaveClass(/result-bad/);
  await expect(page.locator('#setup-result')).toContainText('pairing key was not accepted');
  await expect(page.locator('#setup-key')).toHaveClass(/is-bad/);
  await expect.poll(() => h.savedConn(page)).toBe(null);
});

test('a link that cannot be reached says so plainly and nothing is saved', async ({ page }) => {
  await page.goto('/index.html');
  await page.route(`${GOOD_URL}**`, (route) => route.abort('connectionrefused'));
  await fillSetup(page, { url: GOOD_URL, key: '12345678' });
  await page.click('#setup-save');

  await expect(page.locator('#setup-result')).toHaveClass(/result-bad/);
  await expect(page.locator('#setup-result')).toContainText('Could not reach that link');
  await expect.poll(() => h.savedConn(page)).toBe(null);
  await h.shot(page, '10-setup-unreachable');
});

test('a good link and key are saved, and the tablet goes to Home with the staff list',
  async ({ page }) => {
    await page.goto('/index.html');
    await h.proxyToFake(page, server, GOOD_URL);
    await fillSetup(page, { url: GOOD_URL, key: '12345678', device: 'Counter tablet' });
    await page.click('#setup-save');

    await expect(page.locator('#setup-result')).toHaveClass(/result-ok/);
    await expect(page.locator('#setup-result')).toContainText('Connected to Sunrise Café');
    await expect(page.locator('#setup-result')).toContainText('6 people');
    await h.shot(page, '11-setup-ok');

    await page.waitForSelector('#screen-home:not([hidden])');
    await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(6);
    await expect(page.locator('#home-shop')).toHaveText('Sunrise Café · Time clock');

    // Change A: the token is saved, the pairing key is NOT (docs/M6-PLAN.md §2.4a)
    const conn = await h.savedConn(page);
    expect(conn).toMatchObject({ device: 'Counter tablet', url: GOOD_URL, deviceKind: 'shop_tablet' });
    expect(conn.key).toBe('');
    expect(conn.token).toMatch(/^[0-9a-f]{64}$/);
    expect(conn.deviceId).toBe('D1');
    // and the field it was typed into is emptied too, so it is not left sitting in the DOM
    await expect(page.locator('#setup-key')).toHaveValue('');

    // the device name reaches the Sheet's Tablet status tab
    await expect.poll(() => server.state.lastDevice).toBe('Counter tablet');
  });

test('a blank device name falls back to "Shop tablet"', async ({ page }) => {
  await page.goto('/index.html');
  await h.proxyToFake(page, server, GOOD_URL);
  await fillSetup(page, { url: GOOD_URL, key: '12345678', device: '   ' });
  await page.click('#setup-save');
  await page.waitForSelector('#screen-home:not([hidden])');
  expect((await h.savedConn(page)).device).toBe('Shop tablet');
});

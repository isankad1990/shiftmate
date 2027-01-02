// M6-0, the auth spine: device tokens, one shop tablet per shop, the rc3 migration, and the
// ShiftMate admin door now that the pairing key is not stored on the tablet (docs/M6-PLAN.md §2).
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;
const GOOD_URL = 'https://script.google.com/macros/s/AKfycbxShiftMateTest/exec';

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8851, echoPort: 8852, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async () => {
  server.state.sheet.length = 0;
  server.state.devices.length = 0;
  server.state.ops.length = 0;
  server.state.today = h.seededToday();
  server.state.legacyPosts = true;
  server.state.employees = h.STAFF.slice();
});

async function fillSetup(page, { url, key, device }) {
  await page.fill('#setup-url', url);
  await page.fill('#setup-key', key);
  if (device !== undefined) await page.fill('#setup-device', device);
}

// ------------------------------------------------------------------ connecting
test('connecting trades the pairing key for a device token, and keeps only the token',
  async ({ page }) => {
    await page.goto('/index.html');
    await h.proxyToFake(page, server, GOOD_URL);
    await fillSetup(page, { url: GOOD_URL, key: '12345678', device: 'Shop tablet' });
    await page.click('#setup-save');
    await page.waitForSelector('#screen-home:not([hidden])');

    const conn = await h.savedConn(page);
    expect(conn.key).toBe('');
    expect(conn.token).toMatch(/^[0-9a-f]{64}$/);
    expect(conn.deviceKind).toBe('shop_tablet');

    // the server holds one shop tablet, and what it holds is a token it issued
    expect(server.state.devices).toHaveLength(1);
    expect(server.state.devices[0].kind).toBe('shop_tablet');
    expect(server.state.devices[0].token).toBe(conn.token);

    // and from here on every call carries the token, never the key
    await expect.poll(() => server.state.ops.includes('bootstrap')).toBe(true);
    expect(server.state.ops).toContain('connectTablet');
  });

test('a second shop tablet is refused by the server, and told what the first still holds',
  async ({ page }) => {
    // a tablet is already registered, with three taps it has not managed to send
    const first = server.issueToken('shop_tablet', 'Front counter');
    server.state.devices[0].pending = 3;
    server.state.devices[0].lastSeenAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();

    await page.goto('/index.html');
    await h.proxyToFake(page, server, GOOD_URL);
    await fillSetup(page, { url: GOOD_URL, key: '12345678', device: 'A second tablet' });
    await page.click('#setup-save');

    await expect(page.locator('#setup-result')).toHaveClass(/result-bad/);
    await expect(page.locator('#setup-result')).toContainText('already has a shop tablet');
    await expect(page.locator('#setup-result')).toContainText('Front counter');
    await expect(page.locator('#setup-result')).toContainText('3 entries waiting');
    await expect.poll(() => h.savedConn(page)).toBe(null);
    // the real tablet's registration is untouched
    expect(server.state.devices).toHaveLength(1);
    expect(server.state.devices[0].token).toBe(first.token);
  });

test('a tablet whose token the admin revoked is told it was removed', async ({ page }) => {
  await h.connect(page, server);
  server.state.devices[0].revokedAt = new Date().toISOString();

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');

  // the tap is kept — a revoked device loses its access, never its records
  await expect.poll(() => h.pendingCount(page)).toBe(1);
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
  await page.click('#manager-sync');
  await expect(page.locator('#manager-result')).toContainText('ShiftMate removed this device');
  expect(h.logFor(server, 'E003')).toEqual([]);
});

// ------------------------------------------------------------------ the rc3 migration
test('a tablet upgraded from 1.0.x claims its registration and forgets the key',
  async ({ page }) => {
    // it has synced before this upgrade, so the Sheet already holds a tablet row with no token
    server.state.devices.push({ id: 'D1', kind: 'shop_tablet', name: 'Shop tablet', empId: null,
                                token: '', revokedAt: null, legacy: true, lastSeenAt: null,
                                appVersion: '1.0.0-rc3', pending: 0 });

    await h.connectLegacy(page, server);

    // the claim takes over that same row: no second tablet, and the slot is not tripped
    await expect.poll(() => server.state.devices.length).toBe(1);
    await expect.poll(() => server.state.devices[0].legacy).toBe(false);
    await expect.poll(async () => (await h.savedConn(page)).token).toMatch(/^[0-9a-f]{64}$/);
    const conn = await h.savedConn(page);
    expect(conn.key).toBe('');
    expect(conn.deviceId).toBe('D1');
    expect(server.state.devices[0].token).toBe(conn.token);
    expect(server.state.ops).toContain('claimTablet');
  });

test('an upgraded tablet with no Wi-Fi keeps working, and claims later', async ({ page }) => {
  // the upgrade lands on a shop with no Wi-Fi: the claim cannot go through, and must not matter
  server.state.devices.push({ id: 'D1', kind: 'shop_tablet', name: 'Shop tablet', empId: null,
                              token: '', revokedAt: null, legacy: true, lastSeenAt: null,
                              appVersion: '1.0.0-rc3', pending: 0 });
  await h.writeConn(page, { url: server.url, device: 'Shop tablet', key: server.key, token: '',
                            deviceId: '', deviceKind: 'shop_tablet' });
  // the Sheet cannot be written to: the claim fails, and so does every tap
  await page.route('**/exec**', (route) =>
    (route.request().method() === 'POST' ? route.abort() : route.continue()));
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(6);

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.pendingCount(page)).toBe(1);
  expect((await h.savedConn(page)).key).toBe(server.key, 'the key is kept until the claim succeeds');
  expect((await h.savedConn(page)).token).toBe('');

  // Wi-Fi comes back: it claims the registration, forgets the key, and sends what it held
  await page.unroute('**/exec**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => h.pendingCount(page)).toBe(0);
  await expect.poll(async () => (await h.savedConn(page)).key).toBe('');
  await expect.poll(async () => (await h.savedConn(page)).token).toMatch(/^[0-9a-f]{64}$/);
  expect(server.state.devices).toHaveLength(1);
  expect(h.logFor(server, 'E003')).toEqual(['in']);
});

// ------------------------------------------------------------------ the admin door
test('the pairing key is checked by the server and never saved', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');
  await page.click('#use-pairing-key');
  await expect(page.locator('#pin-greeting')).toHaveText('ShiftMate admin');
  await expect(page.locator('#pin-help')).toContainText('not kept on this tablet');

  for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
  expect(server.state.ops).toContain('adminSignIn');
  expect((await h.savedConn(page)).key).toBe('', 'typing it does not store it');
});

test('with no Wi-Fi the admin door cannot be opened, but a manager PIN still works',
  async ({ page }) => {
    await h.connect(page, server);
    await page.context().setOffline(true);

    await page.click('#btn-manager');
    await page.click('#use-pairing-key');
    for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
    await expect(page.locator('#pin-error')).toContainText('Could not reach');
    await expect(page.locator('#screen-manager')).toBeHidden();

    // the manager's own PIN is checked against the cached hash, so the panel still opens
    await page.click('#pin-back');
    await page.click('#manager-grid .staff-tile[data-emp="E001"]');
    for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
    await page.waitForSelector('#screen-manager:not([hidden])');
    await expect(page.locator('#manager-status')).toContainText('No Wi-Fi');
    await expect(page.locator('#manager-details dt:text-is("Registered as") + dd')).toHaveText('D1');
    // and Sync now is still there, so anything waiting can go the moment Wi-Fi returns
    await expect(page.locator('#manager-sync')).toBeEnabled();
  });

// ------------------------------------------------------------------ manager devices
test('the server refuses taps from a manager device, and the taps are kept', async ({ page }) => {
  const phone = server.issueToken('manager', 'Manager phone', 'E001');
  await h.writeConn(page, { url: server.url, device: 'Manager phone', key: '', token: phone.token,
                            deviceId: phone.deviceId, deviceKind: 'manager' });
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');

  // M6-0 does not yet hide the staff screens on a manager device (that is M6d) — but the server
  // already refuses the tap, so no manager device can ever invent one
  await expect.poll(() => h.pendingCount(page)).toBe(1);
  expect(h.logFor(server, 'E003')).toEqual([]);
  await expect.poll(() => server.state.ops.includes('events')).toBe(true);
});

// ------------------------------------------------------------------ PIN lengths
test('a manager with a 6-digit PIN submits on the sixth digit', async ({ page }) => {
  server.state.employees = h.STAFF.map((e) =>
    (e.id === 'E001' ? Object.assign({}, e, { pin: '481902' }) : e));
  await h.connect(page, server);

  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  await expect(page.locator('#pin-sub')).toContainText('6-digit PIN');
  await expect(page.locator('#pin-dots span')).toHaveCount(6);

  // five digits is not a PIN: nothing is submitted
  for (const digit of '48190') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#screen-manager')).toBeHidden();
  await page.click('.key[data-key="2"]');
  await page.waitForSelector('#screen-manager:not([hidden])');
});

test('staff still have four digits, next to a manager who has six', async ({ page }) => {
  server.state.employees = h.STAFF.map((e) =>
    (e.id === 'E001' ? Object.assign({}, e, { pin: '481902' }) : e));
  await h.connect(page, server);

  await page.click('#staff-grid .staff-tile[data-emp="E003"]');
  await expect(page.locator('#pin-sub')).toContainText('4-digit PIN');
  await expect(page.locator('#pin-dots span')).toHaveCount(4);
  for (const digit of '5678') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-day:not([hidden])');
});

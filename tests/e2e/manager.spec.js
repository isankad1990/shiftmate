// Manager sign-in, the status panel, and changing the connection.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8851, echoPort: 8852, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async ({ context }) => {
  // the registry too: one shop tablet per shop, so a row left by the previous test would both
  // refuse the next connect and shift every device id along
  server.state.devices.length = 0;
  server.state.sheet.length = 0;
  server.state.today = h.seededToday();
  server.state.employees = h.STAFF.slice();
  server.state.failNext = false;
  server.state.omitOpenShifts = false;
  await context.setOffline(false);
});

// ------------------------------------------------------------------ sign-in
test('the sign-in screen names the shop and offers the ShiftMate admin door', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');
  // the subtitle is the shop name here too, as it is on the panel - not the word "ShiftMate"
  await expect(page.locator('#signin-shop')).toHaveText('Sunrise Café');
  // and the link is named for what it opens, not for the thing you type into it
  await expect(page.locator('#use-pairing-key')).toHaveText('ShiftMate admin');
});

test('the Manager button offers only the managers, plus the pairing key', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');

  await expect(page.locator('#screen-manager-signin')).toBeVisible();
  await expect(page.locator('#manager-grid .staff-tile')).toHaveCount(1);
  await expect(page.locator('#manager-grid .staff-tile[data-emp="E001"] .staff-name'))
    .toHaveText('Aroha Ngata');
  await expect(page.locator('#manager-grid .staff-tile[data-emp="E003"]')).toHaveCount(0);
  await expect(page.locator('#use-pairing-key')).toBeVisible();
  await h.shot(page, '12-manager-signin');
});

test('a manager PIN opens the panel; a staff PIN is not offered at all', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');

  await expect(page.locator('#pin-greeting')).toHaveText('Kia ora, Aroha');
  await expect(page.locator('#pin-sub')).toHaveText('Enter your 4-digit PIN to open the manager screen.');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);

  await expect(page.locator('#screen-manager')).toBeVisible();
  await expect(page.locator('#manager-shop')).toHaveText('Sunrise Café');
});

test('the 8-digit pairing key opens the panel too', async ({ page }) => {
  await h.connect(page, server);
  await page.click('#btn-manager');
  await page.click('#use-pairing-key');

  await expect(page.locator('#pin-greeting')).toHaveText('ShiftMate admin');
  await expect(page.locator('#pin-dots span')).toHaveCount(8);
  await h.shot(page, '13-pairing-key');

  for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#screen-manager')).toBeVisible();
});

test('a wrong pairing key three times locks it for a minute, and staff are unaffected',
  async ({ page }) => {
    await page.clock.install({ time: new Date('2026-12-09T08:31:00+13:00') });
    await h.connect(page, server);
    await page.click('#btn-manager');
    await page.click('#use-pairing-key');

    for (const attempt of ['00000000', '11111111']) {
      for (const digit of attempt) await page.click(`.key[data-key="${digit}"]`);
      await expect(page.locator('#pin-error')).toHaveText('That pairing key didn’t match');
    }
    for (const digit of '22222222') await page.click(`.key[data-key="${digit}"]`);
    await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');
    await expect(page.locator('#keypad')).toHaveAttribute('inert', '');

    // the lock is on the pairing key only: staff can still clock in
    await page.click('#pin-back');
    await page.click('#signin-close');
    await h.signIn(page, 'E003', '5678');
    await expect(page.locator('#screen-day')).toBeVisible();

    // and it survives a restart, then lifts after the minute
    await page.reload();
    await page.waitForSelector('#screen-home:not([hidden])');
    await page.click('#btn-manager');
    await page.click('#use-pairing-key');
    await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');

    await page.clock.fastForward(61_000);
    await page.waitForSelector('#screen-home:not([hidden])');
    await page.click('#btn-manager');
    await page.click('#use-pairing-key');
    await expect(page.locator('#pin-error')).toHaveText('');
    for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
    await expect(page.locator('#screen-manager')).toBeVisible();
  });

test('a wrong manager PIN three times locks that manager', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-09T08:31:00+13:00') });
  await h.connect(page, server);
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');

  for (const attempt of ['0000', '1111', '2222']) {
    for (const digit of attempt) await page.click(`.key[data-key="${digit}"]`);
  }
  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');

  // the same person's staff sign-in uses the same PIN, so it is locked as well
  await page.click('#pin-back');
  await page.click('#signin-close');
  await page.click('#staff-grid .staff-tile[data-emp="E001"]');
  await expect(page.locator('#pin-error')).toHaveText('Sign-in locked for 1 minute');
});

test('with no manager in the Sheet, the pairing key is the way in', async ({ page }) => {
  server.state.employees = h.STAFF.map((e) => Object.assign({}, e, { manager: false }));
  await h.connect(page, server);
  await page.click('#btn-manager');

  await expect(page.locator('#manager-grid .staff-tile')).toHaveCount(0);
  await expect(page.locator('#manager-none')).toBeVisible();
  await page.click('#use-pairing-key');
  for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
  await expect(page.locator('#screen-manager')).toBeVisible();
});

// ------------------------------------------------------------------ the panel
/** Let bootstrap through but drop every POST: taps stay in the outbox, as if offline. */
const blockPosts = (page) => page.route('**/exec', (route) =>
  (route.request().method() === 'POST' ? route.abort() : route.continue()));

/**
 * Open the panel the way a manager does: their own PIN, checked against the cached pinHash, so
 * it works with no Wi-Fi. Most of these tests block POSTs, and since M6-0 the ShiftMate admin
 * door is a POST (the pairing key is not stored on the tablet any more), so it needs the network.
 */
async function openPanel(page) {
  await page.click('#btn-manager');
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
}

/** The ShiftMate admin door: the pairing key, checked by the server. Needs Wi-Fi. */
async function openPanelAsAdmin(page) {
  await page.click('#btn-manager');
  await page.click('#use-pairing-key');
  for (const digit of '12345678') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
}

test('the panel shows what this tablet is doing, and names the Sheet without linking to it',
  async ({ page }) => {
    await h.connect(page, server, 'Counter tablet');
    await openPanel(page);

    // the rows a manager watches are in the main list...
    const value = (label) => page.locator(`#manager-status dt:text-is("${label}") + dd`);
    await expect(value('Connection')).toHaveText('Connected');
    await expect(value('Waiting to send')).toHaveText('0');
    await expect(value('Oldest waiting')).toHaveText('—');
    await expect(value('Last sync')).not.toHaveText('Not synced yet');
    // ...and the technical ones are in the Details grid below it, small and two to a line
    const fact = (label) => page.locator(`#manager-details dt:text-is("${label}") + dd`);
    await expect(fact('Device name')).toHaveText('Counter tablet');
    await expect(fact('App version')).not.toBeEmpty();
    await expect(fact('Storage protected')).toHaveText(/Yes|No/);
    await expect(fact('Registered as')).toHaveText('D1');

    await expect(page.locator('#screen-manager')).toContainText(
      'Staff, PINs and times are edited in the ShiftMate Google Sheet.');
    // app pinning must not be escapable from the tablet
    await expect(page.locator('#screen-manager a')).toHaveCount(0);

    await h.shot(page, '14-manager-panel');
  });

test('Sync now sends what is waiting and says so', async ({ page }) => {
  await h.connect(page, server);
  await h.signIn(page, 'E003', '5678');
  await page.route('**/exec', (route) =>
    (route.request().method() === 'POST' ? route.abort() : route.continue()));
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.pendingCount(page)).toBe(1);

  await openPanel(page);
  const value = (label) => page.locator(`#manager-status dt:text-is("${label}") + dd`);
  await expect(value('Waiting to send')).toHaveText('1');
  await expect(value('Oldest waiting')).not.toHaveText('—');

  await page.unroute('**/exec');
  await page.click('#manager-sync');
  await expect(page.locator('#manager-result')).toHaveClass(/result-ok/);
  await expect(page.locator('#manager-result')).toContainText('Sent');
  await expect(value('Waiting to send')).toHaveText('0');
  expect(h.logFor(server, 'E003')).toEqual(['in']);
});

test('Refresh staff list picks up someone added to the Sheet', async ({ page }) => {
  await h.connect(page, server);
  await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(6);

  server.state.employees = h.STAFF.concat([{ id: 'E007', name: 'Nina Patel', pin: '4321' }]);
  await openPanel(page);
  await page.click('#manager-refresh');

  await expect(page.locator('#manager-result')).toHaveClass(/result-ok/);
  await expect(page.locator('#manager-result')).toContainText('7 people');
  await page.click('#manager-close');
  await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(7);
});

test('Allow notifications asks, and reports what happened', async ({ page, context }) => {
  await context.grantPermissions(['notifications'], { origin: 'http://localhost:8800' });
  await h.connect(page, server);
  await openPanel(page);

  await page.click('#manager-notify');
  await expect(page.locator('#manager-result')).toHaveClass(/result-ok/);
  await expect(page.locator('#manager-result')).toContainText('Notifications allowed');
  await expect(page.locator('#manager-result')).toContainText('No notifications are ever sent.');
});

test('a sync problem is reported on the panel', async ({ page }) => {
  await h.connect(page, server);
  await openPanel(page);
  await page.route('**/exec', (route) =>
    (route.request().method() === 'POST' ? route.abort() : route.continue()));

  await page.click('#manager-sync');
  await expect(page.locator('#manager-result')).toHaveClass(/result-bad/);
  await expect(page.locator('#manager-error')).toBeVisible();
  const value = (label) => page.locator(`#manager-status dt:text-is("${label}") + dd`);
  await expect(value('Connection')).toHaveText('Problem');
});

test('the panel closes itself after 60 seconds untouched', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-09T08:31:00+13:00') });
  await h.connect(page, server);
  await openPanel(page);

  await page.clock.fastForward(59_000);
  await expect(page.locator('#screen-manager')).toBeVisible();
  await page.clock.fastForward(2_000);
  await page.waitForSelector('#screen-home:not([hidden])');
});

// ------------------------------------------------------------------ clock drift
test('a tablet clock more than two minutes out is called out on the panel', async ({ page }) => {
  // the tablet thinks it is nine minutes later than the Sheet does
  await page.clock.install({ time: new Date(Date.now() + 9 * 60 * 1000) });
  await h.connect(page, server);
  await openPanel(page);

  await expect(page.locator('#manager-drift')).toBeVisible();
  await expect(page.locator('#manager-drift')).toContainText('clock is wrong');
  await expect(page.locator('#manager-drift')).toContainText('9 minutes ahead of');
  await h.shot(page, '15-manager-drift');
});

test('a tablet clock that agrees with the Sheet says nothing', async ({ page }) => {
  await h.connect(page, server);
  await openPanel(page);
  await expect(page.locator('#manager-drift')).toBeHidden();
});

// ------------------------------------------------------------------ never clocked out
test('a shift from an earlier day with no Out is listed for the manager', async ({ page }) => {
  await h.connect(page, server);

  // yesterday's clock-in never reached the Sheet and was never followed by an Out
  await blockPosts(page);
  await h.seedOutbox(page, [{
    event_id: 'left-open-1', emp_id: 'E005', action: 'in',
    tablet_time: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
  }]);
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');

  // the staff screens still behave normally: nobody is stuck
  await expect(page.locator('.staff-tile[data-emp="E005"] .chip')).toHaveText('Not in yet');

  await openPanel(page);
  await expect(page.locator('#manager-open-shifts')).toBeVisible();
  await expect(page.locator('#manager-open-shifts')).toContainText('never clocked out');
  await expect(page.locator('#manager-open-shifts')).toContainText('Mele Tupou');
  await expect(page.locator('#manager-open-shifts')).toContainText('Google Sheet');
  // the Sheet answered with its own list, so the notice no longer says where it came from
  await expect(page.locator('#manager-open-shifts')).not.toContainText('this tablet');
  await h.shot(page, '16-manager-open-shift');
});

test('nobody left open means no notice', async ({ page }) => {
  await h.connect(page, server);
  await openPanel(page);
  await expect(page.locator('#manager-open-shifts')).toBeHidden();
});

test('an open shift this tablet never saw is listed from the Sheet', async ({ page }) => {
  // Priya clocked in two days ago on another tablet and never clocked out: only the
  // Sheet knows, and bootstrap is the only way this tablet can hear about it
  const day = h.nzDayKey(2);
  server.state.sheet.push(h.sheetRow('E003', 'in', day, '08:30'));
  await h.connect(page, server);

  await openPanel(page);
  await expect(page.locator('#manager-open-shifts')).toBeVisible();
  await expect(page.locator('#manager-open-shifts')).toContainText('Priya Shah');
  await expect(page.locator('#manager-open-shifts')).toContainText(h.shopDayLabel(day));
  await expect(page.locator('#manager-open-shifts')).not.toContainText('this tablet');
  // that older day stays off the staff screens
  await expect(page.locator('.staff-tile[data-emp="E003"] .chip')).toHaveText('Not in yet');
  await h.shot(page, '18-manager-open-shift-from-sheet');
});

test('the Sheet and this tablet naming the same shift list it once', async ({ page }) => {
  const day = h.nzDayKey(1);
  const row = h.sheetRow('E003', 'in', day, '08:30');
  server.state.sheet.push(row);
  await h.connect(page, server);
  // the same tap is still in this tablet's outbox as well (a sync that never completed)
  await h.seedOutbox(page, [{ event_id: row.event_id, emp_id: 'E003', action: 'in',
                              tablet_time: row.tablet_time }]);
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');

  await openPanel(page);
  await expect(page.locator('#manager-open-shifts li')).toHaveCount(1);
});

test('a time the manager adds in the Sheet takes the notice away', async ({ page }) => {
  const day = h.nzDayKey(2);
  server.state.sheet.push(h.sheetRow('E003', 'in', day, '08:30'));
  await h.connect(page, server);
  await openPanel(page);
  await expect(page.locator('#manager-open-shifts')).toBeVisible();

  // the manager types the missing Out on the Time log tab, then taps Refresh staff list
  server.state.sheet.push(h.sheetRow('E003', 'out', day, '16:30'));
  await page.click('#manager-refresh');
  await expect(page.locator('#manager-result')).toContainText('Staff list updated');
  await expect(page.locator('#manager-open-shifts')).toBeHidden();
});

test('an Out still waiting in the outbox answers the Sheet, with no notice', async ({ page }) => {
  const day = h.nzDayKey(1);
  server.state.sheet.push(h.sheetRow('E003', 'in', day, '08:30'));
  await h.connect(page, server);
  // the Out was tapped but has not reached the Sheet yet: nothing for a manager to fix
  await blockPosts(page);
  await h.seedOutbox(page, [{ event_id: 'late-out', emp_id: 'E003', action: 'out',
                              tablet_time: h.nzAt(day, '16:30') }]);
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');

  await openPanel(page);
  await expect(page.locator('#manager-open-shifts')).toBeHidden();
});

test('a web app deployed before M5 still gets the notice, and is told where it came from',
  async ({ page }) => {
    server.state.omitOpenShifts = true;
    await h.connect(page, server);
    await blockPosts(page);
    await h.seedOutbox(page, [{
      event_id: 'left-open-old', emp_id: 'E005', action: 'in',
      tablet_time: h.nzAt(h.nzDayKey(1), '09:00'),
    }]);
    await page.reload();
    await page.waitForSelector('#screen-home:not([hidden])');

    await openPanel(page);
    await expect(page.locator('#manager-open-shifts')).toContainText('Mele Tupou');
    await expect(page.locator('#manager-open-shifts')).toContainText('this tablet');
  });

// ------------------------------------------------------------------ change connection
test('changing the connection with nothing waiting goes straight to setup', async ({ page }) => {
  await h.connect(page, server, 'Counter tablet');
  await openPanel(page);
  await page.click('#manager-change');

  await expect(page.locator('#screen-setup')).toBeVisible();
  await expect(page.locator('#setup-title')).toHaveText('Change the connection');
  await expect(page.locator('#setup-cancel')).toBeVisible();
  await expect(page.locator('#setup-device')).toHaveValue('Counter tablet');
  await expect(page.locator('#screen-change-conn')).toBeHidden();
});

test('changing with entries waiting warns, needs a second confirm, and deletes nothing',
  async ({ page }) => {
    await h.connect(page, server);
    await h.signIn(page, 'E003', '5678');
    await page.route('**/exec', (route) =>
      (route.request().method() === 'POST' ? route.abort() : route.continue()));
    await page.click('#day-main-btn');
    await page.waitForSelector('#screen-home:not([hidden])');
    await expect.poll(() => h.pendingCount(page)).toBe(1);

    await openPanel(page);
    await page.click('#manager-change');

    await expect(page.locator('#screen-change-conn')).toBeVisible();
    await expect(page.locator('#cc-body')).toContainText('1 entry has not reached the current Sheet');
    await expect(page.locator('#cc-body')).toContainText('sent to the NEW Sheet');
    await h.shot(page, '17-change-connection-warning');

    // Go back: still on the panel, nothing changed, nothing deleted
    await page.click('#cc-back');
    await expect(page.locator('#screen-manager')).toBeVisible();
    expect(await h.pendingCount(page)).toBe(1);

    // the second confirm goes on to setup, and the waiting entry is still there
    await page.click('#manager-change');
    await expect(page.locator('#screen-change-conn')).toBeVisible();
    await page.click('#cc-go');
    await expect(page.locator('#screen-setup')).toBeVisible();
    expect(await h.pendingCount(page)).toBe(1);
    expect(await h.savedConn(page)).not.toBeNull();
  });

test('Cancel on the change screen goes back to the panel with the connection untouched',
  async ({ page }) => {
    await h.connect(page, server, 'Counter tablet');
    const before = await h.savedConn(page);
    await openPanel(page);
    await page.click('#manager-change');
    await page.fill('#setup-url', 'https://script.google.com/macros/s/SOMETHING_ELSE/exec');
    await page.click('#setup-cancel');

    await expect(page.locator('#screen-manager')).toBeVisible();
    expect(await h.savedConn(page)).toEqual(before);
  });

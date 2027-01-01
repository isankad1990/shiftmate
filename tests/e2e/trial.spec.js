// M6a, the trial lock (docs/M6-PLAN.md §3).
//
// The promise this milestone has to keep: a shop that does not renew stops being able to clock in,
// and NOT ONE TAP is lost doing it. Taps made before the end date are stored however late they
// sync; taps made after it are held on the tablet until the licence is sorted, and land with their
// original time when it is.
'use strict';
const { test, expect } = require('@playwright/test');
const fake = require('./fake-apps-script');
const h = require('./helpers');

let server;

test.beforeAll(async () => {
  server = await fake.start({ execPort: 8891, echoPort: 8892, employees: h.STAFF });
});

test.afterAll(async () => { await server.stop(); });

test.beforeEach(async () => {
  server.state.sheet.length = 0;
  server.state.devices.length = 0;
  server.state.ops.length = 0;
  server.state.today = h.seededToday();
  server.state.trialEnd = null;
  server.state.employees = h.STAFF.slice();
});

/** The shop day `n` days from today, as the Sheet menu would have it typed. */
const dayKey = (n) => h.nzDayKey(-n);

/** Open the panel with a manager's own PIN — works with no Wi-Fi, unlike the admin door. */
async function openPanel(page) {
  await page.click('#manager-grid .staff-tile[data-emp="E001"]');
  for (const digit of '0420') await page.click(`.key[data-key="${digit}"]`);
  await page.waitForSelector('#screen-manager:not([hidden])');
}

const statusValue = (page, label) =>
  page.locator(`#manager-status dt:text-is("${label}") + dd`);

/** The outbox, with the held flag, as the screens and the sync see it. */
function outbox(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const all = req.result.transaction('outbox', 'readonly').objectStore('outbox').getAll();
      all.onsuccess = () => resolve(all.result.map((r) => ({ id: r.event_id, action: r.action,
                                                             held: !!r.held, at: r.tablet_time })));
      all.onerror = () => reject(all.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

/** Put taps straight into the outbox with times of our choosing, then reload. */
async function seedTaps(page, rows) {
  await h.seedOutbox(page, rows);
}

// ------------------------------------------------------------------ while the trial is running
test('with no trial set, nothing on any screen mentions one', async ({ page }) => {
  await h.connect(page, server);
  await expect(page.locator('#screen-home')).toBeVisible();
  await page.click('#btn-manager');
  await openPanel(page);
  await expect(page.locator('#manager-trial')).toBeHidden();
  await expect(page.locator('#manager-status dt:text-is("Trial")')).toHaveCount(0);
});

test('a manager sees the days left and the end date; the staff screens say nothing',
  async ({ page }) => {
    server.state.trialEnd = dayKey(12);
    await h.connect(page, server);

    // Home is exactly as it was: staff are told nothing about the trial
    await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(6);
    await expect(page.locator('#home-banner')).toBeHidden();
    await expect(page.locator('#screen-home')).not.toContainText('rial');

    await page.click('#btn-manager');
    await openPanel(page);
    await expect(statusValue(page, 'Trial')).toContainText('12 days left');
    await expect(statusValue(page, 'Trial')).toContainText('ends ');
    await expect(page.locator('#manager-trial')).toBeHidden('more than a week out: no notice yet');
  });

test('in the last week the manager gets a reminder with who to contact', async ({ page }) => {
  server.state.trialEnd = dayKey(3);
  await h.connect(page, server);
  await page.click('#btn-manager');
  await openPanel(page);

  await expect(statusValue(page, 'Trial')).toContainText('3 days left');
  await expect(statusValue(page, 'Trial')).toHaveClass(/is-warn/);
  await expect(page.locator('#manager-trial')).toBeVisible();
  await expect(page.locator('#manager-trial')).toContainText('trial ends on');
  await expect(page.locator('#manager-trial')).toContainText('shiftmate@example.com');
  await h.shot(page, '21-manager-trial-reminder');
});

// ------------------------------------------------------------------ the lock
test('once the trial has ended the tablet shows the lock screen instead of Home',
  async ({ page }) => {
    server.state.trialEnd = dayKey(-1);            // ended yesterday
    await h.connect(page, server);

    await expect(page.locator('#screen-locked')).toBeVisible();
    await expect(page.locator('#screen-home')).toBeHidden();
    await expect(page.locator('#screen-locked h1')).toHaveText('Trial ended');
    await expect(page.locator('#locked-body')).toContainText('Sunrise Café');
    await expect(page.locator('#locked-contact')).toContainText('shiftmate@example.com');
    await expect(page.locator('#locked-contact')).toContainText('021 555 0100');
    await expect(page.locator('#locked-waiting')).toContainText('safe');
    // there is nothing for a staff member to press: the tiles are not drawn at all
    await expect(page.locator('#screen-locked .staff-tile')).toHaveCount(0);
    await h.shot(page, '22-trial-locked');
  });

test('the lock screen still lets a manager in, read-only, with Sync now working',
  async ({ page }) => {
    server.state.trialEnd = dayKey(-1);
    await h.connect(page, server);
    await expect(page.locator('#screen-locked')).toBeVisible();

    await page.click('#locked-manager');
    await openPanel(page);
    await expect(page.locator('#manager-trial')).toContainText('trial ended on');
    await expect(page.locator('#manager-sync')).toBeEnabled();
    await page.click('#manager-sync');
    await expect(page.locator('#manager-result')).toHaveClass(/result-ok/);
    // and closing the panel goes back to the lock screen, not Home
    await page.click('#manager-close');
    await expect(page.locator('#screen-locked')).toBeVisible();
  });

test('a tap from before the end date still reaches the Sheet after it', async ({ page }) => {
  // the shop worked its last day, the tablet had no Wi-Fi, and the trial ran out overnight
  await h.connect(page, server);
  await seedTaps(page, [
    { event_id: 'last-day-1', emp_id: 'E003', action: 'in', tablet_time: h.nzAt(dayKey(-1), '09:00') },
    { event_id: 'last-day-2', emp_id: 'E003', action: 'out', tablet_time: h.nzAt(dayKey(-1), '17:00') },
  ]);
  server.state.trialEnd = dayKey(-1);
  await page.reload();
  await page.waitForSelector('#screen-locked:not([hidden])');

  await page.click('#locked-manager');
  await openPanel(page);
  await page.click('#manager-sync');
  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in', 'out']);
  await expect.poll(() => h.pendingCount(page)).toBe(0);
});

// ------------------------------------------------------------------ the 48-hour offline grace
test('grace, not extended: taps are held, not retried, and go the moment the trial is extended',
  async ({ page }) => {
    // the trial ended yesterday and this tablet has not reached the Sheet since before that
    server.state.trialEnd = dayKey(-1);
    await h.connect(page, server);
    await expect(page.locator('#screen-locked')).toBeVisible();

    // three taps made during the grace window (today, after the end date)
    await seedTaps(page, [1, 2, 3].map((n) => ({
      event_id: `grace-${n}`, emp_id: 'E003', action: n === 1 ? 'in' : n === 2 ? 'break_start' : 'break_end',
      tablet_time: h.nzToday(`1${n}:00`),
    })));
    await page.click('#locked-manager');
    await openPanel(page);
    await page.click('#manager-sync');

    // the Sheet refused them: held on the tablet, nothing stored
    await expect.poll(async () => (await outbox(page)).filter((r) => r.held).length).toBe(3);
    expect(h.logFor(server, 'E003')).toEqual([]);
    await expect(statusValue(page, 'Held for the licence')).toHaveText('3');

    // and they are not offered again: a second pass sends no events at all
    const postsBefore = server.state.posts;
    await page.click('#manager-sync');
    await expect(page.locator('#manager-result')).toHaveClass(/result-ok/);
    expect(server.state.posts).toBeGreaterThan(postsBefore);
    expect(h.logFor(server, 'E003')).toEqual([]);
    expect((await outbox(page)).filter((r) => r.held)).toHaveLength(3);

    // ShiftMate extends the trial; the next staff-list refresh releases them
    server.state.trialEnd = dayKey(30);
    await page.click('#manager-refresh');
    await expect.poll(() => h.pendingCount(page)).toBe(0);
    expect(h.logFor(server, 'E003')).toEqual(['in', 'break_start', 'break_end']);
    // with their original times, not the times they were finally sent
    const times = server.state.sheet.filter((r) => r.emp_id === 'E003').map((r) => r.tablet_time);
    expect(times).toEqual([h.nzToday('11:00'), h.nzToday('12:00'), h.nzToday('13:00')]);
  });

test('grace, extended before the tablet reconnects: the taps are simply stored', async ({ page }) => {
  server.state.trialEnd = dayKey(-1);
  await h.connect(page, server);
  await seedTaps(page, [1, 2, 3].map((n) => ({
    event_id: `ext-${n}`, emp_id: 'E004', action: n === 1 ? 'in' : n === 2 ? 'break_start' : 'break_end',
    tablet_time: h.nzToday(`1${n}:30`),
  })));

  // the trial was extended while the tablet was out of touch
  server.state.trialEnd = dayKey(30);
  await page.reload();
  await page.waitForSelector('#screen-home:not([hidden])');

  await expect.poll(() => h.pendingCount(page)).toBe(0);
  expect(h.logFor(server, 'E004')).toEqual(['in', 'break_start', 'break_end']);
  expect((await outbox(page)).filter((r) => r.held)).toHaveLength(0);
});

test('the tablet unlocks itself when the trial is extended, with nobody touching it',
  async ({ page }) => {
    server.state.trialEnd = dayKey(-1);
    await h.connect(page, server);
    await expect(page.locator('#screen-locked')).toBeVisible();

    server.state.trialEnd = dayKey(30);
    await page.evaluate(() => SMSync.refreshBootstrap());
    await expect(page.locator('#screen-home')).toBeVisible();
    await expect(page.locator('#staff-grid .staff-tile')).toHaveCount(6);
  });

test('a staff member can clock in again the moment the shop is licensed', async ({ page }) => {
  server.state.trialEnd = dayKey(-1);
  await h.connect(page, server);
  await expect(page.locator('#screen-locked')).toBeVisible();

  server.state.trialEnd = null;                     // bought
  await page.evaluate(() => SMSync.refreshBootstrap());
  await page.waitForSelector('#screen-home:not([hidden])');

  await h.signIn(page, 'E003', '5678');
  await page.click('#day-main-btn');
  await page.waitForSelector('#screen-home:not([hidden])');
  await expect.poll(() => h.logFor(server, 'E003')).toEqual(['in']);
});

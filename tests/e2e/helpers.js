// Shared helpers for the tablet end-to-end tests.
'use strict';
const http = require('http');
const path = require('path');

const SHOTS = path.join(__dirname, 'screenshots');

// The six staff of the mock-ups, with the PINs the fake server hashes.
const STAFF = [
  { id: 'E001', name: 'Aroha Ngata', pin: '0420', manager: true },
  { id: 'E002', name: 'Ben Carter', pin: '1234' },
  { id: 'E003', name: 'Priya Shah', pin: '5678' },
  { id: 'E004', name: 'Sam Wilson', pin: '2468' },
  { id: 'E005', name: 'Mele Tupou', pin: '1357' },
  { id: 'E006', name: 'Tom Reid', pin: '9999' },
];

const nzDate = (at = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
    day: '2-digit' }).format(at);

const nzHourMinute = (at) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23' }).format(at);

/**
 * A timestamp at `hhmm` shop time on the shop day `day` ('YYYY-MM-DD'). NZ is +13:00 in
 * summer and +12:00 in winter, so try both and keep the one that really reads back as
 * that wall-clock time.
 */
function nzAt(day, hhmm) {
  for (const offset of ['+13:00', '+12:00']) {
    const at = new Date(`${day}T${hhmm}:00${offset}`);
    if (nzDate(at) === day && nzHourMinute(at) === hhmm) return at.toISOString();
  }
  throw new Error(`cannot build ${hhmm} shop time on ${day}`);
}

const nzToday = (hhmm) => nzAt(nzDate(), hhmm);

/** The shop day `back` days before today, as 'YYYY-MM-DD'. */
const nzDayKey = (back = 0) => nzDate(new Date(Date.now() - back * 86400000));

/** The same words app/js/state.js puts on a shop day: "Wednesday 23 December". */
function shopDayLabel(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d, 12));
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric',
    month: 'long' }).format(at).replace(',', '');
}

let sheetSeq = 0;
/** A row the fake Apps Script's Time log already holds (what the tablet never saw). */
const sheetRow = (empId, action, dayKey, hhmm) =>
  ({ event_id: `sheet-${++sheetSeq}`, emp_id: empId, action, tablet_time: nzAt(dayKey, hhmm),
     received: new Date().toISOString() });

let eventSeq = 0;
const serverEvent = (empId, action, hhmm) =>
  ({ event_id: `seed-${++eventSeq}`, emp_id: empId, action, time: nzToday(hhmm) });

/** The Home grid of the mock-up: someone working, someone on a break, someone finished. */
function seededToday() {
  return [
    serverEvent('E001', 'in', '07:58'),
    serverEvent('E002', 'in', '11:02'),
    serverEvent('E004', 'in', '08:05'),
    serverEvent('E004', 'break_start', '12:40'),
    serverEvent('E006', 'in', '07:00'),
    serverEvent('E006', 'out', '11:30'),
  ];
}

/**
 * Put the connection into IndexedDB exactly as the setup screen writes it, then reload.
 * The app itself has no test hook: the tests write the same row the app reads.
 *
 * Since M6-0 that row holds a device token and NO pairing key (docs/M6-PLAN.md "Change A"),
 * so the token is registered with the fake server first, the way connectTablet would.
 */
async function connect(page, server, device = 'Shop tablet') {
  const issued = server.issueToken('shop_tablet', device);
  await writeConn(page, { url: server.url, device, key: '', token: issued.token,
                          deviceId: issued.deviceId, deviceKind: 'shop_tablet' });
  await page.reload();
  await page.waitForSelector(READY);
}

// The app is up once it has drawn the screen a staff member would see: Home normally, or the
// lock screen if the shop's trial has run out (M6a). Waiting for Home alone would hang on a
// locked shop - and pass only by winning a race with the first bootstrap.
const READY = '#screen-home:not([hidden]), #screen-locked:not([hidden])';

/**
 * A tablet upgraded from 1.0.x: it has the pairing key it saved then and no token, which is what
 * makes the app claim its device registration on the next sync (docs/M6-PLAN.md §2.7).
 */
async function connectLegacy(page, server, device = 'Shop tablet') {
  await writeConn(page, { url: server.url, device, key: server.key, token: '',
                          deviceId: '', deviceKind: 'shop_tablet' });
  await page.reload();
  await page.waitForSelector(READY);
}

async function writeConn(page, conn) {
  await page.goto('/index.html');
  await page.waitForSelector('#screen-setup:not([hidden])');
  await page.evaluate((row) => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const tx = req.result.transaction('settings', 'readwrite');
      tx.objectStore('settings').put(Object.assign({ k: 'conn' }, row));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }), conn);
}

/**
 * Setup must be given a real https://script.google.com/macros/s/.../exec link — that is
 * what the app checks for — but no such server exists in a test. This forwards requests
 * for that link to the fake Apps Script and hands back ITS 302, so the browser still does
 * the cross-origin redirect and still needs the CORS header on the second hop. Playwright
 * cannot rewrite https to http in route.continue(), hence the hop through Node.
 */
function proxyToFake(page, server, publicUrl) {
  const target = new URL(server.url);
  return page.route(`${publicUrl}**`, async (route) => {
    const request = route.request();
    const body = request.postData();
    try {
      const reply = await new Promise((resolve, reject) => {
        const outgoing = http.request({
          host: target.hostname,
          port: target.port,
          path: target.pathname + new URL(request.url()).search,
          method: request.method(),
        }, (res) => {
          let text = '';
          res.on('data', (chunk) => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        outgoing.on('error', reject);
        if (body) outgoing.write(body);
        outgoing.end();
      });
      await route.fulfill({
        status: reply.status,
        headers: Object.assign({ 'access-control-allow-origin': '*' },
          reply.headers.location ? { location: reply.headers.location } : {}),
        body: reply.text,
      });
    } catch (err) {
      await route.abort('connectionrefused');
    }
  });
}

/** Tap a staff tile and enter a PIN on the keypad. */
async function signIn(page, empId, pin) {
  await page.click(`#staff-grid .staff-tile[data-emp="${empId}"]`);
  await page.waitForSelector('#screen-pin:not([hidden])');
  for (const digit of String(pin)) await page.click(`.key[data-key="${digit}"]`);
}

/** How many waiting taps IndexedDB still holds. */
function pendingCount(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const all = req.result.transaction('outbox', 'readonly').objectStore('outbox').getAll();
      all.onsuccess = () => resolve(all.result.length);
      all.onerror = () => reject(all.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

/** Put taps straight into the outbox — what a day of failed syncs would leave behind. */
function seedOutbox(page, events) {
  return page.evaluate((rows) => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const tx = req.result.transaction('outbox', 'readwrite');
      rows.forEach((row) => tx.objectStore('outbox').put(row));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }), events);
}

/** The connection the app has saved, or null. */
function savedConn(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const row = req.result.transaction('settings', 'readonly').objectStore('settings').get('conn');
      row.onsuccess = () => resolve(row.result
        ? { url: row.result.url, key: row.result.key, device: row.result.device,
            token: row.result.token, deviceId: row.result.deviceId,
            deviceKind: row.result.deviceKind } : null);
      row.onerror = () => reject(row.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

/** When the cached bootstrap was last written — changes each time one is applied. */
function bootstrapAt(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('shiftmate', 1);
    req.onsuccess = () => {
      const row = req.result.transaction('cache', 'readonly').objectStore('cache').get('bootstrap');
      row.onsuccess = () => resolve(row.result ? row.result.fetchedAt : null);
      row.onerror = () => reject(row.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

/** Rows the fake Time log holds for one employee, oldest first. */
const logFor = (server, empId) =>
  server.state.sheet.filter((r) => r.emp_id === empId).map((r) => r.action);

const duplicateIds = (server) => {
  const seen = new Set(), dupes = [];
  for (const row of server.state.sheet) {
    if (seen.has(row.event_id)) dupes.push(row.event_id);
    seen.add(row.event_id);
  }
  return dupes;
};

module.exports = { SHOTS, STAFF, READY, nzToday, nzAt, nzDayKey, shopDayLabel, sheetRow,
                   seededToday, serverEvent, connect, connectLegacy, writeConn, proxyToFake, signIn,
                   pendingCount, seedOutbox, savedConn, bootstrapAt, shot, logFor, duplicateIds };

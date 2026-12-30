// Node tests for Logic.gs and Report.gs (run: node --test backend/test/)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function load(file) {
  const ctx = { module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ctx);
  return ctx.module.exports;
}
const SM = load('Logic.gs');
const R = load('Report.gs');

// Shop-local time, the way Apps Script's Utilities.formatDate does it
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
const DOW = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
SM.setLocalParts((d) => {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, dow: DOW[p.weekday], hh: +p.hour, mm: +p.minute };
});
// December is NZ daylight time (+13:00)
const nz = (d, hm, off = '+13:00') => new Date(`2026-12-${String(d).padStart(2, '0')}T${hm}:00${off}`);

// ------------------------------------------------------------------ weeks & cutoff
test('week key is the shop-local Monday', () => {
  assert.strictEqual(SM.weekKeyOf(nz(7, '00:30')), '2026-12-07');
  assert.strictEqual(SM.weekKeyOf(nz(13, '23:59')), '2026-12-07');   // Sunday night still same week
  assert.strictEqual(SM.weekKeyOf(nz(14, '00:00')), '2026-12-14');
  // 13 Dec 22:00 NZ is 13 Dec 09:00 UTC — must not be confused by UTC
  assert.strictEqual(SM.weekKeyOf(new Date('2026-12-13T09:00:00Z')), '2026-12-07');
});

test('week key across the April daylight-saving change', () => {
  // NZ DST ends Sun 5 Apr 2026 3am (+13 -> +12)
  assert.strictEqual(SM.weekKeyOf(new Date('2026-04-05T21:00:00+12:00')), '2026-03-30');
  assert.strictEqual(SM.weekKeyOf(new Date('2026-04-06T00:10:00+12:00')), '2026-04-06');
});

test('report cutoff is Sunday 10 pm shop time', () => {
  assert.strictEqual(SM.cutoffPassed(nz(13, '21:59'), '2026-12-07', 22), false);
  assert.strictEqual(SM.cutoffPassed(nz(13, '22:00'), '2026-12-07', 22), true);
  assert.strictEqual(SM.cutoffPassed(nz(14, '08:00'), '2026-12-07', 22), true);
  assert.strictEqual(SM.cutoffPassed(nz(10, '23:00'), '2026-12-07', 22), false);
});

test('weeksDue: sends this week after 10 pm, catches up last week, never twice', () => {
  assert.deepStrictEqual([...SM.weeksDue(nz(13, '21:45'), ['2026-11-30'], 22)], []);
  assert.deepStrictEqual([...SM.weeksDue(nz(13, '22:05'), ['2026-11-30'], 22)], ['2026-12-07']);
  assert.deepStrictEqual([...SM.weeksDue(nz(13, '22:20'), ['2026-11-30', '2026-12-07'], 22)], []);
  // the Sunday run failed until Monday: last week is still due
  assert.deepStrictEqual([...SM.weeksDue(nz(14, '06:00'), ['2026-11-30'], 22)], ['2026-12-07']);
});

test('updated report is due the next morning only if data changed after sending', () => {
  const sent = nz(13, '22:05');
  assert.strictEqual(SM.updateDue(nz(14, '06:59'), sent, nz(14, '01:00'), 7), false);
  assert.strictEqual(SM.updateDue(nz(14, '07:00'), sent, nz(14, '01:00'), 7), true);
  assert.strictEqual(SM.updateDue(nz(14, '09:00'), sent, nz(13, '18:00'), 7), false);   // change before send
  assert.strictEqual(SM.updateDue(nz(14, '09:00'), sent, null, 7), false);
});

// ------------------------------------------------------------------ shifts
let n = 0;
const ev = (emp, action, d, hm, extra = {}) => ({ event_id: `e${++n}`, emp_id: emp, action, time: nz(d, hm), ...extra });

test('a normal shift', () => {
  const s = SM.buildShifts([ev('E1', 'in', 7, '08:00'), ev('E1', 'break_start', 7, '12:00'),
                            ev('E1', 'break_end', 7, '12:30'), ev('E1', 'out', 7, '16:30')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.shiftStatus(s[0]), 'Complete');
  assert.strictEqual(SM.paidHours(s[0]), 8.0);
});

test('events arrive out of order (offline sync) but are sorted by time', () => {
  const s = SM.buildShifts([ev('E1', 'out', 7, '16:30'), ev('E1', 'break_end', 7, '12:30'),
                            ev('E1', 'in', 7, '08:00'), ev('E1', 'break_start', 7, '12:00')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.paidHours(s[0]), 8.0);
});

test('short shift with confirmed no break', () => {
  const s = SM.buildShifts([ev('E2', 'in', 7, '11:00'), ev('E2', 'no_break', 7, '14:30'), ev('E2', 'out', 7, '14:30')]);
  const c = SM.shiftCells(s[0]);
  assert.strictEqual(c.break_start, 'No break');
  assert.strictEqual(SM.shiftStatus(s[0]), 'No break');
  assert.strictEqual(SM.paidHours(s[0]), 3.5);
});

test('forgot to clock out -> No entry, hours not calculated', () => {
  const s = SM.buildShifts([ev('E3', 'in', 8, '08:00'), ev('E3', 'break_start', 8, '12:00'), ev('E3', 'break_end', 8, '12:30')]);
  assert.strictEqual(SM.shiftCells(s[0]).out, 'No entry');
  assert.strictEqual(SM.shiftStatus(s[0]), 'Incomplete – No entry');
  assert.strictEqual(SM.paidHours(s[0]), null);
});

test('an open shift is closed by the next day; the next day starts fresh', () => {
  const s = SM.buildShifts([ev('E3', 'in', 8, '08:00'), ev('E3', 'in', 9, '08:05'), ev('E3', 'out', 9, '16:00')]);
  assert.strictEqual(s.length, 2);
  assert.strictEqual(s[0].date, '2026-12-08');
  assert.strictEqual(SM.shiftStatus(s[0]), 'Incomplete – No entry');
  assert.strictEqual(s[1].date, '2026-12-09');
});

test('break start without In shows In as No entry', () => {
  const s = SM.buildShifts([ev('E4', 'break_start', 10, '12:00'), ev('E4', 'break_end', 10, '12:30'), ev('E4', 'out', 10, '17:00')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.shiftCells(s[0]).in, 'No entry');
});

test('a second break is kept as an extra tap, not overwriting the first', () => {
  const s = SM.buildShifts([ev('E5', 'in', 11, '08:00'), ev('E5', 'break_start', 11, '12:00'), ev('E5', 'break_end', 11, '12:30'),
                            ev('E5', 'break_start', 11, '14:00'), ev('E5', 'out', 11, '16:00')]);
  assert.strictEqual(s[0].extra.length, 1);
  assert.strictEqual(SM.paidHours(s[0]), 7.5);
});

test('manager-corrected out time -> Edited by manager, original kept', () => {
  const s = SM.buildShifts([ev('E6', 'in', 8, '09:00'), ev('E6', 'break_start', 8, '13:00'), ev('E6', 'break_end', 8, '13:30'),
                            ev('E6', 'out', 8, '17:00', { edited: true, original: '(added by manager)', note: 'Forgot to clock out' })]);
  assert.strictEqual(SM.shiftStatus(s[0]), 'Edited by manager');
  assert.strictEqual(s[0].edited.out.original, '(added by manager)');
  assert.deepStrictEqual([...s[0].notes], ['Forgot to clock out']);
  assert.strictEqual(SM.paidHours(s[0]), 7.5);
});

test('unknown actions and missing times are ignored', () => {
  const s = SM.buildShifts([ev('E7', 'lunch', 7, '12:00'), { event_id: 'x', emp_id: 'E7', action: 'in', time: null }]);
  assert.strictEqual(s.length, 0);
});

// ------------------------------------------------------------------ PIN hash
test('PIN hash matches Node and browser SHA-256 hex', async () => {
  const toSigned = (buf) => Array.from(buf).map((b) => (b > 127 ? b - 256 : b));   // like Apps Script bytes
  const appsScriptLike = (s) => toSigned(crypto.createHash('sha256').update(s, 'utf8').digest());
  const h = SM.pinHash(appsScriptLike, '12345678', 'E001', ' 0420 ');
  const expect = crypto.createHash('sha256').update('12345678:E001:0420').digest('hex');
  assert.strictEqual(h, expect);
  const web = Buffer.from(await crypto.webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('12345678:E001:0420'))).toString('hex');
  assert.strictEqual(h, web);
});

// ------------------------------------------------------------------ report model (sample week)
test('report model for the sample week', () => {
  const evs = [
    ev('E001', 'in', 7, '07:58'), ev('E001', 'break_start', 7, '12:02'), ev('E001', 'break_end', 7, '12:32'), ev('E001', 'out', 7, '16:05'),
    ev('E002', 'in', 7, '11:02'), ev('E002', 'no_break', 7, '14:30'), ev('E002', 'out', 7, '14:30'),
    ev('E006', 'in', 8, '08:00'), ev('E006', 'break_start', 8, '12:00'), ev('E006', 'break_end', 8, '12:30'),
    ev('E005', 'in', 8, '09:00'), ev('E005', 'break_start', 8, '13:00'), ev('E005', 'break_end', 8, '13:30'),
    ev('E005', 'out', 8, '17:00', { edited: true, original: '(added by manager)', note: 'Forgot to clock out' }),
    ev('E003', 'in', 10, '08:30'), ev('E003', 'break_start', 10, '12:44'), ev('E003', 'out', 10, '16:30'),
    ev('E001', 'in', 13, '10:00'), ev('E001', 'break_start', 13, '13:00'), ev('E001', 'break_end', 13, '13:30'), ev('E001', 'out', 13, '16:00'),
  ];
  const shifts = SM.buildShifts(evs);
  const employees = [['E001', 'Aroha Ngata'], ['E002', 'Ben Carter'], ['E003', 'Priya Shah'], ['E004', 'Sam Wilson'],
                     ['E005', 'Mele Tupou'], ['E006', 'Tom Reid']].map(([id, name]) => ({ id, name, active: true }));
  const audit = [{ changedAt: nz(9, '09:12'), emp_id: 'E005', field: 'Out time', oldValue: '(added by manager)',
                   newValue: nz(8, '17:00'), by: 'manager@example.com', reason: 'Forgot to clock out' }];
  const model = R.buildReportModel({ SM, employees, shifts, audit,
    meta: { shopName: '[SHOP NAME]', weekLabel: 'Mon 7 Dec – Sun 13 Dec 2026', generatedLabel: 'Sun 13 Dec 2026, 10:03 pm', version: 1 } });
  assert.deepStrictEqual([...model.sheets.map((s) => s.name)], ['Summary', 'Daily log', 'Exceptions', 'Audit log']);
  assert.deepStrictEqual([...model.dailyLogRange], [12, 12 + shifts.length - 1]);

  // expected values for the xlsx check
  const expected = shifts.map((s) => ({ emp: s.emp_id, date: s.date, paid: SM.paidHours(s), status: SM.shiftStatus(s) }));
  const replacer = function (k, v) { return this[k] instanceof Date ? { $t: this[k].toISOString() } : v; };
  fs.writeFileSync(path.join(__dirname, 'model_sample.json'), JSON.stringify({ model, expected }, replacer, 1));
});

test('no frozen row/column boundary cuts through a merged range (Google Sheets refuses that)', () => {
  const evs = [ev('E1', 'in', 7, '08:00'), ev('E1', 'out', 7, '12:00')];
  for (const version of [1, 2]) {
    const model = R.buildReportModel({ SM, employees: [{ id: 'E1', name: 'A', active: true }], shifts: SM.buildShifts(evs), audit: [],
      meta: { shopName: 'S', weekLabel: 'W', generatedLabel: 'G', version } });
    for (const sh of model.sheets) {
      const fr = (sh.freeze && sh.freeze.rows) || 0, fc = (sh.freeze && sh.freeze.cols) || 0;
      for (const [r, c, nr, nc] of sh.merges || []) {
        const cutsCols = fc > 0 && c <= fc && c + nc - 1 > fc;
        const cutsRows = fr > 0 && r <= fr && r + nr - 1 > fr;
        assert.ok(!cutsCols && !cutsRows, `${sh.name} v${version}: merge ${[r, c, nr, nc]} crosses freeze ${fr}x${fc}`);
      }
    }
  }
});

test('the whole test-data week loaded twice still gives 5 shifts (duplicates become extra taps)', () => {
  const taps = [['T01', 7, 'in', '08:00'], ['T01', 7, 'break_start', '12:00'], ['T01', 7, 'break_end', '12:30'], ['T01', 7, 'out', '16:30'],
    ['T02', 7, 'in', '11:00'], ['T02', 7, 'no_break', '14:30'], ['T02', 7, 'out', '14:30'],
    ['T03', 7, 'in', '08:30'], ['T03', 7, 'break_start', '12:45'], ['T03', 7, 'break_end', '13:15'],
    ['T04', 8, 'in', '09:00'], ['T04', 8, 'break_start', '13:00'], ['T04', 8, 'break_end', '13:30'], ['T04', 8, 'out', '17:00'],
    ['T01', 8, 'in', '08:00'], ['T01', 8, 'break_start', '12:00'], ['T01', 8, 'break_end', '12:30'], ['T01', 8, 'out', '16:00']];
  const once = taps.map((t) => ev(t[0], t[2], t[1], t[3]));
  const twice = once.concat(taps.map((t) => ev(t[0], t[2], t[1], t[3])));
  for (const evs of [once, twice]) {
    const s = SM.buildShifts(evs);
    assert.strictEqual(s.length, 5);
    assert.strictEqual(s.filter((x) => SM.shiftStatus(x).startsWith('Incomplete')).length, 1);
    assert.deepStrictEqual([...s.map((x) => SM.paidHours(x)).filter((x) => x !== null)].sort(), [3.5, 7.5, 7.5, 8].sort());
  }
});

test('a genuine second shift the same day (more than 2 minutes later) is still its own shift', () => {
  const s = SM.buildShifts([ev('E9', 'in', 9, '08:00'), ev('E9', 'no_break', 9, '11:00'), ev('E9', 'out', 9, '11:00'),
                            ev('E9', 'in', 9, '15:00'), ev('E9', 'no_break', 9, '18:00'), ev('E9', 'out', 9, '18:00')]);
  assert.strictEqual(s.length, 2);
  assert.deepStrictEqual([SM.paidHours(s[0]), SM.paidHours(s[1])], [3, 3]);
});

test('"no break" sorted after Out (same moment) still marks that shift as No break', () => {
  const t = nz(15, '14:30');
  const s = SM.buildShifts([ev('E8', 'in', 15, '11:00'),
    { event_id: 'o', emp_id: 'E8', action: 'out', time: t }, { event_id: 'nb', emp_id: 'E8', action: 'no_break', time: new Date(+t + 500) }]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.shiftStatus(s[0]), 'No break');
  assert.strictEqual(SM.paidHours(s[0]), 3.5);
});

// ------------------------------------------------------------------ open shifts (bootstrap)
// Logic.gs runs in its own vm realm, so compare plain strings, not its objects.
const openKeys = (list) => [...list].map((s) => `${s.emp_id} ${s.date}`);

test('open shifts: an earlier day with no Out is reported, today and finished days are not', () => {
  const evs = [
    ev('E1', 'in', 14, '08:00'),                                              // never clocked out
    ev('E2', 'in', 14, '09:00'), ev('E2', 'out', 14, '17:00'),                // finished
    ev('E3', 'in', 16, '08:00'),                                              // today: still working
  ];
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(evs, '2026-12-16', 14)), ['E1 2026-12-14']);
});

test('open shifts: a break left running counts, and the list is oldest first', () => {
  const evs = [
    ev('E2', 'in', 15, '09:00'), ev('E2', 'break_start', 15, '12:00'),
    ev('E1', 'in', 14, '08:00'), ev('E1', 'no_break', 14, '13:00'),
  ];
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(evs, '2026-12-16', 14)),
    ['E1 2026-12-14', 'E2 2026-12-15']);
});

test('open shifts: an Out the manager added in the Sheet takes the shift off the list', () => {
  const evs = [ev('E1', 'in', 14, '08:00'), ev('E1', 'break_start', 14, '12:00'), ev('E1', 'break_end', 14, '12:30')];
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(evs, '2026-12-16', 14)), ['E1 2026-12-14']);
  const fixed = evs.concat([ev('E1', 'out', 14, '16:30', { edited: true, original: '(added by manager)' })]);
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(fixed, '2026-12-16', 14)), []);
  // and the shift the report builds from the same events is now a complete one
  assert.strictEqual(SM.shiftStatus(SM.buildShifts(fixed)[0]), 'Edited by manager');
});

test('open shifts: only the last 14 shop days are looked at', () => {
  const edge = [ev('E1', 'in', 2, '08:00')];                                  // exactly 14 days before
  const older = [ev('E2', 'in', 1, '08:00')];                                 // 15 days before
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(edge, '2026-12-16', 14)), ['E1 2026-12-02']);
  assert.deepStrictEqual(openKeys(SM.openShiftsBefore(older, '2026-12-16', 14)), []);
});

test('open shifts: every one of them is a shift the weekly report calls incomplete', () => {
  const evs = [
    ev('E1', 'in', 14, '08:00'),
    ev('E2', 'in', 14, '09:00'), ev('E2', 'no_break', 14, '17:00'), ev('E2', 'out', 14, '17:00'),
    ev('E3', 'in', 15, '08:30'), ev('E3', 'break_start', 15, '12:00'),
  ];
  const open = SM.openShiftsBefore(evs, '2026-12-16', 14);
  const byKey = {};
  SM.buildShifts(evs).forEach(function (s) { byKey[s.emp_id + '|' + s.date] = SM.shiftStatus(s); });
  assert.deepStrictEqual(openKeys(open), ['E1 2026-12-14', 'E3 2026-12-15']);
  // the report must agree that each of them needs checking, and leave the finished one alone
  open.forEach(function (s) {
    assert.strictEqual(byKey[s.emp_id + '|' + s.date], 'Incomplete – No entry', s.emp_id);
  });
  assert.strictEqual(byKey['E2|2026-12-14'], 'No break');
});

// ------------------------------------------------------------------ the web app link (M5b)
// ScriptApp.getService().getUrl() handed the owner a /exec id that was not the deployment and
// answered "Sorry, unable to open the file", so the link is typed in and checked instead. This
// is the look-right half of that check; the health call lives in Code.gs (UrlFetchApp).
test('web app link: a deployment link is accepted, spaces and all', () => {
  const url = 'https://script.google.com/macros/s/AKfycbx-9_Qz0123456789abcdefGHIJKLMNOP/exec';
  assert.strictEqual(SM.looksLikeWebAppUrl(url), true);
  assert.strictEqual(SM.looksLikeWebAppUrl('  ' + url + '  '), true);   // pasted with whitespace
});

test('web app link: everything else is refused', () => {
  const bad = [
    'https://script.google.com/macros/s/AKfycbx123/dev',                       // the editor's test link
    'https://docs.google.com/spreadsheets/d/AKfycbx123/edit',                  // the Sheet itself
    'http://script.google.com/macros/s/AKfycbx123/exec',                       // not https
    'https://script.google.com/macros/s/AKfycbx123/exec/',                     // trailing slash
    'https://script.google.com/macros/s/AKfycbx123/exec?key=12345678',         // link with the key on it
    'https://script.googleusercontent.com/macros/echo?user_content_key=abc',   // where /exec redirects to
    'https://script.google.com/macros/s//exec',                                // no deployment id
    'AKfycbx123', '', '   ', null, undefined,
  ];
  bad.forEach((x) => assert.strictEqual(SM.looksLikeWebAppUrl(x), false, String(x)));
});

test('a new pairing key is always 8 digits', () => {
  assert.strictEqual(SM.newPairingKey(() => 0), '10000000');              // the bottom of the range
  assert.strictEqual(SM.newPairingKey(() => 0.9999999999), '99999999');   // and the top
  for (let i = 0; i < 2000; i++) {
    assert.match(SM.newPairingKey(Math.random), /^\d{8}$/);
  }
});

// ------------------------------------------------------------------ manager edits (M5b)
// The real Sheet gave the onEdit trigger no usable e.oldValue and no e.value for a date/time
// cell: Original value came out "(empty)" and the Audit row's Old/New value were both blank.
// A Time edit therefore reads the Tablet time column instead of believing the event.
const SERIAL = (n) => `serial:${n}`;      // stands in for Utilities.formatDate in Apps Script

test('a corrected time takes its Original value from the Tablet time column', () => {
  const o = { added: false, single: true, isTime: true,
              tabletTime: 'Wed 30 Dec 2026 3:12 PM', oldValue: undefined };
  assert.strictEqual(SM.originalValue(o, SERIAL), 'Wed 30 Dec 2026 3:12 PM');
  // and it is used even when Google does send something, because it is the value the tablet
  // recorded — the cell may have been corrected once already
  assert.strictEqual(SM.originalValue({ ...o, oldValue: 46021.63 }, SERIAL), 'Wed 30 Dec 2026 3:12 PM');
});

test('a time with no Tablet time falls back to e.oldValue, then to "(not recorded)"', () => {
  const o = { added: false, single: true, isTime: true, tabletTime: '' };
  assert.strictEqual(SM.originalValue({ ...o, oldValue: 46021.63 }, SERIAL), 'serial:46021.63');
  assert.strictEqual(SM.originalValue({ ...o, oldValue: '30/12/2026 15:12' }, SERIAL), '30/12/2026 15:12');
  // what the real Sheet actually sends for a date cell: nothing at all
  assert.strictEqual(SM.originalValue({ ...o, oldValue: undefined }, SERIAL), '(not recorded)');
  assert.strictEqual(SM.originalValue({ ...o, oldValue: '' }, SERIAL), '(not recorded)');
  assert.strictEqual(SM.originalValue({ ...o, oldValue: null, tabletTime: null }, SERIAL), '(not recorded)');
});

test('a text edit still uses e.oldValue, and an empty one reads "(empty)"', () => {
  const o = { added: false, single: true, isTime: false, tabletTime: 'Wed 30 Dec 2026 3:12 PM' };
  assert.strictEqual(SM.originalValue({ ...o, oldValue: 'break_end' }, SERIAL), 'break_end');
  assert.strictEqual(SM.originalValue({ ...o, oldValue: '' }, SERIAL), '(empty)');
  assert.strictEqual(SM.originalValue({ ...o, oldValue: undefined }, SERIAL), '(empty)');
  // the Tablet time is not borrowed for a column that is not a time
  assert.notStrictEqual(SM.originalValue({ ...o, oldValue: '' }, SERIAL), 'Wed 30 Dec 2026 3:12 PM');
});

test('a row the manager added, and a multi-cell paste, say so instead', () => {
  assert.strictEqual(SM.originalValue({ added: true, single: true, isTime: true, tabletTime: '' }), '(added by manager)');
  assert.strictEqual(SM.originalValue({ added: true, single: false, isTime: false, oldValue: 'x' }), '(added by manager)');
  assert.strictEqual(SM.originalValue({ added: false, single: false, isTime: true, tabletTime: 'Wed 30 Dec 2026 3:12 PM' }),
    '(several cells changed)');
});

// ------------------------------------------------------------------ repairing an old Sheet (M5b)
test('repair fills in Tablet time only for untouched rows the tablet wrote', () => {
  const rows = [
    { row: 2, event_id: 'a', time: nz(30, '09:00'), tabletTime: null, edited: false },   // fill
    { row: 3, event_id: 'b', time: nz(30, '12:00'), tabletTime: null, edited: true },    // corrected: Time is not the tablet's
    { row: 4, event_id: 'manual-1', time: nz(30, '17:00'), tabletTime: null, edited: false },  // typed by hand
    { row: 5, event_id: 'c', time: nz(30, '13:00'), tabletTime: nz(30, '13:00'), edited: false }, // already has one
    { row: 6, event_id: 'd', time: null, tabletTime: null, edited: false },              // no time at all
  ];
  const fill = [...SM.tabletTimeBackfill(rows)].map((f) => `${f.row}=${f.value.toISOString()}`);
  assert.deepStrictEqual(fill, [`2=${nz(30, '09:00').toISOString()}`]);
  // running the repair twice changes nothing more
  rows[0].tabletTime = rows[0].time;
  assert.deepStrictEqual([...SM.tabletTimeBackfill(rows)], []);
  assert.deepStrictEqual([...SM.tabletTimeBackfill([])], []);
  assert.deepStrictEqual([...SM.tabletTimeBackfill(undefined)], []);
});

// ------------------------------------------------------------------ the health call's answer (M5b)
// Set web app link… used to paste Google's error page into the alert. The owner needs the HTTP
// code and one sentence; every wrong link fails differently and has a different fix.
test('health reply: only this Sheet\'s web app passes', () => {
  assert.strictEqual(SM.describeHealthReply(200, '{"ok":true,"serverTime":"2026-12-30T01:00:00.000Z"}'), null);
  assert.strictEqual(SM.describeHealthReply(200, '  {"ok":true}  '), null);
});

test('health reply: every failure names the HTTP code and shows no HTML', () => {
  const cases = [
    [200, '<!DOCTYPE html><html><body><p>Sorry, unable to open the file at this time.</p></body></html>'],
    [200, '{"ok":false,"error":"bad key"}'],
    [200, '{"ok":false,"error":"bad json"}'],
    [200, '{"serverTime":"x"}'],
    [401, '<html>Login</html>'], [403, '<html>Forbidden</html>'], [404, 'Not Found'],
    [500, '<html>Internal error</html>'], [302, ''], [200, ''],
  ];
  cases.forEach(([code, body]) => {
    const msg = SM.describeHealthReply(code, body);
    assert.ok(msg, `${code} should be refused`);
    assert.ok(msg.indexOf('HTTP ' + code) === 0, `starts with the code: ${msg}`);
    assert.ok(msg.length < 220, `one short sentence, not a page: ${msg}`);
    assert.ok(!/[<>]/.test(msg), `no markup: ${msg}`);
    assert.ok(msg.indexOf('Sorry, unable') < 0 && msg.indexOf('DOCTYPE') < 0, `no reply body: ${msg}`);
  });
  // the two the owner must tell apart
  assert.match(SM.describeHealthReply(200, '{"ok":false,"error":"bad key"}'), /another Sheet/);
  assert.match(SM.describeHealthReply(403, '<html>no</html>'), /Who has access: Anyone/);
});

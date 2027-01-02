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

// ------------------------------------------------------------------ whole minutes (M5b)
// The payroll rule (docs/DECISIONS.md "Whole minutes"): every tap is floored to the minute
// before anything is calculated, because the report prints times to the minute and the owner
// has to be able to check the hours by hand from what is printed.
//
// The numbers below are the real ones from the TEST report for the week of 28 Dec 2026, which
// still counted the seconds: it said 0.10 / 0.01 / 0.46, total 0.57, while the times it printed
// say 0.12 / 0.02 / 0.47, total 0.61. The few cents are not the point — a report the owner
// cannot add up is.
const nzs = (d, hms) => new Date(`2026-12-${String(d).padStart(2, '0')}T${hms}+13:00`);
let m = 0;
const sev = (emp, action, hms, d = 30) => ({ event_id: `m${++m}`, emp_id: emp, action, time: nzs(d, hms) });

// shop-local h:mm exactly as the 'h:mm am/pm' cell shows it, as minutes past midnight
const nzHM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const shown = (v) => {
  const p = Object.fromEntries(nzHM.formatToParts(v).map((x) => [x.type, x.value]));
  return +p.hour * 60 + +p.minute;
};

test('whole minutes: seconds are dropped, never rounded up', () => {
  const iso = (v) => SM.floorMinute(v).toISOString();
  assert.strictEqual(iso(nzs(30, '14:27:23')), nzs(30, '14:27:00').toISOString());
  assert.strictEqual(iso(nzs(30, '14:27:59.999')), nzs(30, '14:27:00').toISOString());
  assert.strictEqual(iso(nzs(30, '14:27:00')), nzs(30, '14:27:00').toISOString());
  // anything that is not a time comes back untouched, so shiftCells can hand 'No entry' through
  assert.strictEqual(SM.floorMinute('No entry'), 'No entry');
  assert.strictEqual(SM.floorMinute(null), null);
  assert.strictEqual(SM.floorMinute(undefined), undefined);
});

test('whole minutes: the TEST report week of 28 Dec adds up to 0.61, not 0.57', () => {
  const evs = [
    // Aroha — in 2:27:23 pm, break 2:28:24-2:29:46, out 2:35:00 pm
    sev('E001', 'in', '14:27:23'), sev('E001', 'break_start', '14:28:24'),
    sev('E001', 'break_end', '14:29:46'), sev('E001', 'out', '14:35:00'),
    // Ben — in 2:32:55 pm, out 2:33:38 pm with no break (no_break 1 ms before the out)
    sev('E002', 'in', '14:32:55'), sev('E002', 'no_break', '14:33:37.999'), sev('E002', 'out', '14:33:38'),
    // Tom — in 2:37:27 pm, break 2:38:44-2:48:56, out 3:15:00 pm
    sev('E006', 'in', '14:37:27'), sev('E006', 'break_start', '14:38:44'),
    sev('E006', 'break_end', '14:48:56'), sev('E006', 'out', '15:15:00'),
  ];
  const shifts = SM.buildShifts(evs);
  const paid = {};
  shifts.forEach((x) => { paid[x.emp_id] = SM.paidHours(x); });
  assert.deepStrictEqual(paid, { E001: 0.12, E002: 0.02, E006: 0.47 });
  assert.strictEqual(Math.round(Object.keys(paid).reduce((a, k) => a + paid[k], 0) * 100) / 100, 0.61);

  // the times the report prints: the seconds are gone from the cells themselves
  const cells = shifts.map((x) => SM.shiftCells(x));
  assert.deepStrictEqual([...cells.map((c) => shown(c.in))], [14 * 60 + 27, 14 * 60 + 32, 14 * 60 + 37]);
  assert.deepStrictEqual([...cells.map((c) => shown(c.out))], [14 * 60 + 35, 14 * 60 + 33, 15 * 60 + 15]);
  cells.forEach((c) => ['in', 'out'].forEach((k) => {
    assert.strictEqual(c[k].getUTCSeconds(), 0, k);
    assert.strictEqual(c[k].getUTCMilliseconds(), 0, k);
  }));

  // and what a person gets with a pen from those printed times is the same number
  shifts.forEach((x, i) => {
    const c = cells[i];
    const brk = SM.isDate(c.break_start) && SM.isDate(c.break_end) ? shown(c.break_end) - shown(c.break_start) : 0;
    const byHand = Math.round(((shown(c.out) - shown(c.in)) - brk) / 60 * 100) / 100;
    assert.strictEqual(byHand, paid[x.emp_id], x.emp_id);
  });
  // the Break (min) column, from the same printed times
  assert.deepStrictEqual([...cells.map((c) => (SM.isDate(c.break_start) ? shown(c.break_end) - shown(c.break_start) : 0))],
    [1, 0, 10]);

  // handed to validate_report_xlsx.py, which recalculates the real formulas in LibreOffice: this
  // week is in there because its numbers only come out right if the cells hold floored times
  const employees = [['E001', 'Aroha Ngata'], ['E002', 'Ben Carter'], ['E006', 'Tom Reid']]
    .map(([id, name]) => ({ id, name, active: true }));
  const model = R.buildReportModel({ SM, employees, shifts, audit: [],
    meta: { shopName: '[SHOP NAME]', weekLabel: 'Mon 28 Dec 2026 – Sun 3 Jan 2027',
            generatedLabel: 'Wed 30 Dec 2026, 2:40 pm', version: 1 } });
  const expected = shifts.map((x) => ({ emp: x.emp_id, date: x.date, paid: SM.paidHours(x), status: SM.shiftStatus(x) }));
  // not `instanceof Date`: Logic.gs runs in its own vm realm, and a Date it made (shiftCells
  // floors the seconds off, so every time cell is one) fails that test and would be written out
  // as a plain string — which the spreadsheet then cannot calculate with
  const replacer = function (k, v) {
    return Object.prototype.toString.call(this[k]) === '[object Date]' ? { $t: this[k].toISOString() } : v;
  };
  fs.writeFileSync(path.join(__dirname, 'model_evidence.json'), JSON.stringify({ model, expected }, replacer, 1));
});

test('whole minutes: the Daily log cells the report writes hold the floored times', () => {
  const evs = [sev('E001', 'in', '14:27:23'), sev('E001', 'break_start', '14:28:24'),
               sev('E001', 'break_end', '14:29:46'), sev('E001', 'out', '14:35:00')];
  const shifts = SM.buildShifts(evs);
  const model = R.buildReportModel({ SM, employees: [{ id: 'E001', name: 'Aroha Ngata', active: true }],
    shifts, audit: [], meta: { shopName: 'S', weekLabel: 'W', generatedLabel: 'G', version: 1 } });
  const dl = model.sheets.filter((x) => x.name === 'Daily log')[0];
  const row = dl.rows[model.dailyLogRange[0] - 1];        // In, Break start, Break end, Out are columns D-G
  assert.deepStrictEqual([...row.slice(3, 7).map((c) => shown(c.v))],
    [14 * 60 + 27, 14 * 60 + 28, 14 * 60 + 29, 14 * 60 + 35]);
  row.slice(3, 7).forEach((c) => assert.strictEqual(c.v.getUTCSeconds(), 0));
  // the sheet's own formula works on D-G, so it calculates on exactly those minutes
  assert.ok(String(row[8].v).indexOf('=IF(OR(NOT(ISNUMBER(D12)),NOT(ISNUMBER(G12)))') === 0, String(row[8].v));
  assert.strictEqual(SM.paidHours(shifts[0]), 0.12);
});

test('whole minutes: in and out in the same minute is no paid time at all', () => {
  const s = SM.buildShifts([sev('E1', 'in', '09:00:05'), sev('E1', 'no_break', '09:00:44.999'),
                            sev('E1', 'out', '09:00:45')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.shiftStatus(s[0]), 'No break');
  assert.strictEqual(SM.paidHours(s[0]), 0);
});

test('whole minutes: a break inside one minute is a 0-minute break, not 40 seconds', () => {
  const s = SM.buildShifts([sev('E1', 'in', '09:00:10'), sev('E1', 'break_start', '12:30:05'),
                            sev('E1', 'break_end', '12:30:45'), sev('E1', 'out', '17:00:50')]);
  const c = SM.shiftCells(s[0]);
  assert.strictEqual(shown(c.break_end) - shown(c.break_start), 0);
  assert.strictEqual(c.break_start.getTime(), c.break_end.getTime());
  assert.strictEqual(SM.paidHours(s[0]), 8);                       // 9:00 to 17:00, nothing taken off
});

test('whole minutes: the no_break 1 ms before an Out never shaves a minute off the shift', () => {
  // the Out lands exactly on the minute, so its no_break partner is in the minute before it
  const s = SM.buildShifts([sev('E1', 'in', '13:00:00'), sev('E1', 'no_break', '13:34:59.999'),
                            sev('E1', 'out', '13:35:00')]);
  assert.strictEqual(s.length, 1);
  assert.strictEqual(SM.shiftStatus(s[0]), 'No break');
  assert.strictEqual(shown(SM.shiftCells(s[0]).out), 13 * 60 + 35);
  assert.strictEqual(SM.paidHours(s[0]), 0.58);                    // 35 min, not 34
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
  // not `instanceof Date`: Logic.gs runs in its own vm realm, and a Date it made (shiftCells
  // floors the seconds off, so every time cell is one) fails that test and would be written out
  // as a plain string — which the spreadsheet then cannot calculate with
  const replacer = function (k, v) {
    return Object.prototype.toString.call(this[k]) === '[object Date]' ? { $t: this[k].toISOString() } : v;
  };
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

// ================================================================= M6-0: the auth spine
// docs/M6-PLAN.md §2. The router's decisions, the device registry, the PIN rules, the lockout,
// idempotency and the rate limiter are all pure, so the whole matrix is testable here.

const digest = (s) => Array.from(crypto.createHash('sha256').update(String(s), 'utf8').digest());
let uuidSeq = 0;
const uuid = () => `0a1b2c3d-4e5f-6789-abcd-${String(++uuidSeq).padStart(12, '0')}`;
// Logic.gs is loaded in a vm context, so anything it RETURNS carries that realm's
// Object.prototype and assert.deepStrictEqual refuses it as "same structure but not
// reference-equal" (docs/DECISIONS.md "Code and tests"). A JSON round trip brings the value
// back into this realm; the assertions below are about values, not identity.
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const deepEq = (actual, expected, msg) => assert.deepStrictEqual(plain(actual), expected, msg);

const tablet = (over = {}) => Object.assign(
  { id: 'D1', kind: 'shop_tablet', name: 'Shop tablet', tokenHash: 'hash-1', empId: null,
    createdAt: '2026-12-30T00:00:00.000Z', lastSeenAt: null, appVersion: '', revokedAt: null,
    legacy: false, pending: 0 }, over);
const managerDevice = (over = {}) => tablet(Object.assign({ id: 'D9', kind: 'manager',
  name: 'Phone', tokenHash: 'hash-9', empId: 'E001' }, over));

// ------------------------------------------------------------------ PIN hashing and the salt
test('pin hash: the published test vector still holds for the pairing-key rule', () => {
  assert.strictEqual(SM.pinHashFor('sha256-v1', digest, '12345678', 'E001', '0420'),
    'e24ecf01b1efecdc2409ac58e97aaa0636e93a2303c082559af5f39b67dcd769');
});

test('pin hash: the salt rule hashes the same way, with PIN_SALT in place of the key', () => {
  const salt = 'a'.repeat(32);
  assert.strictEqual(SM.pinHashFor('sha256-salt-v2', digest, salt, 'E001', '0420'),
    SM.pinHash(digest, salt, 'E001', '0420'));
  // and it is NOT the hash the pairing-key rule gives, so a rotation really does invalidate
  assert.notStrictEqual(SM.pinHashFor('sha256-salt-v2', digest, salt, 'E001', '0420'),
    SM.pinHashFor('sha256-v1', digest, '12345678', 'E001', '0420'));
});

test('pin hash: an unknown algorithm returns null instead of guessing', () => {
  assert.strictEqual(SM.pinHashFor('pbkdf2-100k-v3', digest, 'salt', 'E001', '0420'), null);
  assert.strictEqual(SM.pinHashFor('', digest, 'salt', 'E001', '0420'), null);
});

test('a new PIN salt is 32 hex characters and differs every time', () => {
  const made = new Set();
  for (let i = 0; i < 200; i++) {
    const salt = SM.newPinSalt(uuid, digest);
    assert.match(salt, /^[0-9a-f]{32}$/);
    made.add(salt);
  }
  assert.strictEqual(made.size, 200);
});

test('rotating PIN_SALT changes every employee hash at once (the stolen-tablet runbook)', () => {
  const staff = ['E001', 'E002', 'E003'];
  const before = staff.map((id) => SM.pinHashFor('sha256-salt-v2', digest, 'salt-one', id, '1234'));
  const after = staff.map((id) => SM.pinHashFor('sha256-salt-v2', digest, 'salt-two', id, '1234'));
  before.forEach((hash, i) => assert.notStrictEqual(hash, after[i]));
});

// ------------------------------------------------------------------ device tokens
test('device tokens are 64 hex characters and never repeat', () => {
  const made = new Set();
  for (let i = 0; i < 100000; i++) {
    const token = SM.newDeviceToken(uuid, digest, 'pepper', 'D1|' + i);
    assert.match(token, /^[0-9a-f]{64}$/);
    made.add(token);
  }
  assert.strictEqual(made.size, 100000);
});

test('two tokens from the same UUIDs but different nonces still differ', () => {
  const a = SM.newDeviceToken(() => 'same-uuid', digest, 'pepper', 'D1|1');
  const b = SM.newDeviceToken(() => 'same-uuid', digest, 'pepper', 'D1|2');
  assert.notStrictEqual(a, b);
});

test('a token never contains any part of the UUIDs it was made from', () => {
  const parts = [];
  const spy = () => { const v = uuid(); parts.push(v); return v; };
  const token = SM.newDeviceToken(spy, digest, 'pepper', 'D1|x');
  parts.forEach((p) => {
    p.split('-').forEach((chunk) => {
      if (chunk.length >= 8) assert.ok(token.indexOf(chunk) < 0, `${chunk} leaked into the token`);
    });
  });
});

test('the stored hash is peppered, so the same token hashes differently in another Sheet', () => {
  const token = SM.newDeviceToken(uuid, digest, 'pepper-a', 'D1|1');
  assert.notStrictEqual(SM.hashToken(digest, 'pepper-a', token),
    SM.hashToken(digest, 'pepper-b', token));
  assert.match(SM.hashToken(digest, 'pepper-a', token), /^[0-9a-f]{64}$/);
});

// ------------------------------------------------------------------ the device registry
test('one shop tablet per shop: the second is refused, with what the first still holds', () => {
  deepEq(SM.canRegisterTablet([]), { ok: true });
  const held = SM.canRegisterTablet([tablet({ name: 'Front counter', pending: 3,
                                              lastSeenAt: '2026-12-30T01:00:00.000Z' })]);
  assert.strictEqual(held.ok, false);
  assert.strictEqual(held.error, 'SHOP_TABLET_EXISTS');
  assert.strictEqual(held.existing.name, 'Front counter');
  assert.strictEqual(held.existing.pending, 3);
});

test('a revoked shop tablet frees the slot; a manager device never takes it', () => {
  assert.strictEqual(SM.canRegisterTablet([tablet({ revokedAt: '2026-12-30T02:00:00.000Z' })]).ok, true);
  assert.strictEqual(SM.canRegisterTablet([managerDevice()]).ok, true);
});

test('manager devices are allowed up to the limit, and then refused', () => {
  const four = [1, 2, 3, 4].map((n) => managerDevice({ id: 'D' + n, tokenHash: 'h' + n }));
  assert.strictEqual(SM.canRegisterManagerDevice(four, 5, 'E001').ok, true);
  const five = four.concat([managerDevice({ id: 'D5', tokenHash: 'h5' })]);
  const refused = SM.canRegisterManagerDevice(five, 5, 'E001');
  assert.strictEqual(refused.error, 'DEVICE_LIMIT');
  assert.strictEqual(refused.limit, 5);
  assert.strictEqual(refused.inUse, 5);
  // revoked ones do not count against the licence
  five[0].revokedAt = '2026-12-30T02:00:00.000Z';
  assert.strictEqual(SM.canRegisterManagerDevice(five, 5, 'E001').ok, true);
});

test('revoking a manager device leaves the shop tablet alone', () => {
  const list = [tablet(), managerDevice({ revokedAt: '2026-12-30T02:00:00.000Z' })];
  assert.strictEqual(SM.activeDevices(list, 'shop_tablet').length, 1);
  assert.strictEqual(SM.activeDevices(list, 'manager').length, 0);
  assert.strictEqual(SM.canRegisterTablet(list).ok, false);     // the tablet still holds its slot
});

test('device ids keep counting up, even with gaps and revoked rows', () => {
  assert.strictEqual(SM.nextDeviceId([]), 'D1');
  assert.strictEqual(SM.nextDeviceId([tablet({ id: 'D1' }), managerDevice({ id: 'D7' })]), 'D8');
});

test('a token finds its device, revoked or not; an unknown one finds nothing', () => {
  const list = [tablet({ tokenHash: 'abc' }), managerDevice({ tokenHash: 'def', revokedAt: 'x' })];
  assert.strictEqual(SM.findDevice(list, 'abc').id, 'D1');
  assert.strictEqual(SM.findDevice(list, 'def').id, 'D9');      // found, so it can answer REVOKED
  assert.strictEqual(SM.findDevice(list, 'ghi'), null);
  assert.strictEqual(SM.findDevice(list, ''), null);            // a legacy row has no hash yet
});

test('the Devices view shows one row per device and never a token hash', () => {
  const rows = SM.renderDevices([tablet({ pending: 2 }),
                                 managerDevice({ revokedAt: '2026-12-31T00:00:00.000Z' })],
                                new Date('2026-12-31T00:00:00.000Z'));
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0][0], 'D1');
  assert.strictEqual(rows[0][1], 'Shop tablet');
  assert.strictEqual(rows[1][1], 'Manager device');
  assert.match(String(rows[1][7]), /^Removed /);
  rows.forEach((row) => row.forEach((cell) => {
    assert.ok(String(cell).indexOf('hash-') < 0, 'no token hash in the view');
  }));
});

// ------------------------------------------------------------------ PIN rules
test('PIN rules: staff 4, managers 6 - and 4 as well until strict is turned on', () => {
  deepEq(SM.pinRules(false, false), { length: 4, accept: [4] });
  deepEq(SM.pinRules(false, true), { length: 4, accept: [4] });
  deepEq(SM.pinRules(true, false), { length: 6, accept: [6, 4] });
  deepEq(SM.pinRules(true, true), { length: 6, accept: [6] });
});

test('bootstrap leaves out anyone whose PIN the rules do not accept', () => {
  const staff = { id: 'E002', pin: '1234', manager: false, active: true };
  const boss4 = { id: 'E001', pin: '0420', manager: true, active: true };
  const boss6 = { id: 'E001', pin: '481902', manager: true, active: true };
  assert.strictEqual(SM.pinUsable(staff, false), true);
  assert.strictEqual(SM.pinUsable({ id: 'E003', pin: '12', manager: false }, false), false);
  assert.strictEqual(SM.pinUsable({ id: 'E004', pin: 'abcd', manager: false }, false), false);
  assert.strictEqual(SM.pinUsable(boss4, false), true, 'upgrade day locks nobody out');
  assert.strictEqual(SM.pinUsable(boss4, true), false, 'once strict, a 4-digit manager PIN is out');
  assert.strictEqual(SM.pinUsable(boss6, true), true);
  // a 6-digit PIN on a staff member is not accepted either: the length says which role it is for
  assert.strictEqual(SM.pinUsable({ id: 'E005', pin: '481902', manager: false }, false), false);
});

test('the keypad is told each person own PIN length, and who still needs upgrading', () => {
  deepEq(SM.pinShape({ pin: '1234', manager: false }, false),
    { length: 4, needsUpgrade: false });
  deepEq(SM.pinShape({ pin: '481902', manager: true }, false),
    { length: 6, needsUpgrade: false });
  deepEq(SM.pinShape({ pin: '0420', manager: true }, false),
    { length: 4, needsUpgrade: true });
  // once strict, a 4-digit manager PIN is not accepted at all, so there is nothing to nag about
  deepEq(SM.pinShape({ pin: '0420', manager: true }, true),
    { length: 4, needsUpgrade: false });
});

test('verifyPin checks the length first, then the value, and refuses inactive people', () => {
  const boss = { id: 'E001', name: 'Aroha', pin: '481902', manager: true, active: true };
  deepEq(SM.verifyPin(boss, '481902', true), { ok: true, manager: true });
  assert.strictEqual(SM.verifyPin(boss, '481903', true).error, 'BAD_PIN');
  assert.strictEqual(SM.verifyPin(boss, '4819', true).error, 'PIN_LENGTH');
  assert.strictEqual(SM.verifyPin(boss, '48190a', true).error, 'PIN_LENGTH');
  assert.strictEqual(SM.verifyPin(null, '481902', true).error, 'NOT_FOUND');
  assert.strictEqual(SM.verifyPin(Object.assign({}, boss, { active: false }), '481902', true).error,
    'NOT_FOUND');
});

// ------------------------------------------------------------------ the lockout
test('the server lockout is 3 strikes and a minute, exactly like the tablet keypad', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  let a = SM.registerAttempt({}, 'E001', t0, false);
  assert.strictEqual(a.triesLeft, 2);
  assert.strictEqual(a.locked, false);
  a = SM.registerAttempt(a.locks, 'E001', t0 + 1000, false);
  assert.strictEqual(a.triesLeft, 1);
  a = SM.registerAttempt(a.locks, 'E001', t0 + 2000, false);
  assert.strictEqual(a.locked, true);
  assert.strictEqual(a.lockedMsLeft, 60000);
  assert.strictEqual(SM.isLocked(a.locks, 'E001', t0 + 59000), true);
  assert.strictEqual(SM.isLocked(a.locks, 'E001', t0 + 62001), false);
  // the right PIN clears the count, and another employee was never affected
  const ok = SM.registerAttempt(a.locks, 'E001', t0 + 63000, true);
  deepEq(ok.locks, {});
  assert.strictEqual(SM.isLocked(a.locks, 'E002', t0 + 2000), false);
});

test('a finished lock starts a fresh count, and pruning drops what is over', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  let locks = {};
  for (let i = 0; i < 3; i++) locks = SM.recordFailure(locks, 'E001', t0 + i);
  const after = SM.recordFailure(locks, 'E001', t0 + 70000);
  assert.strictEqual(after.E001.fails, 1, 'the minute expired, so this is strike one again');
  deepEq(SM.pruneLocks(after, t0 + 200000), { E001: { fails: 1, lockedUntil: 0 } });
  deepEq(SM.pruneLocks({ E001: { fails: 3, lockedUntil: t0 } }, t0 + 1), {});
});

// ------------------------------------------------------------------ idempotent writes
test('the same requestId twice returns the first answer, not a second write', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  const reply = { ok: true, data: { deviceId: 'D1' } };
  const seen = SM.rememberRequest({}, 'req-1', reply, t0);
  deepEq(SM.findRequest(seen, 'req-1'), reply);
  assert.strictEqual(SM.findRequest(seen, 'req-2'), null);
  assert.strictEqual(SM.findRequest({}, 'req-1'), null);
});

test('seen requestIds are pruned to the newest few, and nothing older than a day', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  let seen = {};
  for (let i = 0; i < 60; i++) seen = SM.rememberRequest(seen, 'req-' + i, { ok: true, n: i }, t0 + i);
  assert.strictEqual(Object.keys(seen).length, SM.MAX_REQUESTS);
  assert.ok(SM.findRequest(seen, 'req-59'), 'the newest is kept');
  assert.strictEqual(SM.findRequest(seen, 'req-0'), null, 'the oldest fell off');
  // a day later every one of them is gone
  deepEq(SM.pruneRequests(seen, t0 + 25 * 60 * 60 * 1000), {});
});

// ------------------------------------------------------------------ rate limits
test('five wrong pairing keys freeze the counter for fifteen minutes, and email once', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  let state = {};
  let last = null;
  for (let i = 0; i < 4; i++) {
    last = SM.rateFail(state, 'pairing', t0 + i * 1000);
    state = last.state;
    assert.strictEqual(last.frozen, false, `try ${i + 1} is still allowed`);
  }
  last = SM.rateFail(state, 'pairing', t0 + 5000);
  state = last.state;
  assert.strictEqual(last.frozen, true);
  assert.strictEqual(last.justFroze, true, 'the admin is emailed exactly once');
  assert.strictEqual(SM.rateCheck(state, 'pairing', t0 + 6000).frozen, true);
  // a sixth try while frozen does not email again
  const again = SM.rateFail(state, 'pairing', t0 + 7000);
  assert.strictEqual(again.justFroze, false);
  // and it thaws by itself
  assert.strictEqual(SM.rateCheck(state, 'pairing', t0 + 16 * 60 * 1000).frozen, false);
});

test('tries older than the window do not add up, and invites count separately', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  let state = {};
  for (let i = 0; i < 4; i++) state = SM.rateFail(state, 'pairing', t0 + i * 1000).state;
  const later = SM.rateFail(state, 'pairing', t0 + 16 * 60 * 1000);
  assert.strictEqual(later.fails, 1, 'the window had passed, so this is try one');
  assert.strictEqual(SM.rateCheck(later.state, 'invite', t0).frozen, false);
  // the right key clears the counter outright
  deepEq(SM.rateClear(later.state, 'pairing'), {});
});

// ------------------------------------------------------------------ the router's auth matrix
// One test per row of docs/M6-PLAN.md §2.2, each asserting the code a missing or wrong
// credential gets. The order of the checks is part of the contract: a revoked device reads
// REVOKED even when it also presents a wrong key, because that is the more useful sentence.
test('the router knows its operations, and nothing else', () => {
  ['health', 'bootstrap', 'events', 'connectTablet', 'claimTablet', 'adminSignIn', 'managerSignIn']
    .forEach((op) => assert.ok(SM.opSpec(op), `${op} is an operation`));
  assert.strictEqual(SM.opSpec('deleteEverything'), null);
  assert.strictEqual(SM.opSpec('toString'), null, 'not an inherited property either');
  deepEq(SM.authorise(SM.opSpec('nope'), {}), { ok: false, error: 'BAD_OP' });
});

test('auth matrix: every op, with what it needs and what it refuses', () => {
  const ok = { ok: true };
  const good = tablet();
  const phone = managerDevice();
  const rows = [
    ['health', {}, ok],
    ['bootstrap', { hasToken: true, device: good }, ok],
    ['bootstrap', { hasToken: true, device: phone }, ok],
    ['bootstrap', {}, { ok: false, error: 'BAD_TOKEN' }],
    ['bootstrap', { hasToken: true, device: null }, { ok: false, error: 'BAD_TOKEN' }],
    ['bootstrap', { hasToken: true, device: tablet({ revokedAt: 'x' }) }, { ok: false, error: 'REVOKED' }],
    ['events', { hasToken: true, device: good }, ok],
    ['events', { hasToken: true, device: phone }, { ok: false, error: 'WRONG_DEVICE_KIND' }],
    ['events', {}, { ok: false, error: 'BAD_TOKEN' }],
    ['connectTablet', { keyOk: true, requestId: 'r1' }, ok],
    ['connectTablet', { keyOk: false, requestId: 'r1' }, { ok: false, error: 'BAD_KEY' }],
    ['connectTablet', { keyOk: true }, { ok: false, error: 'BAD_REQUEST_ID' }],
    ['claimTablet', { keyOk: true, requestId: 'r1' }, ok],
    ['claimTablet', { keyOk: false, requestId: 'r1' }, { ok: false, error: 'BAD_KEY' }],
    ['adminSignIn', { hasToken: true, device: good, keyOk: true }, ok],
    ['adminSignIn', { hasToken: true, device: good, keyOk: false }, { ok: false, error: 'BAD_KEY' }],
    ['adminSignIn', { keyOk: true }, { ok: false, error: 'BAD_TOKEN' }],
    ['managerSignIn', { hasToken: true, device: good, hasAuth: true }, ok],
    ['managerSignIn', { hasToken: true, device: good, hasAuth: false }, { ok: false, error: 'BAD_PIN' }],
    ['managerSignIn', { hasAuth: true }, { ok: false, error: 'BAD_TOKEN' }],
  ];
  rows.forEach(([op, presented, expected]) => {
    deepEq(SM.authorise(SM.opSpec(op), presented), expected,
      `${op} with ${JSON.stringify(presented)}`);
  });
});

test('a revoked device is told it was removed, even if its key is wrong too', () => {
  const presented = { hasToken: true, device: managerDevice({ revokedAt: 'x' }), keyOk: false };
  deepEq(SM.authorise(SM.opSpec('adminSignIn'), presented),
    { ok: false, error: 'REVOKED' });
});

test('taps are the only write a device can make with nothing but its token', () => {
  Object.keys(SM.OPS).forEach((op) => {
    const spec = SM.OPS[op];
    if (op === 'events' || op === 'bootstrap' || op === 'health') return;
    assert.ok(spec.key || spec.auth, `${op} needs a person secret as well as a device token`);
  });
  assert.strictEqual(SM.OPS.events.auth, false);
  assert.strictEqual(SM.OPS.events.key, false);
  deepEq(SM.OPS.events.kinds, ['shop_tablet']);
});

// ========================================= M6-0: adopting a pre-M6 Tablet status row
// Found in the real Sheet on 31 Dec 2026, with backend v6 deployed and the app still on rc3: the
// Tablet status tab grew a SECOND row for "Emulator tablet" because the heartbeat matched rows by
// Device id and the pre-M6 row has none. The older row then sat frozen at its last pre-upgrade
// heartbeat — which the offline alert reads as a tablet that has been missing for hours.

/**
 * A Tablet status tab, as the three things heartbeat_ actually does to one: write a row, append a
 * row, delete a row. The decision under test is SM.tabletStatusRow's; this only applies it, the
 * same way Code.gs does, so "one row results" is a claim about the sheet and not about the plan.
 */
function statusSheet(rows) {
  const grid = rows.map((r) => r.slice());
  return {
    rows: () => grid.map((r, i) => ({
      row: i + 2, name: String(r[0] || ''), lastSeen: r[1] instanceof Date ? r[1] : null,
      alertedFor: r[6] || '', kind: String(r[7] || ''), deviceId: String(r[8] || ''),
    })).filter((r) => r.name),
    apply(plan) {
      if (plan.row) grid[plan.row - 2] = plan.values.slice();
      else grid.push(plan.values.slice());
      plan.deleteRows.forEach((r) => grid.splice(r - 2, 1));
      return this;
    },
    grid: () => grid,
  };
}

const beat = (over = {}) => Object.assign(
  { name: 'Emulator tablet', deviceId: 'D1', kind: 'shop_tablet',
    lastSeen: new Date('2026-12-31T01:16:41.000Z'), pending: 0, oldest: '',
    persisted: true, version: '1.1.0-rc1' }, over);

test('a pre-M6 row (name only, the old 7 columns) is adopted, so ONE row results', () => {
  // exactly what the real Sheet held: one row written before M6, no Device type, no Device id
  const sheet = statusSheet([
    ['Emulator tablet', new Date('2026-12-30T08:31:17.000Z'), 0, '', 'Yes', '1.0.0-rc3', ''],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(), beat());
  deepEq(plan.row, 2, 'it writes into the row that is already there');
  deepEq(plan.adopted, true);
  deepEq(plan.deleteRows, []);

  const grid = sheet.apply(plan).grid();
  assert.strictEqual(grid.length, 1, 'one row, not two');
  assert.strictEqual(grid[0][0], 'Emulator tablet');
  assert.strictEqual(grid[0][7], 'Shop tablet', 'Device type filled in');
  assert.strictEqual(grid[0][8], 'D1', 'Device id filled in');
  assert.strictEqual(grid[0][5], '1.1.0-rc1', 'and the new app version');
  assert.strictEqual(grid[0][1].toISOString(), '2026-12-31T01:16:41.000Z');
});

test('a Sheet that already has both rows heals to the id row, keeping it', () => {
  // the state Isanka's Sheet is in now: row 2 frozen and blank, row 3 live with D1
  const sheet = statusSheet([
    ['Emulator tablet', new Date('2026-12-30T08:31:17.000Z'), 0, '', 'Yes', '1.0.0-rc3', ''],
    ['Emulator tablet', new Date('2026-12-31T01:16:41.000Z'), 0, '', 'Yes', '1.1.0-rc1', '',
     'Shop tablet', 'D1'],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(), beat({ lastSeen: new Date('2026-12-31T02:00:00.000Z') }));
  deepEq(plan.row, 3, 'the id row wins');
  deepEq(plan.deleteRows, [2], 'and the stale blank row goes');

  const grid = sheet.apply(plan).grid();
  assert.strictEqual(grid.length, 1);
  assert.strictEqual(grid[0][8], 'D1');
  assert.strictEqual(grid[0][1].toISOString(), '2026-12-31T02:00:00.000Z');
});

test('deleting the stale row after writing cannot shift the row just written', () => {
  // three blank leftovers above the id row: the deletes come back highest-first for that reason
  const sheet = statusSheet([
    ['Emulator tablet', new Date('2026-12-28T08:00:00.000Z'), 0, '', 'Yes', '1.0.0-rc1', ''],
    ['Emulator tablet', new Date('2026-12-29T08:00:00.000Z'), 0, '', 'Yes', '1.0.0-rc2', ''],
    ['Emulator tablet', new Date('2026-12-30T08:31:17.000Z'), 0, '', 'Yes', '1.0.0-rc3', ''],
    ['Emulator tablet', new Date('2026-12-31T01:16:41.000Z'), 0, '', 'Yes', '1.1.0-rc1', '',
     'Shop tablet', 'D1'],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(), beat({ lastSeen: new Date('2026-12-31T03:00:00.000Z') }));
  deepEq(plan.deleteRows, [4, 3, 2], 'highest first');
  const grid = sheet.apply(plan).grid();
  assert.strictEqual(grid.length, 1);
  assert.strictEqual(grid[0][1].toISOString(), '2026-12-31T03:00:00.000Z',
    'the written row survived the deletions below it');
});

test('a tablet with no row at all appends one; a second device does not touch the first', () => {
  const sheet = statusSheet([]);
  const first = SM.tabletStatusRow(sheet.rows(), beat());
  deepEq(first.row, 0, '0 means append');
  sheet.apply(first);

  const phone = SM.tabletStatusRow(sheet.rows(),
    beat({ name: 'Manager phone', deviceId: 'D2', kind: 'manager' }));
  deepEq(phone.row, 0);
  const grid = sheet.apply(phone).grid();
  assert.strictEqual(grid.length, 2);
  assert.strictEqual(grid[0][8], 'D1');
  assert.strictEqual(grid[1][7], 'Manager device');
  assert.strictEqual(grid[1][8], 'D2');
});

test('only a shop tablet may adopt a blank row — a manager device never does', () => {
  // a blank row can only have been written by a pre-M6 tablet, and those were all shop tablets
  const sheet = statusSheet([
    ['Emulator tablet', new Date('2026-12-30T08:31:17.000Z'), 0, '', 'Yes', '1.0.0-rc3', ''],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(),
    beat({ name: 'Emulator tablet', deviceId: 'D2', kind: 'manager' }));
  deepEq(plan.row, 0, 'it appends instead');
  deepEq(plan.deleteRows, []);
  assert.strictEqual(sheet.apply(plan).grid().length, 2);
});

test('"Alerted for" survives being adopted, so one silence is still one email', () => {
  const stamp = '2026-12-30T08:31:17.000Z';
  const sheet = statusSheet([
    ['Emulator tablet', new Date(stamp), 0, '', 'Yes', '1.0.0-rc3', stamp],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(), beat());
  assert.strictEqual(plan.values[6], stamp);
});

test('a tablet with no registry row of its own is still keyed by name, as before M6-0', () => {
  // the one case the old rule still covers: a key-signed POST that could not adopt a registry row
  const sheet = statusSheet([
    ['Emulator tablet', new Date('2026-12-30T08:31:17.000Z'), 0, '', 'Yes', '1.0.0-rc3', ''],
  ]);
  const plan = SM.tabletStatusRow(sheet.rows(), beat({ deviceId: '' }));
  deepEq(plan.row, 2);
  deepEq(plan.adopted, false, 'there is no id to fill in');
  assert.strictEqual(sheet.apply(plan).grid().length, 1);
});

// ------------------------------------------------------------------ the stale rows
test('a blank row is stale only once another row carries an id for that name', () => {
  const beforeUpgrade = [{ row: 2, name: 'Emulator tablet', deviceId: '' }];
  deepEq(SM.staleStatusRows(beforeUpgrade), [], 'this IS the live row for an rc3 tablet');

  const both = beforeUpgrade.concat([{ row: 3, name: 'Emulator tablet', deviceId: 'D1' }]);
  deepEq(SM.staleStatusRows(both), [2]);

  // a different tablet's blank row is not stale just because some other device has an id
  const other = both.concat([{ row: 4, name: 'Back room tablet', deviceId: '' }]);
  deepEq(SM.staleStatusRows(other), [2]);
});

// ------------------------------------------------------------------ the offline alert
// "Can tick()'s offline alert fire for a blank-id row like row 2? It must not."
test('the offline alert never fires for a stale pre-M6 row, however old it looks', () => {
  const now = Date.UTC(2026, 11, 31, 3, 0, 0);
  const rows = [
    // frozen 18 hours ago, no Device type, no Device id: the row Isanka's Sheet is holding
    { row: 2, name: 'Emulator tablet', deviceId: '', kind: '',
      lastSeen: new Date('2026-12-30T08:31:17.000Z'), alertedFor: '' },
    // and the real one, which reported in minutes ago
    { row: 3, name: 'Emulator tablet', deviceId: 'D1', kind: 'Shop tablet',
      lastSeen: new Date('2026-12-31T02:50:00.000Z'), alertedFor: '' },
  ];
  deepEq(SM.offlineAlertRows(rows, now, 2), [], 'no email: the tablet is working perfectly well');
});

test('the same row with no id row beside it IS alerted for — it is a real rc3 tablet gone quiet', () => {
  const now = Date.UTC(2026, 11, 31, 3, 0, 0);
  const rows = [{ row: 2, name: 'Emulator tablet', deviceId: '', kind: '',
                  lastSeen: new Date('2026-12-30T08:31:17.000Z'), alertedFor: '' }];
  deepEq(SM.offlineAlertRows(rows, now, 2), [2]);
});

test('the offline alert: quiet for less than the window, manager devices, and once per silence', () => {
  const now = Date.UTC(2026, 11, 31, 3, 0, 0);
  const quiet = new Date(now - 3 * 36e5);
  const recent = new Date(now - 30 * 60 * 1000);
  const rows = [
    { row: 2, name: 'Shop tablet', deviceId: 'D1', kind: 'Shop tablet', lastSeen: quiet, alertedFor: '' },
    { row: 3, name: 'Back room', deviceId: 'D3', kind: 'Shop tablet', lastSeen: recent, alertedFor: '' },
    { row: 4, name: 'Manager phone', deviceId: 'D2', kind: 'Manager device', lastSeen: quiet, alertedFor: '' },
    { row: 5, name: 'Old tablet', deviceId: 'D4', kind: 'Shop tablet', lastSeen: quiet,
      alertedFor: quiet.toISOString() },
    { row: 6, name: 'Never seen', deviceId: 'D5', kind: 'Shop tablet', lastSeen: null, alertedFor: '' },
  ];
  deepEq(SM.offlineAlertRows(rows, now, 2), [2],
    'only the shop tablet that has been quiet past the window and not yet been alerted for');
  // a longer window forgives it; a shorter one catches the half-hour gap too
  deepEq(SM.offlineAlertRows(rows, now, 4), []);
  deepEq(SM.offlineAlertRows(rows, now, 0.25), [2, 3]);
});

// ================================================================= M6a: the trial lock
// docs/M6-PLAN.md §3. No TRIAL_END property means no limit, and the trial runs to the END of its
// last day in shop time - so "ends on the 29th" means the 29th is a working day.

const endOf = (key) => SM.trialStatus(key, nz(1, '12:00')).endsAt.toISOString();

test('the trial ends at 23:59:59.999 shop time on its last day, daylight saving and all', () => {
  // NZDT (+13) in January, NZST (+12) in June, and both daylight-saving change days
  assert.strictEqual(endOf('2027-01-29'), '2027-01-29T10:59:59.999Z');
  assert.strictEqual(endOf('2027-06-30'), '2027-06-30T11:59:59.999Z');
  assert.strictEqual(endOf('2027-04-04'), '2027-04-04T11:59:59.999Z');   // clocks go back that day
  assert.strictEqual(endOf('2027-09-26'), '2027-09-26T10:59:59.999Z');   // and forward that day
});

test('no trial date means no limit, whatever is typed', () => {
  ['', null, undefined, 'soon', '2027-1-9', '29/01/2027', '2027-01-32x'].forEach((bad) => {
    const st = SM.trialStatus(bad, nz(1, '12:00'));
    deepEq(st, { endDate: null, endsAt: null, daysLeft: null, locked: false, lastWeek: false }, String(bad));
  });
});

test('the last day is usable to its final millisecond, and locked one millisecond later', () => {
  const endsAt = Date.parse('2027-01-29T10:59:59.999Z');
  assert.strictEqual(SM.trialStatus('2027-01-29', new Date(endsAt - 1)).locked, false);
  assert.strictEqual(SM.trialStatus('2027-01-29', new Date(endsAt)).locked, false,
    'the instant itself is still inside the trial');
  assert.strictEqual(SM.trialStatus('2027-01-29', new Date(endsAt + 1)).locked, true);
});

test('daysLeft counts shop days, is 0 on the last day, and goes negative after', () => {
  const on = (iso) => SM.trialStatus('2027-01-29', new Date(iso));
  assert.strictEqual(on('2027-01-17T03:00:00Z').daysLeft, 12);
  assert.strictEqual(on('2027-01-28T10:00:00Z').daysLeft, 1, 'the 29th in shop time is tomorrow');
  assert.strictEqual(on('2027-01-29T00:00:00Z').daysLeft, 0, 'the last day');
  assert.strictEqual(on('2027-01-30T00:00:00Z').daysLeft, -1);
  // the SHOP day is what counts, not UTC. 11:30 UTC on the 28th is already half past midnight on
  // the 29th in Auckland, so the countdown has reached the last day while it is still the 28th in
  // London - which is exactly the confusion the shop-local rule exists to remove.
  assert.strictEqual(on('2027-01-28T11:30:00Z').daysLeft, 0);
  assert.strictEqual(on('2027-01-28T10:59:00Z').daysLeft, 1);
});

test('lastWeek turns the manager reminder on for the final seven days, and stays on after', () => {
  const on = (iso) => SM.trialStatus('2027-01-29', new Date(iso));
  assert.strictEqual(on('2027-01-21T03:00:00Z').lastWeek, false, '8 days out: nothing is said');
  assert.strictEqual(on('2027-01-22T03:00:00Z').lastWeek, true, '7 days out');
  assert.strictEqual(on('2027-01-29T03:00:00Z').lastWeek, true);
  assert.strictEqual(on('2027-02-05T03:00:00Z').lastWeek, true, 'and once it has ended');
});

// ------------------------------------------------------------------ which taps are stored
test('a tap made before the trial ended is stored however late it arrives', () => {
  const endsAt = SM.trialStatus('2027-01-29', nz(1, '12:00')).endsAt;
  // the shop closed at 5 pm on the last day; this tap syncs a week later
  assert.strictEqual(SM.tapAllowed('2027-01-29T04:00:00.000Z', endsAt), true);
  assert.strictEqual(SM.tapAllowed('2027-01-29T10:59:59.999Z', endsAt), true, 'the last millisecond');
  assert.strictEqual(SM.tapAllowed('2027-01-29T11:00:00.000Z', endsAt), false, 'one past it');
  assert.strictEqual(SM.tapAllowed('2027-02-03T20:00:00.000Z', endsAt), false);
});

test('a licensed shop stores every tap, and an unreadable time is not the trial\'s problem', () => {
  assert.strictEqual(SM.tapAllowed('2027-02-03T20:00:00.000Z', null), true);
  const endsAt = SM.trialStatus('2027-01-29', nz(1, '12:00')).endsAt;
  assert.strictEqual(SM.tapAllowed('not a time', endsAt), true, 'the dedupe and ACTIONS deal with it');
  assert.strictEqual(SM.tapAllowed(new Date('2027-01-29T04:00:00Z'), endsAt), true, 'a Date works too');
});

// ------------------------------------------------------------------ what the router refuses
test('a manager write is refused once the trial has ended; reads and admin work go through', () => {
  const ended = { locked: true };
  const running = { locked: false };
  // only an op marked as a manager write is blocked
  assert.strictEqual(SM.trialBlocks({ trialWrite: true }, ended), true);
  assert.strictEqual(SM.trialBlocks({ trialWrite: true }, running), false);
  assert.strictEqual(SM.trialBlocks({}, ended), false);
  assert.strictEqual(SM.trialBlocks(null, ended), false);
  assert.strictEqual(SM.trialBlocks({ trialWrite: true }, null), false);

  // and none of M6-0's own operations is a manager write, so a locked shop can still sync taps
  // from before the end date, sign a manager in to press Sync now, and let the admin connect a
  // device or extend the trial from the tablet
  Object.keys(SM.OPS).forEach((op) => {
    assert.ok(!SM.trialBlocks(SM.OPS[op], ended), `${op} must not be blocked by the trial`);
  });
});

// ------------------------------------------------------------------ the report keeps running
test('nothing in the weekly report path knows about the trial', () => {
  // The one thing the lock must not touch: unsent payroll is the client's whether or not they have
  // paid. Rather than trust that, read the source - the same trick as tests/sw.test.js.
  const src = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
  const fn = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} exists`);
    const end = src.indexOf('\n}', start);
    return src.slice(start, end);
  };
  ['tick', 'weeklyReports_', 'updatedReports_', 'sendReport_', 'tabletCheck_'].forEach((name) => {
    const body = fn(name);
    assert.ok(!/TRIAL_END|trial_\(|trialPayload_|trialStatus|trialBlocks/.test(body),
      `${name} must not consult the trial: a locked shop still gets its weekly report`);
  });
});

test('weeksDue and updateDue do not take a trial at all', () => {
  // they are pure and take (now, sent, hour) - there is nowhere for a trial to get in
  assert.strictEqual(SM.weeksDue.length, 3);
  assert.strictEqual(SM.updateDue.length, 4);
});

// ========================================= a revoke must survive a sync that is in flight
// Isanka, 1 Jan 2027. route_ reads the device row BEFORE opEvents_ takes the script lock. The old
// touchDevice_ was handed that row and wrote it back WHOLE, so a *Remove a device…* landing in
// between was overwritten and the revoke silently undone - the stolen-tablet runbook would have
// failed without saying so.

const REVOKED_AT = '2027-01-01T03:00:00.000Z';

test('a revoke that lands while a sync is in flight is not undone', () => {
  // what route_ read, a moment before the lock: the device is still active
  const asRead = tablet({ id: 'D1', tokenHash: 'abc', pending: 2, appVersion: '1.2.0-rc1' });
  // what the registry holds by the time the lock is taken: the admin has revoked it
  const stored = [tablet({ id: 'D1', tokenHash: 'abc', pending: 2, appVersion: '1.2.0-rc1',
                           revokedAt: REVOKED_AT })];

  // touchDevice_ re-reads and patches; it is given the ID, so it cannot write the stale row
  const patch = SM.touchDevicePatch(stored, 'D1', { version: '1.2.0-rc2', pending: 0 }, 'NOW');
  assert.strictEqual(patch.device, null, 'nothing to update: the device is gone');
  assert.strictEqual(patch.reason, 'REVOKED');
  deepEq(patch.devices, plain(stored), 'and the registry is left exactly as it was');
  assert.strictEqual(patch.devices[0].revokedAt, REVOKED_AT);

  // the old way, for contrast: writing back the row route_ was holding wipes the revoke
  const stale = Object.assign({}, asRead, { lastSeenAt: 'NOW' });
  const clobbered = stored.map(function (d) { return d.id === stale.id ? stale : d; });
  assert.strictEqual(clobbered[0].revokedAt, null,
    'which is the bug touchDevicePatch exists to make impossible');
});

test('an ordinary heartbeat writes three fields and leaves the rest of the row alone', () => {
  const before = tablet({ id: 'D1', tokenHash: 'abc', name: 'Front counter', empId: null,
                          createdAt: '2026-12-30T00:00:00.000Z', lastSeenAt: 'OLD',
                          appVersion: '1.2.0-rc1', pending: 2, legacy: false });
  const patch = SM.touchDevicePatch([before], 'D1', { version: '1.2.0-rc2', pending: 0 }, 'NOW');
  deepEq(patch.devices[0], {
    id: 'D1', kind: 'shop_tablet', name: 'Front counter', tokenHash: 'abc', empId: null,
    createdAt: '2026-12-30T00:00:00.000Z', lastSeenAt: 'NOW', appVersion: '1.2.0-rc2',
    revokedAt: null, legacy: false, pending: 0,
  });
  // the token hash, the name, the kind and when it was connected are never rewritten by a heartbeat
  assert.strictEqual(patch.devices[0].tokenHash, before.tokenHash);
  assert.strictEqual(patch.devices[0].createdAt, before.createdAt);
});

test('a request with no status moves only Last seen - not the waiting count', () => {
  // a bootstrap carries no status, and zeroing `pending` there would make Replace shop tablet
  // promise that a tablet with taps still on it has nothing to lose
  const patch = SM.touchDevicePatch([tablet({ id: 'D1', pending: 3, appVersion: '1.2.0-rc1' })],
                                    'D1', {}, 'NOW');
  assert.strictEqual(patch.devices[0].pending, 3);
  assert.strictEqual(patch.devices[0].appVersion, '1.2.0-rc1');
  assert.strictEqual(patch.devices[0].lastSeenAt, 'NOW');
});

test('the patch never mutates the list it was given', () => {
  // Code.gs re-reads, patches and writes under the lock; if the patch mutated in place, a caller
  // that decided not to write would have changed the registry anyway
  const original = [tablet({ id: 'D1', lastSeenAt: 'OLD', pending: 1 })];
  const snapshot = plain(original);
  SM.touchDevicePatch(original, 'D1', { version: 'x', pending: 9 }, 'NOW');
  deepEq(original, snapshot);
});

test('a device that is not in the registry at all reads as an unknown token', () => {
  const patch = SM.touchDevicePatch([tablet({ id: 'D1' })], 'D9', {}, 'NOW');
  assert.strictEqual(patch.device, null);
  assert.strictEqual(patch.reason, 'BAD_TOKEN');
  // the registry was cleared and re-made, or this is a token from another Sheet: either way the
  // app is told to connect again rather than being left guessing
  assert.strictEqual(SM.touchDevicePatch([], 'D1', {}, 'NOW').reason, 'BAD_TOKEN');
  assert.strictEqual(SM.touchDevicePatch(null, 'D1', {}, 'NOW').reason, 'BAD_TOKEN');
});

test('every read-modify-write of a script property is inside the script lock', () => {
  // A script property is read, changed and written back whole, so two overlapping requests lose one
  // of the two changes. For DEVICES that cost a revoke; PIN_LOCKS would lose a wrong-PIN attempt
  // (weakening the 3-strike lockout), RATE a wrong pairing key, REQ_SEEN a requestId (so a retried
  // write would run twice). Rather than trust that they are all wrapped, read the source.
  const src = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');

  // the only two places that may take a lock are the helpers themselves
  const rawLocks = src.split('\n').filter(function (line) {
    return /LockService\.getScriptLock\(\)/.test(line) && !/^ \*/.test(line);
  });
  assert.strictEqual(rawLocks.length, 2, 'withLock_ and withTryLock_ are the only lock sites');

  // and every setter of a shared property is called from inside one of them
  ['setDevices_', 'setJsonProp_'].forEach(function (setter) {
    const re = new RegExp('^\\s*(?:var \\w+ = )?' + setter + '\\(', 'gm');
    let match;
    while ((match = re.exec(src)) !== null) {
      // walk back to the nearest function declaration and check the path to it holds the lock
      const before = src.slice(0, match.index);
      const fnStart = before.lastIndexOf('\nfunction ');
      const body = src.slice(fnStart, match.index);
      const name = /\nfunction (\w+)/.exec(src.slice(fnStart)) || [null, '?'];
      assert.ok(/withLock_\(|withTryLock_\(/.test(body),
        `${setter} at ${name[1]} must be called under the script lock`);
    }
  });
});

// Unit tests for app/js/state.js (run: node --test tests/*.test.js)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { load, localParts, nz } = require('./helpers');

const S = load('app/js/state.js');
S.setLocalParts(localParts);

// the backend's shift rules, to check the tablet agrees with the weekly report
const SM = load('backend/Logic.gs');
SM.setLocalParts(localParts);

let seq = 0;
/** An event as state.js sees it after merge(): time is a Date. */
const ev = (action, hms, { emp = 'E001', day = 9, id = null } = {}) =>
  ({ event_id: id || `ev${++seq}`, emp_id: emp, action, time: nz(day, hms) });

// ------------------------------------------------------------------ next action (docs/API.md table)
test('next action: nothing today -> In, no secondary', () => {
  assert.deepStrictEqual(S.nextAction([]), { main: 'in', secondary: null });
});

test('next action: after In -> Start break, with the no-break secondary', () => {
  assert.deepStrictEqual(S.nextAction([ev('in', '08:31')]), { main: 'break_start', secondary: 'no_break' });
});

test('next action: after Break start -> End break, no secondary', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40')];
  assert.deepStrictEqual(S.nextAction(evs), { main: 'break_end', secondary: null });
});

test('next action: after Break end -> Out', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '13:10')];
  assert.deepStrictEqual(S.nextAction(evs), { main: 'out', secondary: null });
});

test('next action: after Out -> In again (a second shift the same day is allowed)', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '13:10'), ev('out', '16:00')];
  assert.deepStrictEqual(S.nextAction(evs), { main: 'in', secondary: null });
});

test('next action: In + no_break with the Out row deleted by a manager -> Out', () => {
  // the API table has no row for no_break; decided from the shift's actions instead
  const evs = [ev('in', '08:31'), ev('no_break', '12:51:59.999')];
  assert.deepStrictEqual(S.nextAction(evs), { main: 'out', secondary: null });
});

test('next action: a double-tapped Break start after Break end still shows Out', () => {
  // the 2-minute rule makes the third tap an extra, so "last action" alone would be wrong
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '12:41'),
               ev('break_start', '12:41:30')];
  assert.strictEqual(S.shiftsOf(evs)[0].extra.length, 1);
  assert.deepStrictEqual(S.nextAction(evs), { main: 'out', secondary: null });
});

test('next action: a break started with no In still asks to End break', () => {
  assert.deepStrictEqual(S.nextAction([ev('break_start', '12:40')]), { main: 'break_end', secondary: null });
});

// ------------------------------------------------------------------ merge
test('merge: the server copy and the local copy of one tap are kept once', () => {
  const server = [{ event_id: 'a1', emp_id: 'E001', action: 'in', time: '2026-12-09T08:31:00.000Z' }];
  const outbox = [{ event_id: 'a1', emp_id: 'E001', action: 'in', tablet_time: '2026-12-09T08:31:00.000Z' },
                  { event_id: 'a2', emp_id: 'E001', action: 'break_start', tablet_time: '2026-12-09T12:40:00.000Z' }];
  const merged = S.merge(server, outbox);
  assert.strictEqual(merged.length, 2);
  assert.deepStrictEqual(merged.map((e) => e.event_id), ['a1', 'a2']);
  assert.ok(merged[0].time instanceof Date, 'time is normalised to a Date on both shapes');
});

test('merge: taps that synced out of order come back sorted by time', () => {
  const outbox = [
    { event_id: 'c', emp_id: 'E001', action: 'out', tablet_time: '2026-12-09T03:00:00.000Z' },
    { event_id: 'a', emp_id: 'E001', action: 'in', tablet_time: '2026-12-08T19:31:00.000Z' },
    { event_id: 'b', emp_id: 'E001', action: 'break_start', tablet_time: '2026-12-08T23:40:00.000Z' },
  ];
  assert.deepStrictEqual(S.merge([], outbox).map((e) => e.event_id), ['a', 'b', 'c']);
});

test('merge: an unknown action or a broken time is left out of the display', () => {
  const rows = [
    { event_id: 'x', emp_id: 'E001', action: 'teabreak', tablet_time: '2026-12-09T08:31:00.000Z' },
    { event_id: 'y', emp_id: 'E001', action: 'in', tablet_time: 'not a time' },
    { event_id: 'z', emp_id: 'E001', action: 'in', tablet_time: '2026-12-09T08:31:00.000Z' },
  ];
  assert.deepStrictEqual(S.merge([], rows).map((e) => e.event_id), ['z']);
});

test('todayOnly hides earlier days from the screens (sync still sends them)', () => {
  const evs = [ev('in', '09:00', { day: 8 }), ev('in', '08:31', { day: 9 })];
  const today = S.todayOnly(evs, nz(9, '12:00'));
  assert.strictEqual(today.length, 1);
  assert.strictEqual(S.day(today[0].time), '2026-12-09');
  // yesterday's unfinished shift must not make the tile say "Working" today
  assert.deepStrictEqual(S.nextAction(S.forEmployee(today, 'E001')), { main: 'break_start', secondary: 'no_break' });
});

// ------------------------------------------------------------------ status
test('status and Home status line for each of the four states', () => {
  const inAt = ev('in', '07:58');
  assert.strictEqual(S.statusLine(S.statusOf([])), 'Not in yet');
  assert.strictEqual(S.statusLine(S.statusOf([inAt])), 'Working · in 7:58 am');
  assert.strictEqual(S.statusLine(S.statusOf([inAt, ev('break_start', '12:40')])), 'On break · since 12:40 pm');
  assert.strictEqual(S.statusLine(S.statusOf([inAt, ev('break_start', '12:40'), ev('break_end', '13:10')])),
    'Working · in 7:58 am');
  assert.strictEqual(S.statusLine(S.statusOf([ev('in', '07:00'), ev('out', '11:30')])), 'Finished · out 11:30 am');
});

test('status: back from a break counts as working again', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '13:10')];
  assert.strictEqual(S.statusOf(evs).state, 'working');
});

// ------------------------------------------------------------------ hours so far
test('worked minutes: clocked in, no break yet', () => {
  assert.strictEqual(S.workedMinutes([ev('in', '08:31')], nz(9, '12:52')), 4 * 60 + 21);
  assert.strictEqual(S.fmtDuration(4 * 60 + 21), '4 h 21 m');
});

test('worked minutes: a finished break is taken off', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '13:10')];
  assert.strictEqual(S.workedMinutes(evs, nz(9, '14:00')), (5 * 60 + 29) - 30);
});

test('worked minutes: a break in progress stops the clock', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40')];
  assert.strictEqual(S.workedMinutes(evs, nz(9, '13:00')), 4 * 60 + 9);
});

test('worked minutes: a finished shift stops at Out, and two shifts add up', () => {
  const evs = [ev('in', '08:00'), ev('out', '10:00'), ev('in', '13:00'), ev('out', '14:30')];
  assert.strictEqual(S.workedMinutes(evs, nz(9, '18:00')), 210);
});

// ------------------------------------------------------------------ whole minutes (M5b)
// The payroll rule (docs/DECISIONS.md "Whole minutes"): the seconds are dropped before anything
// is counted, here as in the weekly report, so the tablet can never show hours the report
// disagrees with — and "so far today" is what a person gets from the times on the screen.
test('whole minutes: "so far today" is what the weekly report pays for the same taps', () => {
  // Aroha's shift from the TEST report: in 2:27:23, break 2:28:24-2:29:46, out 2:35:00 pm
  const evs = [ev('in', '14:27:23'), ev('break_start', '14:28:24'), ev('break_end', '14:29:46'), ev('out', '14:35:00')];
  const mins = S.workedMinutes(evs, nz(9, '17:00'));
  assert.strictEqual(mins, 7);                                     // 2:35 − 2:27, less the 2:28-2:29 break
  assert.strictEqual(S.fmtDuration(mins), '7 m');
  const theirs = SM.buildShifts(evs.map((e) => ({ ...e })));
  assert.strictEqual(Math.round(mins / 60 * 100) / 100, SM.paidHours(theirs[0]));   // 0.12 h both sides
});

test('whole minutes: a shift still running counts to the minute on the clock', () => {
  const evs = [ev('in', '08:31:40')];
  // 8:31:40 shows as 8:31 and 12:52:05 as 12:52, so the tile must say 4 h 21 m — not 4 h 20 m
  assert.strictEqual(S.workedMinutes(evs, nz(9, '12:52:05')), 4 * 60 + 21);
  assert.strictEqual(S.fmtDuration(S.workedMinutes(evs, nz(9, '12:52:05'))), '4 h 21 m');
});

test('whole minutes: in and out inside one minute is nothing; so is a break inside one', () => {
  assert.strictEqual(S.workedMinutes([ev('in', '09:00:05'), ev('out', '09:00:45')], nz(9, '17:00')), 0);
  const evs = [ev('in', '09:00:10'), ev('break_start', '12:30:05'), ev('break_end', '12:30:45'), ev('out', '17:00:50')];
  assert.strictEqual(S.workedMinutes(evs, nz(9, '18:00')), 8 * 60);   // 9:00 to 17:00, 0-minute break
});

test('whole minutes: the times on My day are truncated, never rounded up', () => {
  assert.strictEqual(S.fmtTime(nz(9, '07:58:59.999')), '7:58 am');
  assert.strictEqual(S.todaySteps([ev('in', '08:31:55')])[0].time, '8:31 am');
  assert.strictEqual(S.todayList([ev('in', '08:31:55')])[0].text, '8:31 am');
  assert.strictEqual(S.confirmText('in', nz(9, '08:31:55')), 'Clocked in 8:31 am');
  assert.strictEqual(S.statusLine(S.statusOf([ev('in', '08:31:55')])), 'Working · in 8:31 am');
});

// ------------------------------------------------------------------ taps the tablet creates
test('no_break is stamped 1 ms before the matching out', () => {
  const [noBreak, out] = S.noBreakPair('E001', nz(9, '12:52'), 'u1', 'u2');
  assert.strictEqual(noBreak.action, 'no_break');
  assert.strictEqual(out.action, 'out');
  assert.strictEqual(new Date(out.tablet_time) - new Date(noBreak.tablet_time), 1);
  assert.strictEqual(noBreak.tablet_time, '2026-12-08T23:51:59.999Z');
});

test('makeEvent has exactly the fields docs/API.md posts', () => {
  const e = S.makeEvent('E001', 'in', nz(9, '08:31'), 'uuid-1');
  assert.deepStrictEqual(Object.keys(e).sort(), ['action', 'emp_id', 'event_id', 'tablet_time']);
  assert.deepStrictEqual(e, { event_id: 'uuid-1', emp_id: 'E001', action: 'in',
                              tablet_time: '2026-12-08T19:31:00.000Z' });
});

// ------------------------------------------------------------------ the "catching up" banner
test('a freshly waiting entry is not worth a banner; one stuck past two minutes is', () => {
  const now = nz(9, '12:00');
  const at = (sec) => new Date(now.getTime() - sec * 1000).toISOString();
  assert.strictEqual(S.waitingIsStale(at(1), now), false, 'just tapped');
  assert.strictEqual(S.waitingIsStale(at(119), now), false);
  assert.strictEqual(S.waitingIsStale(at(120), now), false, 'exactly two minutes is not yet past it');
  assert.strictEqual(S.waitingIsStale(at(121), now), true);
  assert.strictEqual(S.waitingIsStale(at(3600), now), true, 'an hour behind');
});

test('nothing waiting, or an unreadable timestamp, never shows the banner', () => {
  const now = nz(9, '12:00');
  assert.strictEqual(S.waitingIsStale(null, now), false);
  assert.strictEqual(S.waitingIsStale(undefined, now), false);
  assert.strictEqual(S.waitingIsStale('', now), false);
  assert.strictEqual(S.waitingIsStale('not a time', now), false);
});

test('the threshold reads a Date as happily as an ISO string', () => {
  const now = nz(9, '12:00');
  assert.strictEqual(S.waitingIsStale(new Date(now.getTime() - 121000), now), true);
  assert.strictEqual(S.waitingIsStale(new Date(now.getTime() - 60000), now), false);
});

// ------------------------------------------------------------------ Home summary and lists
test('summary counts who is working and who is on a break', () => {
  const staff = [{ id: 'E001' }, { id: 'E002' }, { id: 'E003' }, { id: 'E004' }];
  const evs = [
    ev('in', '08:00', { emp: 'E001' }),
    ev('in', '08:05', { emp: 'E002' }), ev('break_start', '12:40', { emp: 'E002' }),
    ev('in', '08:10', { emp: 'E003' }), ev('out', '11:30', { emp: 'E003' }),
  ];
  assert.deepStrictEqual(S.summary(staff, evs), { working: 1, onBreak: 1 });
  assert.strictEqual(S.summaryLine({ working: 3, onBreak: 1 }), '3 working now · 1 on break');
  assert.strictEqual(S.summaryLine({ working: 2, onBreak: 0 }), '2 working now');
});

test('the Today list shows the taps recorded so far', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40'), ev('break_end', '13:10')];
  assert.deepStrictEqual(S.todayList(evs).map((r) => [r.label, r.text]),
    [['In', '8:31 am'], ['Break start', '12:40 pm'], ['Break end', '1:10 pm']]);
});

test('the Today list of a no-break shift says "No break"', () => {
  const [noBreak, out] = S.noBreakPair('E001', nz(9, '12:52'), 'u1', 'u2');
  const evs = S.merge([], [S.makeEvent('E001', 'in', nz(9, '08:31'), 'u0'), noBreak, out]);
  assert.deepStrictEqual(S.todayList(evs).map((r) => [r.label, r.text]),
    [['In', '8:31 am'], ['Break', 'No break'], ['Out', '12:52 pm']]);
});

// ------------------------------------------------------------------ My day panel
test('the four Today steps: done so far, next, and not yet', () => {
  const evs = [ev('in', '08:31'), ev('break_start', '12:40')];
  assert.deepStrictEqual(S.todaySteps(evs).map((s) => [s.n, s.label, s.time, s.state]), [
    ['1', 'In', '8:31 am', 'done'],
    ['2', 'Break start', '12:40 pm', 'done'],
    ['3', 'Break end', 'Next', 'next'],
    ['4', 'Out', '—', 'later'],
  ]);
});

test('Today steps before anything is tapped', () => {
  assert.deepStrictEqual(S.todaySteps([]).map((s) => [s.time, s.state]),
    [['Next', 'next'], ['—', 'later'], ['—', 'later'], ['—', 'later']]);
});

test('Today steps of a no-break shift say "No break" for both break rows', () => {
  const evs = [ev('in', '08:31'), ev('no_break', '12:51:59.999'), ev('out', '12:52')];
  assert.deepStrictEqual(S.todaySteps(evs).map((s) => [s.label, s.time, s.state]), [
    ['In', '8:31 am', 'done'],
    ['Break start', 'No break', 'no_break'],
    ['Break end', 'No break', 'no_break'],
    ['Out', '12:52 pm', 'done'],
  ]);
});

test('Today steps restart on a second shift the same day', () => {
  const evs = [ev('in', '08:00'), ev('out', '10:00'), ev('in', '13:00')];
  assert.deepStrictEqual(S.todaySteps(evs).map((s) => [s.time, s.state]),
    [['1:00 pm', 'done'], ['Next', 'next'], ['—', 'later'], ['—', 'later']]);
});

test('the main button words and hint for each action', () => {
  assert.deepStrictEqual(S.mainButton('in'), { action: 'in', label: 'In', hint: 'Tap when you start work' });
  assert.strictEqual(S.mainButton('break_start').label, 'Start break');
  assert.strictEqual(S.mainButton('break_start').hint, 'Tap when you leave for your meal break');
  assert.strictEqual(S.mainButton('break_end').label, 'End break');
  assert.strictEqual(S.mainButton('out').label, 'Out');
});

test('the 2-second confirmation wording', () => {
  assert.strictEqual(S.confirmText('break_start', nz(9, '12:40')), 'Break started 12:40 pm');
  assert.strictEqual(S.confirmText('in', nz(9, '08:31')), 'Clocked in 8:31 am');
  assert.strictEqual(S.confirmText('break_end', nz(9, '13:10')), 'Break ended 1:10 pm');
  assert.strictEqual(S.confirmText('out', nz(9, '17:02')), 'Clocked out 5:02 pm');
});

// ------------------------------------------------------------------ manager checks
test('only the Apps Script web app link is accepted', () => {
  assert.ok(S.looksLikeWebAppUrl('https://script.google.com/macros/s/AKfycbx_9-Zq/exec'));
  assert.ok(S.looksLikeWebAppUrl('  https://script.google.com/macros/s/AKfycbx/exec  '), 'trims');
  assert.ok(!S.looksLikeWebAppUrl('https://script.google.com/macros/s/AKfycbx/dev'), '/dev is not /exec');
  assert.ok(!S.looksLikeWebAppUrl('http://script.google.com/macros/s/AKfycbx/exec'), 'must be https');
  assert.ok(!S.looksLikeWebAppUrl('https://docs.google.com/spreadsheets/d/abc/edit'), 'the Sheet link');
  assert.ok(!S.looksLikeWebAppUrl('https://script.google.com/macros/s//exec'), 'no id');
  assert.ok(!S.looksLikeWebAppUrl(''));
  assert.ok(!S.looksLikeWebAppUrl(null));
});

test('the pairing key is exactly 8 digits', () => {
  assert.ok(S.looksLikePairingKey('12345678'));
  assert.ok(S.looksLikePairingKey(' 12345678 '));
  assert.ok(!S.looksLikePairingKey('1234567'));
  assert.ok(!S.looksLikePairingKey('123456789'));
  assert.ok(!S.looksLikePairingKey('1234567a'));
  assert.ok(!S.looksLikePairingKey(''));
});

test('clock drift is measured from the middle of the request, so a slow reply is not drift', () => {
  const serverTime = '2026-12-09T12:00:00.000Z';
  const at = Date.parse(serverTime);
  // a 4-second round trip on a correct clock: the middle matches the server exactly
  assert.strictEqual(S.clockDrift(serverTime, at - 2000, at + 2000), 0);
  // tablet five minutes ahead
  assert.strictEqual(S.clockDrift(serverTime, at + 300000, at + 300000), 300000);
  assert.strictEqual(S.clockDrift(serverTime, at - 300000, at - 300000), -300000);
});

test('drift is only worth a warning past two minutes', () => {
  assert.strictEqual(S.driftIsBad(0), false);
  assert.strictEqual(S.driftIsBad(119000), false);
  assert.strictEqual(S.driftIsBad(120000), false);
  assert.strictEqual(S.driftIsBad(121000), true);
  assert.strictEqual(S.driftIsBad(-121000), true, 'behind counts too');
  assert.strictEqual(S.driftIsBad(null), false);
  assert.strictEqual(S.driftIsBad(undefined), false);
  assert.strictEqual(S.clockDrift('not a time', 1, 2), null);
});

test('an earlier day that was never clocked out is listed; today and finished days are not', () => {
  const evs = [
    ev('in', '09:00', { emp: 'E001', day: 7 }),                                    // never out
    ev('in', '09:00', { emp: 'E002', day: 7 }), ev('out', '17:00', { emp: 'E002', day: 7 }),
    ev('in', '08:31', { emp: 'E003', day: 9 }),                                    // today, still working
  ];
  assert.deepStrictEqual(S.openShiftsBefore(evs, nz(9, '12:00')),
    [{ emp_id: 'E001', date: '2026-12-07' }]);
});

test('a shift left open with a break running also counts, and the list is oldest first', () => {
  const evs = [
    ev('in', '09:00', { emp: 'E002', day: 8 }), ev('break_start', '12:00', { emp: 'E002', day: 8 }),
    ev('in', '09:00', { emp: 'E001', day: 7 }),
  ];
  assert.deepStrictEqual(S.openShiftsBefore(evs, nz(9, '12:00')),
    [{ emp_id: 'E001', date: '2026-12-07' }, { emp_id: 'E002', date: '2026-12-08' }]);
});

test('a no-break shift from an earlier day with no Out is still an open shift', () => {
  const evs = [ev('in', '09:00', { emp: 'E001', day: 8 }), ev('no_break', '13:00', { emp: 'E001', day: 8 })];
  assert.deepStrictEqual(S.openShiftsBefore(evs, nz(9, '12:00')),
    [{ emp_id: 'E001', date: '2026-12-08' }]);
});

test('the tablet and the backend list the same open shifts from the same taps', () => {
  const evs = [
    ev('in', '08:00', { emp: 'E001', day: 7 }),                                    // never out
    ev('in', '09:00', { emp: 'E002', day: 7 }), ev('out', '17:00', { emp: 'E002', day: 7 }),
    ev('in', '08:30', { emp: 'E003', day: 8 }), ev('break_start', '12:00', { emp: 'E003', day: 8 }),
    ev('in', '08:31', { emp: 'E004', day: 9 }),                                    // today
  ];
  assert.deepStrictEqual(S.openShiftsBefore(evs, nz(9, '12:00')),
    SM.openShiftsBefore(evs, '2026-12-09', 14));
});

// ------------------------------------------------------------------ the Sheet's open shifts
test("the Sheet’s open shifts and the tablet’s own are one list, each shift once", () => {
  const server = [{ emp_id: 'E009', date: '2026-12-05' }, { emp_id: 'E001', date: '2026-12-07' }];
  const evs = [
    ev('in', '09:00', { emp: 'E001', day: 7 }),                   // the same shift, still in the outbox
    ev('in', '09:00', { emp: 'E002', day: 8 }),                   // only this tablet knows about this one
  ];
  assert.deepStrictEqual(S.mergeOpenShifts(server, evs, nz(9, '12:00')), [
    { emp_id: 'E009', date: '2026-12-05' },
    { emp_id: 'E001', date: '2026-12-07' },
    { emp_id: 'E002', date: '2026-12-08' },
  ]);
});

test("a shift the tablet can see is finished drops off the Sheet’s list", () => {
  const server = [{ emp_id: 'E001', date: '2026-12-07' }];
  // the Out is still waiting in the outbox, so the Sheet does not have it yet
  const evs = [ev('in', '09:00', { emp: 'E001', day: 7 }), ev('out', '17:00', { emp: 'E001', day: 7 })];
  assert.deepStrictEqual(S.mergeOpenShifts(server, evs, nz(9, '12:00')), []);
});

test('a second shift the same day that is still open survives a finished first one', () => {
  const server = [{ emp_id: 'E001', date: '2026-12-07' }];
  const evs = [ev('in', '08:00', { emp: 'E001', day: 7 }), ev('out', '11:00', { emp: 'E001', day: 7 }),
               ev('in', '15:00', { emp: 'E001', day: 7 })];
  assert.deepStrictEqual(S.mergeOpenShifts(server, evs, nz(9, '12:00')),
    [{ emp_id: 'E001', date: '2026-12-07' }]);
});

test("with no list from the Sheet the notice is just this tablet’s records", () => {
  const evs = [ev('in', '09:00', { emp: 'E001', day: 7 })];
  assert.deepStrictEqual(S.mergeOpenShifts(null, evs, nz(9, '12:00')),
    S.openShiftsBefore(evs, nz(9, '12:00')));
  assert.deepStrictEqual(S.mergeOpenShifts([], [], nz(9, '12:00')), []);
  assert.deepStrictEqual(S.mergeOpenShifts([{ emp_id: '', date: '' }], [], nz(9, '12:00')), []);
});

test('a shop day reads as a date with no time-zone guessing', () => {
  assert.strictEqual(S.fmtDayKey('2026-12-23'), 'Wednesday 23 December');
  assert.strictEqual(S.fmtDayKey('2026-01-01'), 'Thursday 1 January');
});

test('how long ago, in words', () => {
  const now = nz(9, '12:00');
  const ago = (min) => S.fmtAgo(new Date(now.getTime() - min * 60000), now);
  assert.strictEqual(ago(0), 'just now');
  assert.strictEqual(ago(4), '4 m ago');
  assert.strictEqual(ago(130), '2 h 10 m ago');
  assert.strictEqual(S.fmtAgo(null, now), '');
});

// ------------------------------------------------------------------ formatting (mock-up wording)
test('times, durations, dates and initials match the mock-ups', () => {
  assert.strictEqual(S.fmtTime(nz(9, '07:58')), '7:58 am');
  assert.strictEqual(S.fmtTime(nz(9, '12:52')), '12:52 pm');
  assert.strictEqual(S.fmtTime(nz(9, '00:05')), '12:05 am');
  assert.strictEqual(S.fmtTime(nz(9, '13:10')), '1:10 pm');
  assert.strictEqual(S.fmtDuration(0), '0 m');
  assert.strictEqual(S.fmtDuration(59), '59 m');
  assert.strictEqual(S.fmtDuration(120), '2 h 0 m');
  assert.strictEqual(S.fmtDate(nz(9, '12:52')), 'Wednesday 9 December');
  assert.strictEqual(S.initials('Priya Shah'), 'PS');
  assert.strictEqual(S.initials('Aroha'), 'A');
  assert.strictEqual(S.firstName('Ben Carter'), 'Ben');
});

test('times are shown in shop time even if the tablet time zone is wrong', () => {
  // 8:31 am NZDT, written as UTC: the tablet must still say 8:31 am
  assert.strictEqual(S.fmtTime(new Date('2026-12-08T19:31:00.000Z')), '8:31 am');
});

// ------------------------------------------------------------------ agreement with backend/Logic.gs
// The tablet's buttons and the weekly report must read the same taps the same way.
const SCENARIOS = {
  'a normal shift': ['in 08:31', 'break_start 12:40', 'break_end 13:10', 'out 17:02'],
  'a confirmed no-break shift': ['in 08:31', 'no_break 12:51:59.999', 'out 12:52'],
  'no_break arriving after Out at the same moment': ['in 08:31', 'out 12:52', 'no_break 12:52'],
  'a double-tapped In': ['in 08:31', 'in 08:31:30', 'break_start 12:40', 'out 17:02'],
  'a double-tapped Out': ['in 08:31', 'out 17:02', 'out 17:02:30'],
  'a second Break start right after Break end': ['in 08:31', 'break_start 12:40', 'break_end 12:41',
                                                 'break_start 12:41:30'],
  'a genuine second shift the same day': ['in 08:00', 'out 10:00', 'in 13:00', 'out 14:30'],
  'a break with no In': ['break_start 12:40', 'break_end 13:10', 'out 17:02'],
  'forgot to clock out': ['in 08:31', 'break_start 12:40', 'break_end 13:10'],
  'taps that arrived out of order': ['out 17:02', 'in 08:31', 'break_end 13:10', 'break_start 12:40'],
  'an open shift closed by the next day': ['in 08:31@8', 'in 09:00@9', 'out 17:00@9'],
};

const parse = (spec) => {
  const [action, rest] = spec.split(' ');
  const [hms, day] = rest.split('@');
  return ev(action, hms, { day: day ? Number(day) : 9 });
};

const summarise = (s) => ({
  date: s.date,
  in: s.in ? s.in.time.toISOString() : null,
  break_start: s.break_start ? s.break_start.time.toISOString() : null,
  break_end: s.break_end ? s.break_end.time.toISOString() : null,
  out: s.out ? s.out.time.toISOString() : null,
  noBreak: s.noBreak,
  extra: s.extra.length,
});

for (const [name, spec] of Object.entries(SCENARIOS)) {
  test(`tablet and backend agree on the shifts: ${name}`, () => {
    const events = spec.map(parse);
    const mine = S.shiftsOf(events).map(summarise);
    const theirs = SM.buildShifts(events.map((e) => ({ ...e }))).map(summarise);
    assert.deepStrictEqual(mine, theirs);
  });
}

test('tablet and backend agree once every scenario is replayed twice (duplicate sync)', () => {
  for (const spec of Object.values(SCENARIOS)) {
    const events = spec.map(parse);
    const twice = events.concat(events.map((e) => ({ ...e, event_id: e.event_id })));
    const mine = S.shiftsOf(twice).map(summarise);
    const theirs = SM.buildShifts(twice.map((e) => ({ ...e }))).map(summarise);
    assert.deepStrictEqual(mine, theirs);
  }
});

test('the open shift the buttons use is the last shift the backend would build', () => {
  const events = ['in 08:31', 'break_start 12:40'].map(parse);
  const theirs = SM.buildShifts(events.map((e) => ({ ...e })));
  const mine = S.shiftsOf(events);
  assert.strictEqual(mine.length, theirs.length);
  assert.strictEqual(S.openShiftOf(mine).break_start.event_id, theirs[theirs.length - 1].break_start.event_id);
});

// The whole-minute payroll rule is two copies as well — SM.floorMinute in backend/Logic.gs and
// SMState.floorMinute here — because the backend file is not shipped to the tablet. If they ever
// disagreed, the tablet would show one number of hours and the report would pay another.
test('tablet and backend drop the seconds the same way', () => {
  ['14:27:23', '14:27:00', '14:27:59.999', '00:00:30', '23:59:59.999', '12:30:45', '09:00:00.001']
    .forEach((hms) => {
      const t = nz(9, hms);
      assert.strictEqual(S.floorMinute(t).toISOString(), SM.floorMinute(t).toISOString(), hms);
      assert.strictEqual(S.floorMinute(t).getUTCSeconds(), 0, hms);
      assert.strictEqual(S.floorMinute(t).getUTCMilliseconds(), 0, hms);
    });
  // and both hand anything that is not a time straight back, so 'No entry' passes through
  [null, undefined, 'No entry', new Date(NaN)].forEach((x) => {
    assert.strictEqual(S.floorMinute(x), x, String(x));
    assert.strictEqual(SM.floorMinute(x), x, String(x));
  });
});

// The Sheet refuses a web app link with SM.looksLikeWebAppUrl before it health-checks it, and
// the tablet refuses one with its own copy of the rule. Two copies, so they are checked against
// each other here: a link the owner can save must be a link the tablet will accept.
test('tablet and backend agree on what a web app link looks like', () => {
  const urls = [
    'https://script.google.com/macros/s/AKfycbx-9_Qz0123456789abcdefGHIJKLMNOP/exec',
    '  https://script.google.com/macros/s/AKfycbx123/exec  ',
    'https://script.google.com/macros/s/AKfycbx123/dev',
    'https://script.google.com/macros/s/AKfycbx123/exec/',
    'https://script.google.com/macros/s/AKfycbx123/exec?key=12345678',
    'https://script.google.com/macros/s//exec',
    'http://script.google.com/macros/s/AKfycbx123/exec',
    'https://docs.google.com/spreadsheets/d/AKfycbx123/edit',
    'https://script.googleusercontent.com/macros/echo?user_content_key=abc',
    'AKfycbx123', '', '   ', null, undefined,
  ];
  urls.forEach((u) => assert.strictEqual(S.looksLikeWebAppUrl(u), SM.looksLikeWebAppUrl(u), String(u)));
});

// ================================================================= M6-0: PIN lengths
// The keypad submits on the last digit, so it has to know how many digits this person has
// (docs/M6-PLAN.md §4.3). bootstrap says so per employee; these are the fallbacks.
test('the keypad length comes from the employee, not from a guess', () => {
  assert.strictEqual(S.pinLengthOf({ id: 'E002', pinLength: 4 }, {}), 4);
  assert.strictEqual(S.pinLengthOf({ id: 'E001', manager: true, pinLength: 6 }, {}), 6);
  // a manager who still has a 4-digit PIN from before M6 keeps typing four
  assert.strictEqual(S.pinLengthOf({ id: 'E001', manager: true, pinLength: 4 }, {}), 4);
});

test('a cached staff list from an older deployment has no pinLength, and reads as four', () => {
  assert.strictEqual(S.pinLengthOf({ id: 'E002' }, null), 4);
  assert.strictEqual(S.pinLengthOf({ id: 'E001', manager: true }, null), 4,
    'which is what that deployment issued');
  // unless the Sheet says 4-digit manager PINs are no longer accepted
  assert.strictEqual(S.pinLengthOf({ id: 'E001', manager: true },
    { managerPinStrict: true, managerPinLength: 6 }), 6);
  assert.strictEqual(S.pinLengthOf(null, null), 4, 'and nothing at all is still a keypad');
});

test('a nonsense pinLength is ignored rather than drawn', () => {
  assert.strictEqual(S.pinLengthOf({ pinLength: 0 }, {}), 4);
  assert.strictEqual(S.pinLengthOf({ pinLength: 8 }, {}), 4);
  assert.strictEqual(S.pinLengthOf({ pinLength: 'six' }, {}), 4);
});

test('the app nags a manager who is still on four digits, and nobody else', () => {
  assert.strictEqual(S.pinNeedsUpgrade({ manager: true, pinLength: 4, pinNeedsUpgrade: true }), true);
  assert.strictEqual(S.pinNeedsUpgrade({ manager: true, pinLength: 4 }), true, 'an older reply');
  assert.strictEqual(S.pinNeedsUpgrade({ manager: true, pinLength: 6 }), false);
  assert.strictEqual(S.pinNeedsUpgrade({ manager: false, pinLength: 4 }), false, 'staff are meant to have 4');
  assert.strictEqual(S.pinNeedsUpgrade(null), false);
});

test('the tablet and the Sheet agree on what length each person types', () => {
  // SM.pinShape decides it in the Sheet; SMState.pinLengthOf reads what it sent. Same answer,
  // or the keypad would submit on the wrong digit.
  [
    { pin: '1234', manager: false },
    { pin: '0420', manager: true },
    { pin: '481902', manager: true },
  ].forEach((emp) => {
    [false, true].forEach((strict) => {
      const shape = SM.pinShape(emp, strict);
      const sent = { manager: emp.manager, pinLength: shape.length, pinNeedsUpgrade: shape.needsUpgrade };
      assert.strictEqual(S.pinLengthOf(sent, { managerPinStrict: strict, managerPinLength: 6 }),
        shape.length, `${emp.pin} strict=${strict}`);
      assert.strictEqual(S.pinNeedsUpgrade(sent), shape.needsUpgrade, `${emp.pin} strict=${strict}`);
    });
  });
});

// ================================================================= M6a: the trial, on the tablet
// docs/M6-PLAN.md §3.4a. The tablet locks itself from the cached end date, with one exception: if
// it cannot reach the Sheet it keeps working for 48 hours past it, because the thing that would
// unlock it (an extended trial) is on the other side of the broken network.

const ENDS_AT = '2027-01-29T10:59:59.999Z';          // 23:59:59.999 on 29 Jan, Auckland
const END = Date.parse(ENDS_AT);
const TRIAL = { endDate: '2027-01-29', endsAt: ENDS_AT, daysLeft: -1,
                contact: { name: 'ShiftMate', email: 'a@b.c', phone: '021 555 0100' } };
const HOUR = 36e5;

test('inside the trial nothing is locked and nothing is in grace', () => {
  const st = S.trialState({ endDate: '2027-01-29', endsAt: ENDS_AT, daysLeft: 12 }, END - 12 * 24 * HOUR, END);
  assert.strictEqual(st.locked, false);
  assert.strictEqual(st.inGrace, false);
  assert.strictEqual(st.daysLeft, 12);
  assert.strictEqual(st.lastWeek, false);
  assert.strictEqual(st.endsAt.toISOString(), ENDS_AT);
});

test('grace case 3: a tablet in contact gets NO grace - it locks at the end date', () => {
  // the Sheet has just told it the truth, so there is nothing to protect it from
  const st = S.trialState(TRIAL, END + 60 * 1000, END - 60 * 1000);
  assert.strictEqual(st.locked, true);
  assert.strictEqual(st.inGrace, false);
  assert.strictEqual(st.msOfGraceLeft, 0);
});

test('grace case 1+2: out of touch, it keeps working for 48 hours past the end date', () => {
  // last heard from the Sheet five hours ago, one minute past the end of the trial
  const st = S.trialState(TRIAL, END + 60 * 1000, END - 5 * HOUR);
  assert.strictEqual(st.locked, false, 'the shop can still clock in');
  assert.strictEqual(st.inGrace, true);
  assert.strictEqual(st.graceUntil.toISOString(), new Date(END + 48 * HOUR).toISOString());
  assert.ok(Math.abs(st.msOfGraceLeft - (48 * HOUR - 60 * 1000)) < 2);
});

test('grace case 4: the window runs from the end date, so staying offline cannot stretch it', () => {
  // 50 hours past the end and never in touch: locked, whatever the last contact was
  assert.strictEqual(S.trialState(TRIAL, END + 50 * HOUR, null).locked, true);
  assert.strictEqual(S.trialState(TRIAL, END + 50 * HOUR, END - 40 * HOUR).locked, true);
  // and the boundary itself
  assert.strictEqual(S.trialState(TRIAL, END + 48 * HOUR - 1, null).inGrace, true);
  assert.strictEqual(S.trialState(TRIAL, END + 48 * HOUR, null).inGrace, false, '48 hours exactly');
  assert.strictEqual(S.trialState(TRIAL, END + 48 * HOUR, null).locked, true);
});

test('one missed heartbeat is not "out of touch"; two in a row is', () => {
  // the Sheet hears from an idle tablet every 5 minutes, so the line is drawn at two periods
  assert.strictEqual(S.CONTACT_STALE_MS, 10 * 60 * 1000);
  const at = END + 60 * 1000;
  assert.strictEqual(S.trialState(TRIAL, at, at - 9 * 60 * 1000).locked, true, 'still in contact');
  assert.strictEqual(S.trialState(TRIAL, at, at - 11 * 60 * 1000).inGrace, true, 'out of touch');
  // a tablet that has never synced at all is out of touch by definition
  assert.strictEqual(S.trialState(TRIAL, at, null).inGrace, true);
});

test('a licensed shop, or an older deployment, can never lock a tablet', () => {
  const far = Date.parse('2030-01-01T00:00:00Z');
  [null, undefined, {}, { endDate: null }, { endDate: '2027-01-29' },
   { endDate: '2027-01-29', endsAt: null }, { endDate: '2027-01-29', endsAt: 'soon' }]
    .forEach((trial) => {
      const st = S.trialState(trial, far, null);
      assert.strictEqual(st.locked, false, JSON.stringify(trial));
      assert.strictEqual(st.inGrace, false, JSON.stringify(trial));
      assert.strictEqual(st.endsAt, null, JSON.stringify(trial));
    });
});

test('the contact comes through untouched, for the lock screen to show', () => {
  const st = S.trialState(TRIAL, END + HOUR, null);
  assert.deepStrictEqual(st.contact, TRIAL.contact);
  // even while the trial is still running, so the manager notice can name it
  assert.deepStrictEqual(S.trialState(TRIAL, END - HOUR, null).contact, TRIAL.contact);
});

test('the tablet and the Sheet agree about being locked', () => {
  // SM decides it in the Sheet; SMState decides it on the tablet from what SM sent. They must not
  // differ by a day, in either direction - so feed both the same moments, with the tablet in
  // contact (no grace, which is the case where the two rules have to give the same answer).
  ['2027-01-29', '2027-06-30', '2027-04-04', '2027-09-26'].forEach((endDate) => {
    const server = SM.trialStatus(endDate, nz(1, '12:00'));
    const endsAt = server.endsAt.getTime();
    [-2 * HOUR, -1000, 0, 1, 1000, 2 * HOUR, 26 * HOUR].forEach((offset) => {
      const at = endsAt + offset;
      const sheet = SM.trialStatus(endDate, new Date(at));
      const tablet = S.trialState({ endDate: endDate, endsAt: server.endsAt.toISOString(),
                                    daysLeft: sheet.daysLeft }, at, at);
      assert.strictEqual(tablet.locked, sheet.locked, `${endDate} at ${offset} ms`);
      assert.strictEqual(tablet.lastWeek, sheet.lastWeek, `${endDate} at ${offset} ms`);
      assert.strictEqual(tablet.endsAt.getTime(), endsAt, `${endDate} endsAt`);
    });
  });
});

test('the countdown reads the way a manager would say it', () => {
  assert.strictEqual(S.trialDaysLabel({ daysLeft: 12 }), '12 days left');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: 2 }), '2 days left');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: 1 }), '1 day left');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: 0 }), 'the last day');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: -1 }), 'ended yesterday');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: -4 }), 'ended 4 days ago');
  assert.strictEqual(S.trialDaysLabel({ daysLeft: null }), '');
  assert.strictEqual(S.trialDaysLabel(null), '');
  assert.strictEqual(S.trialEndLabel({ endDate: '2027-01-29' }), 'Friday 29 January');
  assert.strictEqual(S.trialEndLabel({}), '');
});

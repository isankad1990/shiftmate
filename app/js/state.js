/**
 * ShiftMate — pure tablet state (no DOM, no network, no IndexedDB).
 *
 * Works on plain values only, so the same file runs in Chrome and in Node for the
 * automated tests (same pattern as backend/Logic.gs). Time-zone work is injected:
 * call SMState.setLocalParts(fn), where fn(date) returns
 * { date: 'YYYY-MM-DD', dow: 1..7 (Mon=1), hh: 0..23, mm: 0..59 } in shop-local time.
 * Without an injected fn it formats in Pacific/Auckland, exactly like the backend,
 * so a mis-set tablet time zone cannot change which day a tap belongs to.
 */
'use strict';
var SMState = (function () {
  var ACTIONS = ['in', 'break_start', 'break_end', 'no_break', 'out'];
  var DUP_MS = 2 * 60 * 1000;          // must stay equal to DUP_MS in backend/Logic.gs
  var CATCH_UP_MS = 2 * 60 * 1000;     // how long a waiting entry may sit before we mention it
  var DRIFT_MS = 2 * 60 * 1000;        // tablet clock vs serverTime: more than this is worth a warning
  var GRACE_MS = 48 * 60 * 60 * 1000;  // how long a tablet out of touch keeps working past the trial
  var CONTACT_STALE_MS = 10 * 60 * 1000;   // two heartbeat periods: below this the Sheet has heard from us
  var MIN_MS = 60 * 1000;              // the payroll rule: seconds are dropped before any sum
  var TZ = 'Pacific/Auckland';
  var LABEL = { in: 'In', break_start: 'Break start', break_end: 'Break end', out: 'Out' };
  var DOW_NAME = [null, 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];
  var DOW = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

  // ------------------------------------------------------------------ shop-local time
  var localParts = null;
  function setLocalParts(fn) { localParts = fn; }

  function makeLocalParts() {
    var fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    return function (d) {
      var p = {};
      fmt.formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
      return { date: p.year + '-' + p.month + '-' + p.day, dow: DOW[p.weekday], hh: +p.hour, mm: +p.minute };
    };
  }
  function parts(d) {
    if (!localParts) localParts = makeLocalParts();
    return localParts(d);
  }
  function day(d) { return parts(d).date; }

  // ------------------------------------------------------------------ small helpers
  function isDate(x) { return Object.prototype.toString.call(x) === '[object Date]' && !isNaN(x); }

  /**
   * A tap time with the seconds dropped — the same payroll rule the weekly report uses
   * (docs/DECISIONS.md "Whole minutes"), mirrored from SM.floorMinute in backend/Logic.gs so
   * the tablet can never show hours the report disagrees with. The times on screen are already
   * to the minute (fmtTime reads the minute field), so this is for the arithmetic:
   * workedMinutes counts between floored times, exactly as a person would read them off.
   * tests/state.test.js runs both copies over the same times and asserts they agree.
   */
  function floorMinute(t) {
    if (!isDate(t)) return t;
    return new Date(Math.floor(t.getTime() / MIN_MS) * MIN_MS);
  }

  /** Nothing is not a time: new Date(null) would quietly be 1 January 1970. */
  function toDate(v) {
    if (isDate(v)) return v;
    if (v === null || v === undefined || v === '') return new Date(NaN);
    return new Date(v);
  }

  /** Sorted by time; ties (only possible after a manager edit) fall back to action order. */
  function cmp(a, b) {
    if (a.time - b.time) return a.time - b.time;
    var ai = ACTIONS.indexOf(a.action), bi = ACTIONS.indexOf(b.action);
    if (ai !== bi) return ai - bi;
    return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
  }

  // ------------------------------------------------------------------ merge
  /**
   * The server's `today` (field `time`) plus the local outbox (field `tablet_time`),
   * as one sorted list of { event_id, emp_id, action, time: Date }.
   * The same event_id in both is kept once — the server's copy wins.
   */
  function merge(serverToday, outbox) {
    var seen = {}, out = [];
    var push = function (ev) {
      if (!ev || !ev.event_id || seen[ev.event_id]) return;
      if (ACTIONS.indexOf(ev.action) < 0) return;
      var t = toDate(ev.time !== undefined && ev.time !== null ? ev.time : ev.tablet_time);
      if (!isDate(t)) return;
      seen[ev.event_id] = true;
      out.push({ event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action, time: t });
    };
    (serverToday || []).forEach(push);
    (outbox || []).forEach(push);
    return out.sort(cmp);
  }

  /**
   * Keep only the events on `now`'s shop-local day. DISPLAY ONLY — an unsent event from
   * an earlier day must still be sent, so sync.js always reads the whole outbox from db.js.
   */
  function todayOnly(events, now) {
    var d = day(toDate(now));
    return events.filter(function (ev) { return day(ev.time) === d; });
  }

  function forEmployee(events, empId) {
    return events.filter(function (ev) { return ev.emp_id === empId; });
  }

  // ------------------------------------------------------------------ shifts
  /**
   * Mirror of SM.buildShifts in backend/Logic.gs, narrowed to one employee and to what
   * the tablet needs (no manager edits or notes). The tablet and the weekly report must
   * read the same taps the same way, including the 2-minute double-tap rule, so
   * tests/state.test.js feeds identical events to both and asserts they agree.
   * Keep the two in step: change one, change the other.
   */
  function shiftsOf(events) {
    var evs = events.filter(function (ev) {
      return ACTIONS.indexOf(ev.action) >= 0 && isDate(ev.time);
    }).sort(cmp);

    var shifts = [], cur = null, last = null;
    var close = function () { if (cur) { shifts.push(cur); last = cur; } cur = null; };
    var isRepeat = function (s, ev) { return !!(s && s[ev.action] && Math.abs(ev.time - s[ev.action].time) < DUP_MS); };
    var open = function (ev) {
      cur = { date: day(ev.time), emp_id: ev.emp_id, in: null, break_start: null, break_end: null,
              out: null, noBreak: false, extra: [] };
    };

    evs.forEach(function (ev) {
      if (cur && day(ev.time) !== cur.date) close();
      if (isRepeat(cur, ev)) { cur.extra.push(ev); return; }
      if (!cur && isRepeat(last, ev) && day(ev.time) === last.date) { last.extra.push(ev); return; }
      if (ev.action === 'no_break' && cur && cur.noBreak) return;
      // "no break" landing just after that shift's Out (same moment, or a late sync) belongs to it
      if (ev.action === 'no_break' && !cur && last && day(ev.time) === last.date && last.out &&
          Math.abs(ev.time - last.out.time) < DUP_MS) { last.noBreak = true; return; }
      if (ev.action === 'in') { close(); open(ev); }
      if (!cur) open(ev);
      if (ev.action === 'no_break') { cur.noBreak = true; }
      else if (cur[ev.action]) { cur.extra.push(ev); }
      else { cur[ev.action] = ev; }
      if (ev.action === 'out') close();
    });
    close();
    return shifts;
  }

  /** The shift still running (the last one, if it has no Out), else null. */
  function openShiftOf(shifts) {
    var s = shifts[shifts.length - 1];
    return s && !s.out ? s : null;
  }

  /** When the shift began: the In tap, or the earliest tap it has if In is missing. */
  function shiftStart(s) {
    if (s.in) return s.in.time;
    var t = null;
    ['break_start', 'break_end', 'out'].forEach(function (k) {
      if (s[k] && (!t || s[k].time < t)) t = s[k].time;
    });
    return t;
  }

  // ------------------------------------------------------------------ next action
  /**
   * The main and secondary buttons for one employee, from that employee's events today.
   * Decided from the open shift's actions, not just the last tap, so a double tap or a
   * manager-deleted row cannot offer the wrong button (docs/API.md table).
   */
  function nextAction(events) {
    var open = openShiftOf(shiftsOf(events));
    if (!open) return { main: 'in', secondary: null };                       // nothing yet, or clocked out
    if (open.break_start && !open.break_end) return { main: 'break_end', secondary: null };
    if (open.break_end || open.noBreak) return { main: 'out', secondary: null };
    return { main: 'break_start', secondary: 'no_break' };                   // clocked in, break not started
  }

  // ------------------------------------------------------------------ status
  /** state is 'not_in', 'working', 'on_break' or 'finished'. */
  function statusOf(events) {
    var shifts = shiftsOf(events);
    if (!shifts.length) return { state: 'not_in', since: null, inAt: null };
    var s = shifts[shifts.length - 1];
    var inAt = shiftStart(s);
    if (s.out) return { state: 'finished', since: s.out.time, inAt: inAt };
    if (s.break_start && !s.break_end) return { state: 'on_break', since: s.break_start.time, inAt: inAt };
    return { state: 'working', since: inAt, inAt: inAt };
  }

  /** The Home tile status line, worded as in docs/design/S1Home.dc.html. */
  function statusLine(st) {
    if (st.state === 'working') return 'Working · in ' + fmtTime(st.inAt);
    if (st.state === 'on_break') return 'On break · since ' + fmtTime(st.since);
    if (st.state === 'finished') return 'Finished · out ' + fmtTime(st.since);
    return 'Not in yet';
  }

  /**
   * Minutes worked so far today, over every shift. A break in progress stops the clock.
   *
   * Every time here is floored to the minute first — the taps and the clock it is measured
   * against — so "4 h 21 m so far today" is what a person gets by subtracting the times the
   * tablet is showing, and a finished shift adds up to exactly what the weekly report pays.
   */
  function workedMinutes(events, now) {
    var n = floorMinute(toDate(now)), total = 0;
    shiftsOf(events).forEach(function (s) {
      var start = floorMinute(shiftStart(s));
      if (!start) return;
      var end = s.out ? floorMinute(s.out.time) : n;
      if (end <= start) return;
      var brk = 0;
      if (s.break_start) {
        var bEnd = s.break_end ? floorMinute(s.break_end.time) : end;
        brk = Math.max(0, Math.min(bEnd, end) - floorMinute(s.break_start.time));
      }
      total += Math.max(0, (end - start) - brk);
    });
    return Math.floor(total / MIN_MS);
  }

  /**
   * While the tablet is online, a waiting entry is normal for a moment — a tap is saved
   * locally first and the sync follows. Only once the oldest has been stuck for more than
   * CATCH_UP_MS is it worth telling anyone, otherwise the banner flickers on every tap.
   * Offline is different: there the banner shows straight away.
   */
  function waitingIsStale(oldest, now) {
    if (!oldest) return false;
    var since = toDate(oldest);
    if (!isDate(since)) return false;
    return (toDate(now).getTime() - since.getTime()) > CATCH_UP_MS;
  }

  // ------------------------------------------------------------------ manager checks
  /**
   * The web app link from ShiftMate › Show tablet connection details. Checked before the
   * tablet tries it, so a pasted Sheet link or a /dev link is caught with a plain message
   * instead of a confusing network error.
   */
  function looksLikeWebAppUrl(url) {
    return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(String(url || '').trim());
  }

  function looksLikePairingKey(key) { return /^\d{8}$/.test(String(key || '').trim()); }

  /**
   * How many digits this person's PIN has, so the keypad submits on the right one.
   *
   * `bootstrap` reports it per employee (`pinLength`), because a manager uses 6 digits and staff 4,
   * and a manager who still has a PIN from before M6 has 4 until the ShiftMate admin resets it.
   * The fallbacks are for a cached staff list from an older deployment, which has no pinLength:
   * then a manager is assumed to be on the old 4-digit PIN, which is what that deployment issued.
   */
  function pinLengthOf(emp, policy) {
    var n = Number(emp && emp.pinLength);
    if (n === 4 || n === 6) return n;
    if (emp && emp.manager && policy && policy.managerPinStrict) {
      return Number(policy.managerPinLength) || 6;
    }
    return 4;
  }

  // ------------------------------------------------------------------ the trial (M6a)
  /**
   * Where this device stands in the shop's trial, from the cached `trial` block and the tablet's
   * own clock - so it locks itself with no Wi-Fi, which is the point (docs/M6-PLAN.md §3.5).
   *
   * THE 48-HOUR OFFLINE GRACE (§3.4a). If the tablet cannot reach the Sheet, it keeps taking taps
   * for up to 48 hours past the cached end date. The failure that exists for: the trial is extended
   * in the Sheet, the shop's Wi-Fi is down, and the tablet locks on a date that is no longer true -
   * with the fix on the other side of the broken network. Two things make it safe to give away:
   *   - a tablet that IS in contact gets no grace at all. The Sheet has told it the truth.
   *   - the server stays authoritative. Taps made in the window are stamped after `endsAt`, so on
   *     reconnecting they are stored if the trial really was extended, and come back `deferred` if
   *     it was not. A shop that never pays gets no usable record out of the grace.
   * The window runs from `endsAt`, not from the last contact, so staying offline cannot stretch it.
   *
   * `endsAt` comes from the server; this never computes it from `endDate`, because the
   * date-to-instant arithmetic (daylight saving and all) lives in one place, `SM.shopInstant`.
   * No `trial`, no `endDate` or no `endsAt` all mean NO LIMIT - an older deployment, or a licensed
   * shop, can never lock a tablet by accident.
   */
  function trialState(trial, now, lastContactAt) {
    var out = { endDate: null, endsAt: null, daysLeft: null, locked: false, lastWeek: false,
                inGrace: false, graceUntil: null, msOfGraceLeft: 0,
                contact: (trial && trial.contact) || null };
    if (!trial || !trial.endDate || !trial.endsAt) return out;
    var endsAt = toDate(trial.endsAt);
    if (!isDate(endsAt)) return out;
    var t = toDate(now).getTime();
    out.endDate = trial.endDate;
    out.endsAt = endsAt;
    out.daysLeft = typeof trial.daysLeft === 'number' ? trial.daysLeft : null;
    out.lastWeek = out.daysLeft !== null && out.daysLeft <= 7;
    if (!isFinite(t) || t <= endsAt.getTime()) return out;      // the trial is still running

    var graceUntil = new Date(endsAt.getTime() + GRACE_MS);
    var since = toDate(lastContactAt);
    // one missed heartbeat is not "offline"; nothing for two of them in a row is
    var outOfTouch = !isDate(since) || (t - since.getTime()) > CONTACT_STALE_MS;
    out.graceUntil = graceUntil;
    out.inGrace = outOfTouch && t < graceUntil.getTime();
    out.msOfGraceLeft = out.inGrace ? graceUntil.getTime() - t : 0;
    out.locked = !out.inGrace;
    return out;
  }

  /** "2 days left", "the last day", "ended 3 days ago" - how a manager reads the countdown. */
  function trialDaysLabel(state) {
    if (!state || state.daysLeft === null || state.daysLeft === undefined) return '';
    var n = state.daysLeft;
    if (n > 1) return n + ' days left';
    if (n === 1) return '1 day left';
    if (n === 0) return 'the last day';
    return 'ended ' + (n === -1 ? 'yesterday' : (-n) + ' days ago');
  }

  /** "Friday 29 January" from the trial's shop-local end date. */
  function trialEndLabel(state) {
    return state && state.endDate ? fmtDayKey(state.endDate) : '';
  }

  /**
   * A manager still on a 4-digit PIN: the app nags until the ShiftMate admin sets a 6-digit one.
   *
   * The Sheet's own answer wins when it gave one — `SM.pinShape` says `false` once 4-digit manager
   * PINs stop being accepted at all, because then there is nothing left to nag about: that manager
   * cannot sign in until the admin resets the PIN. The length is only a fallback for a cached staff
   * list from a deployment that predates the field.
   */
  function pinNeedsUpgrade(emp) {
    if (!emp || !emp.manager) return false;
    if (typeof emp.pinNeedsUpgrade === 'boolean') return emp.pinNeedsUpgrade;
    return Number(emp.pinLength) === 4;
  }

  /**
   * How far the tablet clock is from the server's, in ms (positive = the tablet is ahead).
   * `serverTime` was true somewhere between the request going out and the answer arriving,
   * so it is compared with the middle of that window — otherwise a slow reply would look
   * like drift.
   */
  function clockDrift(serverTime, startedAt, finishedAt) {
    var server = toDate(serverTime);
    var middle = (Number(startedAt) + Number(finishedAt)) / 2;
    if (!isDate(server) || !isFinite(middle)) return null;
    return Math.round(middle - server.getTime());
  }

  function driftIsBad(drift) {
    return typeof drift === 'number' && isFinite(drift) && Math.abs(drift) > DRIFT_MS;
  }

  /** Every shift from a day before `now` that the tablet's own taps describe. */
  function earlierShifts(events, now) {
    var today = day(toDate(now));
    var byEmp = {}, out = [];
    (events || []).forEach(function (ev) { (byEmp[ev.emp_id] = byEmp[ev.emp_id] || []).push(ev); });
    Object.keys(byEmp).forEach(function (empId) {
      shiftsOf(byEmp[empId]).forEach(function (s) {
        if (s.date < today) out.push({ emp_id: empId, date: s.date, open: !s.out });
      });
    });
    return out;
  }

  function byDayThenEmp(a, b) {
    return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.emp_id < b.emp_id ? -1 : 1);
  }

  /**
   * Employees whose shift on an earlier day was never clocked out, from the taps the
   * tablet holds right now (its cached day plus anything still waiting to be sent).
   * Shown to the manager only — the staff screens hide earlier days so nobody is stuck.
   */
  function openShiftsBefore(events, now) {
    return earlierShifts(events, now).filter(function (s) { return s.open; })
      .map(function (s) { return { emp_id: s.emp_id, date: s.date }; })
      .sort(byDayThenEmp);
  }

  /**
   * The manager's "never clocked out" list: `bootstrap`'s openShifts — the server's own
   * reading of the last fortnight, which is the complete picture — plus anything this
   * tablet can still see is open, which covers taps that have not reached the Sheet yet.
   * Same shift from both sides is listed once.
   *
   * A shift the tablet knows is finished is dropped from the server's list: the server
   * answered before a manager's correction, or before the Out still sitting in the outbox
   * arrives. Only the server's entries are dropped that way — the tablet's own reading is
   * what decided they are closed.
   */
  function mergeOpenShifts(serverOpen, events, now) {
    var earlier = earlierShifts(events, now);
    var closed = {};
    earlier.forEach(function (s) { if (!s.open) closed[s.emp_id + '|' + s.date] = true; });

    var list = (serverOpen || []).filter(function (s) {
      return s && s.emp_id && s.date && !closed[s.emp_id + '|' + s.date];
    }).map(function (s) { return { emp_id: String(s.emp_id), date: String(s.date) }; });
    earlier.forEach(function (s) { if (s.open) list.push({ emp_id: s.emp_id, date: s.date }); });

    var seen = {}, out = [];
    list.forEach(function (s) {
      var k = s.emp_id + '|' + s.date;
      if (seen[k]) return;
      seen[k] = true;
      out.push(s);
    });
    return out.sort(byDayThenEmp);
  }

  /** "Wednesday 23 December" from a 'YYYY-MM-DD' shop day, with no time-zone guessing. */
  function fmtDayKey(key) {
    var bits = String(key).split('-');
    var at = new Date(Date.UTC(Number(bits[0]), Number(bits[1]) - 1, Number(bits[2]), 12));
    if (isNaN(at)) return String(key);
    return DOW_NAME[((at.getUTCDay() + 6) % 7) + 1] + ' ' + Number(bits[2]) + ' ' + MONTHS[Number(bits[1]) - 1];
  }

  /** "4 min ago", "2 h 10 m ago". */
  function fmtAgo(since, now) {
    var at = toDate(since);
    if (!isDate(at)) return '';
    var mins = Math.floor((toDate(now).getTime() - at.getTime()) / 60000);
    if (mins < 1) return 'just now';
    return fmtDuration(mins) + ' ago';
  }

  /** Counts behind "3 working now · 1 on break". */
  function summary(employees, events) {
    var working = 0, onBreak = 0;
    (employees || []).forEach(function (e) {
      var st = statusOf(forEmployee(events, e.id));
      if (st.state === 'working') working++;
      else if (st.state === 'on_break') onBreak++;
    });
    return { working: working, onBreak: onBreak };
  }

  function summaryLine(sum) {
    var line = sum.working + ' working now';
    if (sum.onBreak) line += ' · ' + sum.onBreak + ' on break';
    return line;
  }

  /**
   * The numbered "Today" panel on My day (docs/design/S1MyDay.dc.html): always the four
   * steps of the current shift, each 'done' (with its time), 'next' (the button's action),
   * 'no_break' or 'later'. Falls back to the finished shift once the staff member is out.
   */
  function todaySteps(events) {
    var shifts = shiftsOf(events);
    var cur = shifts.length ? shifts[shifts.length - 1] : null;
    var next = nextAction(events).main;
    var noBreak = !!(cur && cur.noBreak && !cur.break_start && !cur.break_end);
    return ['in', 'break_start', 'break_end', 'out'].map(function (action, i) {
      var step = { n: String(i + 1), action: action, label: LABEL[action], state: 'later', time: '—' };
      if (noBreak && (action === 'break_start' || action === 'break_end')) {
        step.state = 'no_break';
        step.time = 'No break';
      } else if (cur && cur[action]) {
        step.state = 'done';
        step.time = fmtTime(cur[action].time);
      } else if (action === next) {
        step.state = 'next';
        step.time = 'Next';
      }
      return step;
    });
  }

  /** The big button's words, and the one-line hint under them (docs/UI-SPEC.md §3). */
  function mainButton(action) {
    var text = { in: 'In', break_start: 'Start break', break_end: 'End break', out: 'Out' };
    var hint = {
      in: 'Tap when you start work',
      break_start: 'Tap when you leave for your meal break',
      break_end: 'Tap when you are back from your break',
      out: 'Tap when you finish work for the day',
    };
    return { action: action, label: text[action] || '', hint: hint[action] || '' };
  }

  /** The 2-second confirmation after a tap, e.g. "Break started 12:40 pm". */
  function confirmText(action, time) {
    var word = { in: 'Clocked in', break_start: 'Break started', break_end: 'Break ended', out: 'Clocked out' };
    return (word[action] || 'Saved') + ' ' + fmtTime(time);
  }

  /** The "Today" list on My day: the taps recorded so far, in order. */
  function todayList(events) {
    var rows = [];
    shiftsOf(events).forEach(function (s) {
      var noBreak = s.noBreak && !s.break_start && !s.break_end;
      if (s.in) rows.push({ action: 'in', label: LABEL.in, time: s.in.time, text: fmtTime(s.in.time) });
      if (noBreak) rows.push({ action: 'no_break', label: 'Break', time: null, text: 'No break' });
      else {
        if (s.break_start) rows.push({ action: 'break_start', label: LABEL.break_start, time: s.break_start.time, text: fmtTime(s.break_start.time) });
        if (s.break_end) rows.push({ action: 'break_end', label: LABEL.break_end, time: s.break_end.time, text: fmtTime(s.break_end.time) });
      }
      if (s.out) rows.push({ action: 'out', label: LABEL.out, time: s.out.time, text: fmtTime(s.out.time) });
    });
    return rows;
  }

  // ------------------------------------------------------------------ building events
  /** The wire shape a tap is saved and sent as (docs/API.md POST). */
  function makeEvent(empId, action, time, uuid) {
    return { event_id: uuid, emp_id: empId, action: action, tablet_time: toDate(time).toISOString() };
  }

  /** CLAUDE.md rule 5: no_break is stamped 1 ms before the matching out. */
  function noBreakPair(empId, time, uuidNoBreak, uuidOut) {
    var t = toDate(time).getTime();
    return [makeEvent(empId, 'no_break', new Date(t - 1), uuidNoBreak),
            makeEvent(empId, 'out', new Date(t), uuidOut)];
  }

  // ------------------------------------------------------------------ formatting
  function two(n) { return (n < 10 ? '0' : '') + n; }

  /** "7:58 am", in shop time — whole minutes, because `parts` reads the minute and the seconds
   *  are simply not in it (never rounded up; 7:58:59 is 7:58, as SM.floorMinute has it too). */
  function fmtTime(d) {
    if (!d) return '';
    var p = parts(toDate(d));
    var h = p.hh % 12;
    return (h === 0 ? 12 : h) + ':' + two(p.mm) + ' ' + (p.hh < 12 ? 'am' : 'pm');
  }

  /** "4 h 21 m". */
  function fmtDuration(min) {
    var m = Math.max(0, Math.floor(min));
    var h = Math.floor(m / 60);
    return h ? h + ' h ' + (m % 60) + ' m' : m + ' m';
  }

  /** "Wednesday 9 December". */
  function fmtDate(d) {
    var p = parts(toDate(d));
    var bits = p.date.split('-');
    return DOW_NAME[p.dow] + ' ' + Number(bits[2]) + ' ' + MONTHS[Number(bits[1]) - 1];
  }

  /** Initials for the avatar tile: "Priya Shah" -> "PS". */
  function initials(name) {
    var words = String(name || '').trim().split(/\s+/).filter(String);
    if (!words.length) return '?';
    return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  }

  function firstName(name) {
    return String(name || '').trim().split(/\s+/)[0] || '';
  }

  return {
    ACTIONS: ACTIONS, DUP_MS: DUP_MS, CATCH_UP_MS: CATCH_UP_MS, DRIFT_MS: DRIFT_MS, LABEL: LABEL,
    setLocalParts: setLocalParts, day: day, floorMinute: floorMinute,
    merge: merge, todayOnly: todayOnly, forEmployee: forEmployee,
    shiftsOf: shiftsOf, openShiftOf: openShiftOf, shiftStart: shiftStart,
    nextAction: nextAction, statusOf: statusOf, statusLine: statusLine,
    workedMinutes: workedMinutes, waitingIsStale: waitingIsStale, summary: summary, summaryLine: summaryLine, todayList: todayList,
    todaySteps: todaySteps, mainButton: mainButton, confirmText: confirmText,
    makeEvent: makeEvent, noBreakPair: noBreakPair,
    looksLikeWebAppUrl: looksLikeWebAppUrl, looksLikePairingKey: looksLikePairingKey,
    pinLengthOf: pinLengthOf, pinNeedsUpgrade: pinNeedsUpgrade,
    GRACE_MS: GRACE_MS, CONTACT_STALE_MS: CONTACT_STALE_MS,
    trialState: trialState, trialDaysLabel: trialDaysLabel, trialEndLabel: trialEndLabel,
    clockDrift: clockDrift, driftIsBad: driftIsBad,
    openShiftsBefore: openShiftsBefore, mergeOpenShifts: mergeOpenShifts,
    fmtTime: fmtTime, fmtDuration: fmtDuration, fmtDate: fmtDate, fmtDayKey: fmtDayKey, fmtAgo: fmtAgo,
    initials: initials, firstName: firstName,
  };
})();

if (typeof module !== 'undefined') module.exports = SMState;

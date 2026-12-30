/**
 * ShiftMate — pure logic (no Apps Script services).
 *
 * Everything here works on plain values, so the same file runs in Apps Script and in
 * Node for the automated tests. Time-zone work is injected: call SM.setLocalParts(fn),
 * where fn(date) returns { date: 'YYYY-MM-DD', dow: 1..7 (Mon=1), hh: 0..23, mm: 0..59 }
 * in shop-local time (Pacific/Auckland).
 */
var SM = (function () {
  var NE = 'No entry';
  var NB = 'No break';
  var ACTIONS = ['in', 'break_start', 'break_end', 'no_break', 'out'];
  var FIELD = { in: 'In', break_start: 'Break start', break_end: 'Break end', out: 'Out' };
  var DUP_MS = 2 * 60 * 1000;

  function isDate(x) { return Object.prototype.toString.call(x) === '[object Date]' && !isNaN(x); }

  // ------------------------------------------------------------------ whole minutes
  var MIN_MS = 60 * 1000;

  /**
   * A tap time with the seconds dropped — the payroll rule (docs/DECISIONS.md "Whole minutes").
   *
   * The report shows times to the minute, so the owner has to be able to add the hours up by
   * hand from what is printed. Seconds made that impossible: Aroha's 14:27:23 -> 14:35:00 with a
   * 14:28:24-14:29:46 break came out as 0.10 h while the displayed 2:27, 2:28-2:29, 2:35 say
   * 7 min = 0.12 h. So every calculation starts from the floored time.
   *
   * This is the ONE place that drops the seconds in the backend: `shiftCells` calls it, and both
   * the Daily log's time cells and `paidHours` come from `shiftCells`, so the sheet's formulas
   * compute on exactly the values they display. The Time log itself is untouched — it keeps the
   * exact moment the tablet recorded, which is what `Tablet time` and the audit trail are for.
   * `app/js/state.js` has the same function, and `tests/state.test.js` asserts the two agree.
   */
  function floorMinute(t) {
    if (!isDate(t)) return t;
    return new Date(Math.floor(t.getTime() / MIN_MS) * MIN_MS);
  }

  var localParts = null;
  function setLocalParts(fn) { localParts = fn; }
  function day(date) { return localParts(date).date; }

  // ------------------------------------------------------------------ dates & weeks
  function addDays(isoDate, n) {
    var d = new Date(isoDate + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  /** Monday (YYYY-MM-DD) of the shop-local week that contains `date`. */
  function weekKeyOf(date) {
    var p = localParts(date);
    return addDays(p.date, -(p.dow - 1));
  }

  function weekDays(weekKey) {
    var out = [];
    for (var i = 0; i < 7; i++) out.push(addDays(weekKey, i));
    return out;
  }

  /** True once it is Sunday `sendHour`:00 (shop time) or later for that week. */
  function cutoffPassed(now, weekKey, sendHour) {
    var sunday = addDays(weekKey, 6);
    var p = localParts(now);
    if (p.date > sunday) return true;
    return p.date === sunday && p.hh >= sendHour;
  }

  // ------------------------------------------------------------------ shifts
  /**
   * Turn time-log events into shifts (one row per In ... Out).
   * events: [{ event_id, emp_id, action, time: Date, edited: bool, original: any, note: string }]
   * A shift never crosses midnight (the shop closes before 7 pm), so a new day closes an open shift.
   */
  function buildShifts(events) {
    var byEmp = {};
    events.forEach(function (ev) {
      if (ACTIONS.indexOf(ev.action) < 0 || !(isDate(ev.time)) || isNaN(ev.time)) return;
      (byEmp[ev.emp_id] = byEmp[ev.emp_id] || []).push(ev);
    });
    var shifts = [];
    Object.keys(byEmp).forEach(function (emp) {
      var evs = byEmp[emp].sort(function (a, b) { return a.time - b.time; });
      var cur = null, last = null;
      var close = function () { if (cur) { shifts.push(cur); last = cur; } cur = null; };
      // the same action again within 2 minutes is a double tap / duplicate entry: note it, don't split the shift
      var isRepeat = function (s, ev) { return s && s[ev.action] && Math.abs(ev.time - s[ev.action].time) < DUP_MS; };
      var open = function (ev) {
        cur = { date: day(ev.time), emp_id: emp, in: null, break_start: null, break_end: null,
                out: null, noBreak: false, edited: {}, notes: [], extra: [] };
      };
      evs.forEach(function (ev) {
        if (cur && day(ev.time) !== cur.date) close();
        if (isRepeat(cur, ev)) { cur.extra.push(ev); return; }
        if (!cur && isRepeat(last, ev) && day(ev.time) === last.date) { last.extra.push(ev); return; }
        if (ev.action === 'no_break' && cur && cur.noBreak) return;
        // "no break" that lands just after the shift's Out (same moment, or a late sync) belongs to that shift
        if (ev.action === 'no_break' && !cur && last && day(ev.time) === last.date && last.out &&
            Math.abs(ev.time - last.out.time) < DUP_MS) { last.noBreak = true; return; }
        if (ev.action === 'in') { close(); open(ev); }
        if (!cur) open(ev);
        if (ev.action === 'no_break') { cur.noBreak = true; }
        else if (cur[ev.action]) { cur.extra.push(ev); }          // e.g. a second break: kept, noted
        else { cur[ev.action] = ev; }
        if (ev.edited && FIELD[ev.action]) cur.edited[ev.action] = { original: ev.original };
        if (ev.note) cur.notes.push(ev.note);
        if (ev.action === 'out') close();
      });
      close();
    });
    shifts.sort(function (a, b) {
      return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.emp_id < b.emp_id ? -1 : a.emp_id > b.emp_id ? 1 : 0);
    });
    return shifts;
  }

  /**
   * Shifts with no Out on the shop days just before `today` ('YYYY-MM-DD'), as
   * [{ emp_id, date }] oldest first — what `bootstrap` tells the tablet so the manager
   * screen can name anyone who forgot to clock out (docs/API.md).
   *
   * Built with buildShifts, so it reads the Time log exactly as the weekly report does:
   * a time a manager adds or corrects in the Sheet closes the shift and it drops off this
   * list by itself. Today is left out — someone still working has not forgotten anything.
   */
  function openShiftsBefore(events, today, days) {
    var from = addDays(today, -(days || 14));
    var inWindow = (events || []).filter(function (ev) {
      if (!isDate(ev.time)) return false;
      var d = day(ev.time);
      return d >= from && d < today;
    });
    return buildShifts(inWindow).filter(function (s) { return !s.out; })
      .map(function (s) { return { emp_id: s.emp_id, date: s.date }; });
  }

  // ------------------------------------------------------------------ manager edits
  /**
   * The "Original value" to record for one manager edit of a Time log row.
   *
   * Apps Script hands an onEdit trigger **no usable `e.oldValue` and no `e.value` for a
   * date/time cell** — proved in the real Sheet (M5b): changing a Time from 3:12 PM to
   * 3:15 PM gave Original value "(empty)" and an Audit row with both values blank, while a
   * text edit in the Action column came through fine. So a Time edit does not ask the event
   * at all: it reads the **Tablet time** column, the moment the tablet recorded, which no
   * manager ever edits. `e.oldValue` is only a fallback for a row that has no tablet time —
   * one from before that column existed, or one a manager typed by hand.
   *
   * o = { added, single, isTime, tabletTime (the Tablet time cell as displayed), oldValue }
   * fmtSerial(n) renders a spreadsheet date serial number (injected; Apps Script formats it),
   * for the rare reply where `e.oldValue` is a serial rather than nothing at all.
   */
  function originalValue(o, fmtSerial) {
    if (o.added) return '(added by manager)';
    if (!o.single) return '(several cells changed)';
    var old = o.oldValue === undefined || o.oldValue === null ? '' : String(o.oldValue).trim();
    if (!o.isTime) return old === '' ? '(empty)' : old;
    var tt = o.tabletTime === undefined || o.tabletTime === null ? '' : String(o.tabletTime).trim();
    if (tt !== '') return tt;
    if (/^\d+(\.\d+)?$/.test(old)) return (fmtSerial || String)(Number(old));
    return old === '' ? '(not recorded)' : old;
  }

  /**
   * Which Time log rows should have their Tablet time filled in when *Set up / repair* adds
   * that column to a Sheet that was already running without it.
   *
   * Only rows the tablet wrote and no manager has touched: for those the Time cell still
   * holds exactly what the tablet sent. A row a manager has edited holds a corrected time
   * (the value it replaced is already in Original value), and a row a manager typed by hand
   * never had a tablet time at all — both stay empty, so a later edit of them reads
   * "(not recorded)" rather than claiming a tablet recorded something.
   *
   * rows: [{ row, event_id, time, tabletTime, edited }]  ->  [{ row, value: Date }]
   */
  function tabletTimeBackfill(rows) {
    return (rows || []).filter(function (r) {
      return !isDate(r.tabletTime) && isDate(r.time) && !r.edited &&
        String(r.event_id || '').indexOf('manual-') !== 0;
    }).map(function (r) { return { row: r.row, value: r.time }; });
  }

  /**
   * The four time cells of a shift: a Date floored to the whole minute, or 'No entry' / 'No break'.
   * Everything the report calculates comes from here, so the seconds are dropped once, in one place.
   */
  function shiftCells(s) {
    var t = function (k) { return s[k] ? floorMinute(s[k].time) : NE; };
    var noBreak = s.noBreak && !s.break_start && !s.break_end;
    return {
      in: t('in'),
      break_start: noBreak ? NB : t('break_start'),
      break_end: noBreak ? NB : t('break_end'),
      out: t('out'),
    };
  }

  function shiftStatus(s) {
    var c = shiftCells(s);
    if ([c.in, c.break_start, c.break_end, c.out].indexOf(NE) >= 0) return 'Incomplete – No entry';
    if (Object.keys(s.edited).length) return 'Edited by manager';
    if (c.break_start === NB) return 'No break';
    return 'Complete';
  }

  /**
   * Same rule as the spreadsheet formula, for tests and checks: whole minutes in, decimal hours
   * out. It reads `shiftCells`, so it is working on the same floored times the report prints.
   */
  function paidHours(s) {
    var c = shiftCells(s);
    if (!(isDate(c.in)) || !(isDate(c.out))) return null;
    var brk = 0;
    if (isDate(c.break_start) && isDate(c.break_end)) brk = c.break_end - c.break_start;
    else if (c.break_start !== NB) return null;
    return Math.round(((c.out - c.in) - brk) / 36e5 * 100) / 100;
  }

  // ------------------------------------------------------------------ the web app link
  /**
   * The tablet's own rule for a deployed web app link, mirrored from `looksLikeWebAppUrl`
   * in app/js/state.js so the Sheet refuses exactly what the tablet would refuse: a `/dev`
   * link, a link to the Sheet itself, or anything that is not a `/exec` deployment.
   *
   * It cannot tell a *live* deployment from a stale one — only a health call can
   * (`checkWebAppUrl_` in Code.gs), which is why the menu does both.
   */
  function looksLikeWebAppUrl(url) {
    return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(String(url || '').trim());
  }

  /**
   * What a reply to the health call (`GET ?key=…`) means, as one plain sentence the owner can
   * act on — or null when it really is this Sheet's web app answering `{"ok":true}`.
   *
   * It never shows the page that came back. A dead `/exec` id answers Google's "Sorry, unable
   * to open the file" page: hundreds of lines of HTML that say nothing the HTTP code and this
   * sentence do not say better. Pure, so every wrong link is pinned by a test.
   */
  function describeHealthReply(code, body) {
    var text = String(body === undefined || body === null ? '' : body).trim();
    var data = null;
    if (text.charAt(0) === '{' || text.charAt(0) === '[') {
      try { data = JSON.parse(text); } catch (err) { data = null; }
    }
    if (code === 200 && data && data.ok === true) return null;
    if (data && data.error === 'bad key') {
      return 'HTTP ' + code + ' — a ShiftMate web app answered, but it does not know this Sheet\'s ' +
        'pairing key ("bad key"): the link belongs to another Sheet.';
    }
    if (data) {
      return 'HTTP ' + code + ' — ShiftMate answered, but not ok (' +
        (data.error ? String(data.error) : 'no "ok" in the reply') + ').';
    }
    if (code === 401 || code === 403) {
      return 'HTTP ' + code + ' — access denied. In Deploy › Manage deployments › Edit, set Who has access: Anyone.';
    }
    if (code === 404) return 'HTTP 404 — nothing is deployed at that link.';
    if (code >= 500) return 'HTTP ' + code + ' — Google had a problem answering. Try again in a minute.';
    if (code !== 200) return 'HTTP ' + code + ' — that link did not answer as a web app.';
    return 'HTTP 200 — a Google web page came back instead of ShiftMate. That is what a /exec link ' +
      'answers when it is not the live deployment.';
  }

  /**
   * A fresh 8-digit pairing key. `rand` is injected (Math.random in Apps Script) so a test
   * can pin the ends of the range; one rule for both the first key and every later one.
   */
  function newPairingKey(rand) {
    return String(Math.floor(10000000 + rand() * 90000000));   // 10000000-99999999, never 9 digits
  }

  // ------------------------------------------------------------------ PIN hash
  /** Hex SHA-256 of `${pairingKey}:${empId}:${pin}`; `sha256Bytes` is injected (Apps Script or Node). */
  function pinHash(sha256Bytes, pairingKey, empId, pin) {
    var bytes = sha256Bytes(pairingKey + ':' + empId + ':' + String(pin).trim());
    return bytes.map(function (b) { var v = (b + 256) % 256; return (v < 16 ? '0' : '') + v.toString(16); }).join('');
  }

  // ------------------------------------------------------------------ report decisions
  /** Weeks whose report is due and not yet sent (checks this week and last week). */
  function weeksDue(now, sentWeeks, sendHour) {
    var thisWeek = weekKeyOf(now);
    var lastWeek = addDays(thisWeek, -7);
    return [lastWeek, thisWeek].filter(function (w) {
      return cutoffPassed(now, w, sendHour) && sentWeeks.indexOf(w) < 0;
    });
  }

  /** An updated version is due when data for an already-sent week changed after it was sent. */
  function updateDue(now, lastSentAt, lastChangeAt, updateHour) {
    if (!lastSentAt || !lastChangeAt || lastChangeAt <= lastSentAt) return false;
    var p = localParts(now);
    var sentDay = localParts(lastSentAt).date;
    return p.date > sentDay && p.hh >= updateHour;   // the next morning or later
  }

  return {
    isDate: isDate, NE: NE, NB: NB, ACTIONS: ACTIONS, FIELD: FIELD,
    setLocalParts: setLocalParts, floorMinute: floorMinute, addDays: addDays, weekKeyOf: weekKeyOf, weekDays: weekDays,
    cutoffPassed: cutoffPassed, buildShifts: buildShifts, openShiftsBefore: openShiftsBefore,
    looksLikeWebAppUrl: looksLikeWebAppUrl, describeHealthReply: describeHealthReply,
    newPairingKey: newPairingKey,
    originalValue: originalValue, tabletTimeBackfill: tabletTimeBackfill,
    shiftCells: shiftCells,
    shiftStatus: shiftStatus, paidHours: paidHours, pinHash: pinHash,
    weeksDue: weeksDue, updateDue: updateDue,
  };
})();

if (typeof module !== 'undefined') module.exports = SM;

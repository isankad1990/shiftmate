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

  // --- M6-0: roles, devices and PINs (docs/M6-PLAN.md)
  var STAFF_PIN_LEN = 4;                       // staff clock in and out with 4 digits
  var MANAGER_PIN_LEN = 6;                     // managers use 6, for everything they do
  var MAX_FAILS = 3;                           // must stay equal to MAX_FAILS in app/js/pin.js
  var LOCK_MS = 60 * 1000;                     // must stay equal to LOCK_MS in app/js/pin.js
  var MAX_REQUESTS = 50;                       // requestIds kept (a Script Property holds ~9 KB)
  var REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
  // 'sha256-v1' salts with the pairing key (rc3); 'sha256-salt-v2' salts with PIN_SALT (M6-0).
  // The hash is the same; only the salt differs, which is what lets rc3 keep working (§2.4a).
  var PIN_ALGOS = { 'sha256-v1': true, 'sha256-salt-v2': true };
  var ALGO_LEGACY = 'sha256-v1';
  var ALGO_SALT = 'sha256-salt-v2';
  var RATE_LIMITS = {
    pairing: { tries: 5, windowMs: 15 * 60 * 1000, freezeMs: 15 * 60 * 1000 },
    invite:  { tries: 5, windowMs: 15 * 60 * 1000, freezeMs: 15 * 60 * 1000 },
  };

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
  /**
   * Hex SHA-256 of `${salt}:${empId}:${pin}`; `sha256Bytes` is injected (Apps Script or Node).
   *
   * `salt` used to be the pairing key, which is why the tablet had to store it. Since M6-0 it is
   * PIN_SALT — a per-shop random value that is sent in `bootstrap` and is NOT a secret — so the
   * pairing key never has to leave the Sheet (docs/M6-PLAN.md §2.4a, "Change A"). The hash itself is
   * unchanged, so an rc3 tablet that is still salting with the pairing key keeps working: the
   * difference is only which value the server puts in, and `policy.pinAlgo` says which it was.
   */
  function pinHash(sha256Bytes, salt, empId, pin) {
    var bytes = sha256Bytes(salt + ':' + empId + ':' + String(pin).trim());
    return bytes.map(function (b) { var v = (b + 256) % 256; return (v < 16 ? '0' : '') + v.toString(16); }).join('');
  }

  /**
   * The same hash, named by algorithm, so neither side ever guesses.
   *   'sha256-v1'       salt = the pairing key   (what rc3 computes; answered to legacy requests)
   *   'sha256-salt-v2'  salt = PIN_SALT          (M6-0 onwards)
   * An unknown algorithm returns null — the tablet then refuses to check a PIN rather than
   * comparing against something it cannot reproduce.
   */
  function pinHashFor(algo, sha256Bytes, salt, empId, pin) {
    if (!PIN_ALGOS[algo]) return null;
    return pinHash(sha256Bytes, salt, empId, pin);
  }

  function hexDigest(sha256Bytes, str) {
    return sha256Bytes(String(str)).map(function (b) {
      var v = (b + 256) % 256;
      return (v < 16 ? '0' : '') + v.toString(16);
    }).join('');
  }

  /**
   * A fresh per-shop PIN salt: 32 hex characters. Not a secret — it is sent to every device in
   * `bootstrap`. Its jobs are to stop one shop's hashes being testable against another's, and to
   * make every hash a tablet has cached worthless the moment it is rotated (which is what
   * `Change pairing key…` does, so the stolen-tablet runbook stays one action).
   */
  function newPinSalt(uuidFn, sha256Bytes) {
    return hexDigest(sha256Bytes, String(uuidFn()) + '|' + String(uuidFn())).slice(0, 32);
  }

  // ------------------------------------------------------------------ device tokens
  /**
   * A device token: 64 hex characters (256 bits), server-issued, shown to the device once and
   * never stored in the clear.
   *
   * Four `Utilities.getUuid()` values (v4, 122 random bits each) are mixed with the pepper and a
   * nonce the caller supplies (a counter and the clock), then digested. The digest is there to give
   * a fixed width and to make sure no part of a UUID is ever handed out, NOT to create entropy —
   * the randomness is the UUIDs'.
   */
  function newDeviceToken(uuidFn, sha256Bytes, pepper, nonce) {
    var parts = [];
    for (var i = 0; i < 4; i++) parts.push(String(uuidFn()));
    parts.push(String(pepper == null ? '' : pepper), String(nonce == null ? '' : nonce));
    return hexDigest(sha256Bytes, parts.join('|'));
  }

  /**
   * What the registry stores instead of the token. Peppered, so a leaked copy of the registry on
   * its own cannot be tested against guessed tokens. Plain SHA-256 is right here and a slow hash
   * would be pointless: the token has 256 bits of entropy, so there is nothing to brute-force.
   */
  function hashToken(sha256Bytes, pepper, token) {
    return hexDigest(sha256Bytes, String(pepper == null ? '' : pepper) + ':' + String(token || ''));
  }

  // ------------------------------------------------------------------ the device registry
  function isActiveDevice(d) { return !!d && !d.revokedAt; }

  function activeDevices(devices, kind) {
    return (devices || []).filter(function (d) {
      return isActiveDevice(d) && (!kind || d.kind === kind);
    });
  }

  function nextDeviceId(devices) {
    var max = 0;
    (devices || []).forEach(function (d) {
      var n = Number(String(d && d.id || '').replace(/^D/, ''));
      if (isFinite(n) && n > max) max = n;
    });
    return 'D' + (max + 1);
  }

  /** The device this token belongs to, revoked or not. Null when no row matches. */
  function findDevice(devices, tokenHash) {
    var found = null;
    if (!tokenHash) return null;
    (devices || []).forEach(function (d) { if (d && d.tokenHash && d.tokenHash === tokenHash) found = d; });
    return found;
  }

  /**
   * ONE active shop tablet per shop — the licensing rule, enforced by the server and not by the
   * app. The refusal carries the existing tablet's name, when it was last seen and how many taps
   * it says are waiting, because that is what the admin has to weigh up before replacing it.
   */
  function canRegisterTablet(devices) {
    var live = activeDevices(devices, 'shop_tablet');
    if (!live.length) return { ok: true };
    var d = live[0];
    return { ok: false, error: 'SHOP_TABLET_EXISTS',
             existing: { id: d.id, name: d.name || '', lastSeenAt: d.lastSeenAt || null,
                         pending: Number(d.pending) || 0, legacy: !!d.legacy } };
  }

  /** Several manager devices, up to the Sheet's limit (a licensing setting, not an API one). */
  function canRegisterManagerDevice(devices, limit, empId) {
    var live = activeDevices(devices, 'manager');
    var max = Number(limit) > 0 ? Number(limit) : 5;
    if (live.length >= max) {
      return { ok: false, error: 'DEVICE_LIMIT', limit: max, inUse: live.length };
    }
    return { ok: true, empId: empId || null };
  }

  /**
   * Record that a device has been heard from, as a NEW registry list — `lastSeenAt`, and the app
   * version and waiting count when a status came with the request. Nothing else is touched.
   *
   * It takes the device's **id**, not a device object, on purpose. The old code passed the row that
   * `route_` had read before taking the script lock, and wrote it back whole; a *Remove a device…*
   * landing in between was overwritten by that stale copy and the revoke was silently undone — the
   * stolen-tablet runbook would have failed without saying so (Isanka, 1 Jan 2027). Taking an id
   * forces the caller to re-read the row inside the lock, and there is no way to write a whole
   * object from outside.
   *
   * A **revoked row is never written to again**: it answers `REVOKED` and nothing changes, so a
   * revoke cannot be undone by a sync that was already in flight.
   */
  function touchDevicePatch(devices, deviceId, status, nowIso) {
    var list = (devices || []).slice();
    var at = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === deviceId) at = i;
    }
    if (at < 0) return { devices: list, device: null, reason: 'BAD_TOKEN' };
    if (list[at].revokedAt) return { devices: list, device: null, reason: 'REVOKED' };

    var next = {};
    Object.keys(list[at]).forEach(function (k) { next[k] = list[at][k]; });
    next.lastSeenAt = nowIso;
    if (status && (status.version !== undefined || status.pending !== undefined)) {
      next.appVersion = String(status.version || next.appVersion || '');
      next.pending = Number(status.pending) || 0;
    }
    list[at] = next;
    return { devices: list, device: next, reason: null };
  }

  /** Rows for the Sheet's Devices tab — a rendered view; the script property is the truth. */
  function renderDevices(devices, now) {
    return (devices || []).map(function (d) {
      return [d.id || '', d.kind === 'manager' ? 'Manager device' : 'Shop tablet', d.name || '',
              d.empId || '', d.createdAt ? new Date(d.createdAt) : '',
              d.lastSeenAt ? new Date(d.lastSeenAt) : '', d.appVersion || '',
              d.revokedAt ? 'Removed ' + String(d.revokedAt).slice(0, 10) : 'Active',
              d.legacy ? 'yes' : ''];
    });
  }

  // ------------------------------------------------------------------ the trial (M6a)
  /**
   * The exact instant of a wall-clock time on a shop day, from the injected `localParts`.
   *
   * `localParts` maps an instant to shop-local parts; this is the inverse, which it cannot do
   * directly. So: assume the wall clock is UTC, ask what that instant reads as locally, and shift by
   * the difference. Twice, because the first shift can land on the other side of a daylight-saving
   * change and pick up the wrong offset.
   *
   * 23:59:59.999 is never inside a daylight-saving gap in Pacific/Auckland (the clocks move at
   * 2 am), so the end of a shop day is always exact.
   */
  function shopInstant(dateKey, hh, mm, ss, ms) {
    var p = String(dateKey).split('-').map(Number);
    var naive = Date.UTC(p[0], p[1] - 1, p[2], hh, mm, ss || 0, ms || 0);
    var t = naive;
    for (var i = 0; i < 2; i++) {
      var local = localParts(new Date(t));
      var bits = local.date.split('-').map(Number);
      var asUtc = Date.UTC(bits[0], bits[1] - 1, bits[2], local.hh, local.mm);
      // both sides truncated to the minute: localParts reports no seconds, so comparing it with an
      // instant that has them puts the dropped 59.999 s straight into the offset
      t = naive - (asUtc - Math.floor(t / 60000) * 60000);
    }
    return new Date(t);
  }

  /** Whole days from one shop day to another, both 'YYYY-MM-DD'. */
  function daysBetween(fromKey, toKey) {
    return Math.round((Date.parse(toKey + 'T00:00:00Z') - Date.parse(fromKey + 'T00:00:00Z')) / 864e5);
  }

  /**
   * Where a shop is in its trial (docs/M6-PLAN.md §3).
   *
   * `endDate` is the TRIAL_END script property, a shop-local 'YYYY-MM-DD'. **No date means no
   * limit** — that is the licensed state, and also a Sheet where a trial has never been set, so a
   * missing property can never lock anybody out.
   *
   * The trial ends at the END of that day in shop time, because "ends on the 29th" has to mean the
   * 29th is usable. `daysLeft` is 0 on that last day and goes negative afterwards; `lastWeek` is
   * what turns the manager's reminder on.
   */
  function trialStatus(endDate, now) {
    var key = String(endDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      return { endDate: null, endsAt: null, daysLeft: null, locked: false, lastWeek: false };
    }
    var endsAt = shopInstant(key, 23, 59, 59, 999);
    var daysLeft = daysBetween(localParts(now).date, key);
    return {
      endDate: key,
      endsAt: endsAt,
      daysLeft: daysLeft,
      locked: Number(now) > endsAt.getTime(),
      lastWeek: daysLeft <= 7,
    };
  }

  /**
   * May this tap be stored? The TAP's own time decides, not the clock when it arrives.
   *
   * A tap made before the trial ended is payroll, and payroll is the client's whether or not they
   * have paid; it is stored however late it syncs. A tap made after it is held on the tablet
   * instead (`deferred` in docs/API.md), so nothing is lost and nothing is given away.
   */
  function tapAllowed(tabletTime, endsAt) {
    if (!endsAt) return true;
    var t = tabletTime instanceof Date ? tabletTime.getTime() : Date.parse(tabletTime);
    if (!isFinite(t)) return true;                  // an unreadable time is the dedupe's problem
    return t <= (endsAt instanceof Date ? endsAt.getTime() : Date.parse(endsAt));
  }

  /**
   * Is this operation refused because the trial has ended? Manager writes are; reads, the heartbeat
   * and every ShiftMate-admin operation are not — the admin has to be able to connect a device and
   * extend the trial from the tablet, and a manager has to be able to open the read-only panel and
   * press Sync now so taps from before the end date can still be delivered.
   */
  function trialBlocks(spec, status) {
    return !!(spec && spec.trialWrite && status && status.locked);
  }

  // ------------------------------------------------------------------ Tablet status rows
  /**
   * Which Tablet status row a heartbeat belongs in, what to write there, and which rows are stale
   * leftovers to delete.
   *
   *   rows:  [{ row, name, deviceId, alertedFor }] — the data rows with their 1-based sheet row
   *   entry: { name, deviceId, kind, lastSeen, pending, oldest, persisted, version }
   *   ->     { row: <sheet row, or 0 to append>, values: [9 cells], deleteRows: [desc], adopted }
   *
   * A device that has an id owns the row carrying that id. **If no row carries it yet, it adopts
   * the row with the same Device name and no id** — the row a pre-M6 tablet wrote, which was keyed
   * by name alone — and fills in Device type and Device id, rather than appending a second row for
   * the same tablet.
   *
   * *(Isanka, 31 Dec 2026 — found in the real Sheet after deploying v6.)* Without the adoption the
   * Tablet status tab grew two rows for "Emulator tablet": the pre-M6 one, frozen at its last
   * pre-upgrade heartbeat, and the new D1 one. A frozen row is not harmless — it goes on looking
   * like a tablet that has been offline for hours, which is what `offlineAlertRows` has to ignore.
   *
   * If BOTH exist, the id row wins and the blank one is deleted, so a Sheet already in that state
   * heals itself on the next heartbeat (and on *Set up / repair*, which does not wait for one).
   * Deletions come back highest-first, and are applied AFTER the write so no index shifts under it.
   */
  function tabletStatusRow(rows, entry) {
    var list = rows || [];
    var id = String(entry.deviceId || '');
    var name = String(entry.name || '');
    var kind = String(entry.kind || '') === 'manager' ? 'Manager device' : 'Shop tablet';
    var byId = null, byName = null, blanks = [];
    list.forEach(function (r) {
      var rid = String(r.deviceId || '');
      if (id && rid === id && !byId) byId = r;
      if (String(r.name) === name) {
        if (!byName) byName = r;
        // only a pre-M6 SHOP tablet ever wrote a row with no id, so only a shop tablet may adopt one
        if (!rid && kind === 'Shop tablet') blanks.push(r);
      }
    });

    var target = null, deleteRows = [], adopted = false;
    if (id) {
      if (byId) {
        target = byId;
        deleteRows = blanks;                       // the pre-M6 row this device has already replaced
      } else if (blanks.length) {
        target = blanks[0];                        // adopt it, rather than appending a second row
        adopted = true;
        deleteRows = blanks.slice(1);
      }
    } else {
      target = byName;        // no registry row of its own: keyed by name, exactly as before M6-0
    }

    return {
      row: target ? target.row : 0,
      adopted: adopted,
      deleteRows: deleteRows.map(function (r) { return r.row; })
        .sort(function (a, b) { return b - a; }),
      values: [name, entry.lastSeen, Number(entry.pending) || 0,
               entry.oldest ? entry.oldest : '',
               entry.persisted ? 'Yes' : 'No', String(entry.version || ''),
               target ? (target.alertedFor || '') : '',       // keep whatever it has been alerted for
               kind, id],
    };
  }

  /**
   * Rows that are leftovers: no Device id, but another row has an id for the same Device name.
   * The device moved to the id row, so this one can never be written to again — and must not be
   * read as a tablet that has gone quiet.
   */
  function staleStatusRows(rows) {
    var named = {};
    (rows || []).forEach(function (r) { if (String(r.deviceId || '')) named[String(r.name)] = true; });
    return (rows || []).filter(function (r) {
      return !String(r.deviceId || '') && named[String(r.name)];
    }).map(function (r) { return r.row; }).sort(function (a, b) { return b - a; });
  }

  /**
   * Which Tablet status rows are due an "offline" email (`tick`, 7 am–7 pm).
   *
   * rows: [{ row, name, deviceId, kind, lastSeen: Date, alertedFor }]
   *
   * Three things are never alerted for: a **stale** pre-M6 leftover (it is frozen by definition,
   * not offline), a **manager device** (a phone being off at 9 pm is not an incident), and a row
   * already alerted for that exact `lastSeen` — which is how the alert stays one email per silence
   * rather than one every fifteen minutes.
   */
  function offlineAlertRows(rows, now, offlineHours) {
    var stale = {};
    staleStatusRows(rows).forEach(function (r) { stale[r] = true; });
    var hours = Number(offlineHours) > 0 ? Number(offlineHours) : 2;
    return (rows || []).filter(function (r) {
      if (stale[r.row]) return false;
      if (String(r.kind || '') === 'Manager device') return false;
      if (!isDate(r.lastSeen)) return false;
      if ((Number(now) - r.lastSeen.getTime()) / 36e5 < hours) return false;
      return String(r.alertedFor || '') !== r.lastSeen.toISOString();
    }).map(function (r) { return r.row; });
  }

  // ------------------------------------------------------------------ PIN rules
  /**
   * Manager PINs are 6 digits, staff PINs 4 — and a manager clocks in and out with the same
   * 6-digit PIN, because it is one person with one secret.
   *
   * `strict` is MANAGER_PIN_STRICT. While it is false a manager may still use a 4-digit PIN left
   * over from before M6, so upgrade day locks nobody out; the app nags instead. Flipping it to true
   * is the one-line switch that makes 6 the only length accepted.
   */
  function pinRules(isManager, strict) {
    if (!isManager) return { length: STAFF_PIN_LEN, accept: [STAFF_PIN_LEN] };
    return strict ? { length: MANAGER_PIN_LEN, accept: [MANAGER_PIN_LEN] }
                  : { length: MANAGER_PIN_LEN, accept: [MANAGER_PIN_LEN, STAFF_PIN_LEN] };
  }

  /** Is this employee's stored PIN one the rules accept? (bootstrap leaves out anyone it is not.) */
  function pinUsable(emp, strict) {
    var pin = String(emp && emp.pin || '').trim();
    if (!/^\d+$/.test(pin)) return false;
    return pinRules(!!(emp && emp.manager), strict).accept.indexOf(pin.length) >= 0;
  }

  /**
   * What the keypad should expect for this employee: the length of the PIN they actually have, so
   * it auto-submits on the right digit. `needsUpgrade` is the manager still on four digits.
   */
  function pinShape(emp, strict) {
    var pin = String(emp && emp.pin || '').trim();
    var manager = !!(emp && emp.manager);
    var rules = pinRules(manager, strict);
    return { length: pin.length || rules.length,
             needsUpgrade: manager && pin.length === STAFF_PIN_LEN && rules.accept.indexOf(STAFF_PIN_LEN) >= 0 };
  }

  /** Check a typed PIN against the Employees sheet. Length first, so the reason is specific. */
  function verifyPin(emp, pin, strict) {
    var typed = String(pin == null ? '' : pin).trim();
    if (!emp) return { ok: false, error: 'NOT_FOUND' };
    if (!emp.active) return { ok: false, error: 'NOT_FOUND' };
    var rules = pinRules(!!emp.manager, strict);
    if (rules.accept.indexOf(typed.length) < 0) return { ok: false, error: 'PIN_LENGTH', expected: rules.length };
    if (!/^\d+$/.test(typed)) return { ok: false, error: 'PIN_LENGTH', expected: rules.length };
    if (typed !== String(emp.pin || '').trim()) return { ok: false, error: 'BAD_PIN' };
    return { ok: true, manager: !!emp.manager };
  }

  // ------------------------------------------------------------------ the PIN lockout
  // A mirror of SMPin in app/js/pin.js: same 3 strikes, same minute, same shape, so the tablet's
  // keypad and the server cannot disagree about what "locked" means. tests/state.test.js feeds the
  // same run of attempts to both copies and asserts the results are identical.
  //
  // The two counters are separate on purpose (a tablet rebooted mid-lock, a second device): the
  // server's decides whether a WRITE happens, the tablet's only decides whether the keypad takes
  // more digits.
  function lockEntry(locks, key) {
    var e = locks && locks[key];
    return { fails: (e && e.fails) || 0, lockedUntil: (e && e.lockedUntil) || 0 };
  }

  function copyLocks(locks) {
    var out = {};
    Object.keys(locks || {}).forEach(function (k) {
      out[k] = { fails: locks[k].fails, lockedUntil: locks[k].lockedUntil };
    });
    return out;
  }

  function lockedMsLeft(locks, key, now) {
    var left = lockEntry(locks, key).lockedUntil - Number(now);
    return left > 0 ? left : 0;
  }

  function isLocked(locks, key, now) { return lockedMsLeft(locks, key, now) > 0; }

  function clearFailures(locks, key) {
    var out = copyLocks(locks);
    delete out[key];
    return out;
  }

  function recordFailure(locks, key, now) {
    var out = copyLocks(locks), e = lockEntry(out, key), t = Number(now);
    var expired = e.lockedUntil && e.lockedUntil <= t;
    var fails = expired ? 1 : e.fails + 1;
    var lockedUntil = fails >= MAX_FAILS ? t + LOCK_MS : (e.lockedUntil > t ? e.lockedUntil : 0);
    out[key] = { fails: fails, lockedUntil: lockedUntil };
    return out;
  }

  function registerAttempt(locks, key, now, ok) {
    var next = ok ? clearFailures(locks, key) : recordFailure(locks, key, now);
    return {
      ok: !!ok,
      locks: next,
      locked: isLocked(next, key, now),
      lockedMsLeft: lockedMsLeft(next, key, now),
      triesLeft: ok ? MAX_FAILS : Math.max(0, MAX_FAILS - lockEntry(next, key).fails),
    };
  }

  /** Drop finished locks so the stored object does not grow for ever. */
  function pruneLocks(locks, now) {
    var out = {}, t = Number(now);
    Object.keys(locks || {}).forEach(function (k) {
      var e = lockEntry(locks, k);
      if (e.lockedUntil > t || (e.fails && !e.lockedUntil)) out[k] = e;
    });
    return out;
  }

  // ------------------------------------------------------------------ idempotent writes
  /**
   * A write carries a requestId, and sending it twice returns the first answer instead of doing
   * the work again — a manager tapping Save twice on a slow phone must not add two employees.
   *
   * The store is a Script Property, so it is kept small: the most recent MAX_REQUESTS and nothing
   * older than a day. `reply` is the trimmed answer, never a staff list.
   */
  function findRequest(seen, id) {
    var row = seen && id ? seen[id] : null;
    return row ? row.reply : null;
  }

  function rememberRequest(seen, id, reply, now) {
    var out = {};
    Object.keys(seen || {}).forEach(function (k) { out[k] = seen[k]; });
    if (id) out[id] = { at: new Date(now).toISOString(), reply: reply };
    return pruneRequests(out, now);
  }

  function pruneRequests(seen, now, max) {
    var keep = Number(max) > 0 ? Number(max) : MAX_REQUESTS;
    var t = Number(now);
    var rows = Object.keys(seen || {}).map(function (k) {
      return { id: k, at: Date.parse(seen[k] && seen[k].at) || 0, row: seen[k] };
    }).filter(function (r) { return t - r.at < REQUEST_TTL_MS; });
    rows.sort(function (a, b) { return b.at - a.at; });
    var out = {};
    rows.slice(0, keep).forEach(function (r) { out[r.id] = r.row; });
    return out;
  }

  // ------------------------------------------------------------------ rate limits
  /**
   * Counters with their own freeze, per kind, so guessing at a pairing key or an invite code on a
   * shop counter stops being worth trying. `state` is the stored object; everything here is pure
   * and the caller writes the result back.
   */
  function rateLimitFor(kind) { return RATE_LIMITS[kind] || RATE_LIMITS.pairing; }

  function rateCheck(state, kind, now) {
    var e = (state && state[kind]) || {};
    var until = Number(e.frozenUntil) || 0;
    return until > Number(now) ? { frozen: true, until: until } : { frozen: false, until: 0 };
  }

  function rateFail(state, kind, now) {
    var limit = rateLimitFor(kind);
    var out = {};
    Object.keys(state || {}).forEach(function (k) { out[k] = state[k]; });
    var e = out[kind] || { fails: 0, first: 0, frozenUntil: 0 };
    var t = Number(now);
    var fresh = !e.first || t - e.first > limit.windowMs;
    var fails = fresh ? 1 : (Number(e.fails) || 0) + 1;
    var frozenUntil = fails >= limit.tries ? t + limit.freezeMs : (Number(e.frozenUntil) || 0);
    var justFroze = fails >= limit.tries && !(Number(e.frozenUntil) > t);
    out[kind] = { fails: fails, first: fresh ? t : e.first, frozenUntil: frozenUntil };
    return { state: out, frozen: frozenUntil > t, until: frozenUntil, justFroze: justFroze, fails: fails };
  }

  function rateClear(state, kind) {
    var out = {};
    Object.keys(state || {}).forEach(function (k) { if (k !== kind) out[k] = state[k]; });
    return out;
  }

  // ------------------------------------------------------------------ the POST router
  /**
   * What each operation needs before it is allowed to run (docs/M6-PLAN.md §2.2). Keeping it as
   * data rather than a chain of ifs is what lets one test per row prove the whole matrix.
   *
   *   token      a device token is required, and must match an active device
   *   kinds      which device kinds may call it (null = any)
   *   auth       {empId, pin} is required and is verified against the Employees sheet
   *   key        the 8-digit pairing key is required (the ShiftMate admin is present)
   *   requestId  a write that must be idempotent
   */
  var OPS = {
    health:        { token: false, kinds: null,                      auth: false, key: false, requestId: false },
    bootstrap:     { token: true,  kinds: ['shop_tablet', 'manager'], auth: false, key: false, requestId: false },
    events:        { token: true,  kinds: ['shop_tablet'],            auth: false, key: false, requestId: false },
    connectTablet: { token: false, kinds: null,                      auth: false, key: true,  requestId: true },
    claimTablet:   { token: false, kinds: null,                      auth: false, key: true,  requestId: true },
    adminSignIn:   { token: true,  kinds: ['shop_tablet', 'manager'], auth: false, key: true,  requestId: false },
    managerSignIn: { token: true,  kinds: ['shop_tablet', 'manager'], auth: true,  key: false, requestId: false },
  };

  function opSpec(op) {
    return Object.prototype.hasOwnProperty.call(OPS, String(op)) ? OPS[String(op)] : null;
  }

  /**
   * Everything that can be decided before touching the Sheet, in a fixed order so each failure has
   * one cause and one error code. `p` is what the request presented:
   *   { hasToken, device (the registry row or null), keyOk, hasKey, hasAuth, requestId }
   *
   * A revoked device answers REVOKED rather than BAD_TOKEN, so the app can say "ShiftMate removed
   * this device" instead of "unknown device" — different sentence, different fix.
   */
  function authorise(spec, p) {
    if (!spec) return { ok: false, error: 'BAD_OP' };
    if (spec.token) {
      if (!p.hasToken) return { ok: false, error: 'BAD_TOKEN' };
      if (!p.device) return { ok: false, error: 'BAD_TOKEN' };
      if (p.device.revokedAt) return { ok: false, error: 'REVOKED' };
      if (spec.kinds && spec.kinds.indexOf(p.device.kind) < 0) return { ok: false, error: 'WRONG_DEVICE_KIND' };
    }
    if (spec.key && !p.keyOk) return { ok: false, error: 'BAD_KEY' };
    if (spec.auth && !p.hasAuth) return { ok: false, error: 'BAD_PIN' };
    if (spec.requestId && !p.requestId) return { ok: false, error: 'BAD_REQUEST_ID' };
    return { ok: true };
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

    // --- M6-0 (docs/M6-PLAN.md)
    STAFF_PIN_LEN: STAFF_PIN_LEN, MANAGER_PIN_LEN: MANAGER_PIN_LEN,
    MAX_FAILS: MAX_FAILS, LOCK_MS: LOCK_MS, MAX_REQUESTS: MAX_REQUESTS,
    ALGO_LEGACY: ALGO_LEGACY, ALGO_SALT: ALGO_SALT, RATE_LIMITS: RATE_LIMITS,
    pinHashFor: pinHashFor, hexDigest: hexDigest, newPinSalt: newPinSalt,
    newDeviceToken: newDeviceToken, hashToken: hashToken,
    activeDevices: activeDevices, nextDeviceId: nextDeviceId, findDevice: findDevice,
    canRegisterTablet: canRegisterTablet, canRegisterManagerDevice: canRegisterManagerDevice,
    renderDevices: renderDevices, touchDevicePatch: touchDevicePatch,
    tabletStatusRow: tabletStatusRow, staleStatusRows: staleStatusRows,
    offlineAlertRows: offlineAlertRows,
    shopInstant: shopInstant, daysBetween: daysBetween,
    trialStatus: trialStatus, tapAllowed: tapAllowed, trialBlocks: trialBlocks,
    pinRules: pinRules, pinUsable: pinUsable, pinShape: pinShape, verifyPin: verifyPin,
    isLocked: isLocked, lockedMsLeft: lockedMsLeft, recordFailure: recordFailure,
    clearFailures: clearFailures, registerAttempt: registerAttempt, pruneLocks: pruneLocks,
    findRequest: findRequest, rememberRequest: rememberRequest, pruneRequests: pruneRequests,
    rateCheck: rateCheck, rateFail: rateFail, rateClear: rateClear,
    OPS: OPS, opSpec: opSpec, authorise: authorise,
  };
})();

if (typeof module !== 'undefined') module.exports = SM;

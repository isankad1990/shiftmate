/**
 * ShiftMate Stage 1 — Google Apps Script backend (bound to the client's Google Sheet).
 *
 * Tabs (created by ShiftMate › Set up sheets):
 *   Employees      the owner adds staff here: ID, name, 4-digit PIN, active, manager
 *   Time log       one row per tap from the tablet; managers fix or add times here. The last
 *                  column, Tablet time, is what the tablet recorded and is never edited —
 *                  it is the "Original value" when a manager corrects a time (see onEditInstalled)
 *   Settings       shop name, report email(s), Drive folder, offline alert
 *   Reports        ledger of reports sent (so each week is sent exactly once)
 *   Audit          every manager edit to the Time log
 *   Tablet status  last heartbeat from each tablet
 *
 * Web app (Deploy › Web app, Execute as: Me, Who has access: Anyone):
 *   GET  ?key=…                health check: {ok:true} (also what Set web app link… calls)
 *   GET  ?key=…&op=bootstrap   employees (PINs hashed), shop name, today's taps, open shifts
 *   POST {key, device, events[], status{}}   store taps (deduplicated) + heartbeat
 *
 * Script Properties: PAIRING_KEY (the owner's 8-digit master code) and WEB_APP_URL (the deployed
 * web app link, pasted in by the owner and health-checked — see showConnection for why it is not
 * read back from Apps Script). FIRST_WEEK stops reports for weeks before ShiftMate was installed.
 *
 * Timer (installed by setup): tick() every 15 min sends the weekly report after Sunday 10 pm,
 * an updated report the next morning if data changed, and offline alerts.
 */
var TZ = 'Pacific/Auckland';
var SEND_HOUR = 22;          // Sunday 10 pm
var UPDATE_HOUR = 7;         // updated report: next morning from 7 am
var ALERT_HOURS = [7, 19];   // only send tablet-offline alerts between 7 am and 7 pm
var OPEN_SHIFT_DAYS = 14;    // bootstrap: how far back to look for shifts with no Out
var T = { emp: 'Employees', log: 'Time log', set: 'Settings', rep: 'Reports', aud: 'Audit', tab: 'Tablet status' };
// 'Tablet time' is the LAST column on purpose: it was added in M5b and the columns before it
// must not move (the owner's Sheet, the report and every doc name them by position).
var LOG_HEAD = ['event_id', 'Employee ID', 'Employee', 'Action', 'Time', 'Received', 'Device',
                'Edited by', 'Edited at', 'Original value', 'Note', 'Tablet time'];
var COL = { id: 1, emp: 2, name: 3, action: 4, time: 5, received: 6, device: 7, by: 8, at: 9, orig: 10,
            note: 11, tablet: 12 };
var TIME_FMT = 'ddd d mmm yyyy h:mm am/pm';         // the Time / Received / Tablet time columns
var TABLET_TIME_NOTE = 'What the tablet recorded. ShiftMate writes this and never changes it — ' +
  'do not edit this column.\n\nIt is what goes into "Original value" when you correct a time in ' +
  'column E, because Google does not tell the script what a date cell held before an edit.';
// How the owner finds the one link that works. Apps Script has no API for it — the deployed
// web app URL is only in that dialog (see showConnection) — so it is pasted in once and saved.
var WEB_APP_HOWTO = 'Deploy › Manage deployments › copy the Web app URL (it ends /exec),\n' +
  'then ShiftMate › Set web app link…\n' +
  '(First deployment: Deploy › New deployment › Web app, Execute as: Me, Who has access: Anyone.)';

// ====================================================================== setup & menu
function onOpen() {
  SpreadsheetApp.getUi().createMenu('ShiftMate')
    .addItem('Set up / repair sheets and timers', 'setup')
    .addItem('Set web app link…', 'setWebAppUrl')
    .addItem('Show tablet connection details', 'showConnection')
    .addSeparator()
    .addItem('Change pairing key…', 'changePairingKey')
    .addSeparator()
    .addItem('Send a TEST report for this week now', 'sendTestReport')
    .addItem('Resend last week\'s report', 'resendLastWeek')
    .addToUi();
}

function setup() {
  var ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetTimeZone(TZ);
  // Repairs the header row in place: a tab that already holds data but is missing a column
  // added in a later release (Time log › Tablet time, M5b) gets the header written over the
  // top. Nothing below row 1 is touched, so no data is lost and no column moves.
  var mk = function (name, head) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getMaxColumns() < head.length) sh.insertColumnsAfter(sh.getMaxColumns(), head.length - sh.getMaxColumns());
    var rg = sh.getRange(1, 1, 1, head.length);
    var cur = rg.getValues()[0].map(function (v) { return String(v); });
    if (cur.join('|') !== head.join('|')) rg.setValues([head]);     // no header contains a '|'
    rg.setFontWeight('bold').setBackground('#16181D').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    return sh;
  };
  var emp = mk(T.emp, ['Employee ID', 'Name', 'PIN (4 digits)', 'Active', 'Manager']);
  emp.getRange('C:C').setNumberFormat('@');                       // keep leading zeros in PINs
  if (emp.getLastRow() === 1) {
    emp.appendRow(['E001', 'Example Person (replace me)', '1234', true, true]);
  }
  emp.getRange(2, 4, 50, 2).insertCheckboxes();   // 50 staff rows; not the whole sheet (that would make getLastRow() ~1000)
  emp.setColumnWidths(1, 5, 140);

  var log = mk(T.log, LOG_HEAD);
  log.getRange('E:F').setNumberFormat(TIME_FMT);
  log.getRange('I:I').setNumberFormat(TIME_FMT);
  log.getRange(1, COL.tablet, log.getMaxRows(), 1).setNumberFormat(TIME_FMT);       // Tablet time
  log.getRange(1, COL.tablet).setNote(TABLET_TIME_NOTE);
  log.getRange(2, COL.action, log.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['in', 'break_start', 'break_end', 'no_break', 'out'], true).build());
  log.setColumnWidth(1, 120); log.setColumnWidths(5, 2, 190); log.setColumnWidth(9, 190);
  log.setColumnWidth(11, 240); log.setColumnWidth(COL.tablet, 190);
  backfillTabletTime_(log);

  var set = mk(T.set, ['Setting', 'Value', 'Help']);
  var defaults = [
    ['Shop name', '[SHOP NAME]', 'Shown at the top of the report.'],
    ['Report email(s)', Session.getEffectiveUser().getEmail(), 'Where the weekly report is sent. Separate several with commas.'],
    ['Drive folder', 'ShiftMate weekly reports', 'Google Drive folder for the report copies (created if missing).'],
    ['Tablet offline alert (hours)', 2, 'Email if the tablet has not been in touch for this long (7 am–7 pm only).'],
    ['Report schedule', 'Every Sunday 10:00 pm (Mon–Sun week)', 'Fixed.'],
  ];
  var have = set.getRange(1, 1, set.getLastRow(), 1).getValues().map(function (r) { return r[0]; });
  defaults.forEach(function (d) { if (have.indexOf(d[0]) < 0) set.appendRow(d); });
  set.setColumnWidths(1, 1, 220); set.setColumnWidths(2, 1, 300); set.setColumnWidths(3, 1, 420);

  mk(T.rep, ['Week (Mon)', 'Version', 'Status', 'At', 'Sent to', 'Drive file', 'Error']);
  mk(T.aud, ['Changed at', 'event_id', 'Employee ID', 'Field', 'Old value', 'New value', 'Changed by']);
  mk(T.tab, ['Device', 'Last seen', 'Waiting to send', 'Oldest waiting', 'Storage protected', 'App version', 'Alerted for']);
  ['Sheet1'].forEach(function (n) { var s = ss.getSheetByName(n); if (s && ss.getSheets().length > 1 && s.getLastRow() === 0) ss.deleteSheet(s); });

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FIRST_WEEK')) {          // never send reports for weeks before ShiftMate was installed
    configure_();
    props.setProperty('FIRST_WEEK', SM.weekKeyOf(new Date()));
  }
  if (!props.getProperty('PAIRING_KEY')) {
    props.setProperty('PAIRING_KEY', SM.newPairingKey(Math.random));
  }
  // timers: remove ours, then add them once
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['tick', 'onEditInstalled'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('onEditInstalled').forSpreadsheet(ss).onEdit().create();

  try {
    SpreadsheetApp.getUi().alert('ShiftMate is set up.\n\n' +
      'Next:\n' +
      '1. Deploy › New deployment › Web app (Execute as: Me, Who has access: Anyone).\n' +
      '   Already deployed once? Deploy › Manage deployments › Edit › New version instead.\n' +
      '2. Copy the Web app URL from that dialog, then ShiftMate › Set web app link…\n' +
      '3. ShiftMate › Show tablet connection details — those two values go into the tablet.');
  } catch (e) { /* run from the editor */ }
  Logger.log('Pairing key: ' + props.getProperty('PAIRING_KEY'));
}

/**
 * The tablet's two values, as saved by setWebAppUrl().
 *
 * NOT ScriptApp.getService().getUrl(): in the real Sheet that returned a /exec id that is
 * not the deployed web app, and it answers "Sorry, unable to open the file" — so the owner
 * was handed a link no tablet can use. The saved link has been health-checked instead.
 */
function showConnection() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('WEB_APP_URL');
  var ui = SpreadsheetApp.getUi();
  if (!url) {
    ui.alert('Tablet connection\n\nNo web app link is saved yet.\n\n' + WEB_APP_HOWTO +
      '\n\nThe link is saved only once it answers this Sheet, so the tablet is never given a link that does not work.');
    return;
  }
  ui.alert('Tablet connection\n\nWeb app link:\n' + url +
    '\n\nPairing key: ' + props.getProperty('PAIRING_KEY') +
    '\n\nType both into the tablet (Connect this tablet). Never email the key, paste it into a chat, or leave it in a screenshot.');
}

/**
 * Ask for the deployment's web app link, check it, and save it in Script Properties.
 *
 * The check is the point: the link has to look right (SM.looksLikeWebAppUrl, the same rule
 * the tablet uses) AND answer ok:true to a health call with this Sheet's pairing key. A link
 * from a dead or foreign deployment then fails here, not on the shop counter.
 */
function setWebAppUrl() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('PAIRING_KEY');
  if (!key) {
    ui.alert('Run ShiftMate › Set up / repair sheets and timers first — there is no pairing key yet.');
    return;
  }
  var saved = props.getProperty('WEB_APP_URL');
  var res = ui.prompt('Set web app link',
    WEB_APP_HOWTO + '\n\nIt looks like:\nhttps://script.google.com/macros/s/…/exec\n\n' +
    (saved ? 'Saved now:\n' + saved + '\n\nPaste the link:' : 'Paste the link:'),
    ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;

  var url = String(res.getResponseText() || '').trim();
  if (!SM.looksLikeWebAppUrl(url)) {
    ui.alert('That is not a web app link.\n\nIt must start https://script.google.com/macros/s/ and end /exec — ' +
      'not /dev, and not the link to this Sheet.\n\nNothing was saved. You pasted:\n' + (url || '(nothing)'));
    return;
  }
  var problem = checkWebAppUrl_(url, key);
  if (problem) {
    ui.alert('That link did not answer as this Sheet\'s web app.\n\n' + problem +
      '\n\nNothing was saved. Take the link from Deploy › Manage deployments — the Web app URL of the ' +
      'deployment you edited — not from the editor\'s address bar or an older note.');
    return;
  }
  props.setProperty('WEB_APP_URL', url);
  ui.alert('Web app link saved, and it answers.\n\n' + url +
    '\n\nShiftMate › Show tablet connection details shows it with the pairing key whenever you need them.');
}

/**
 * Health-check a web app link with the pairing key: GET ?key=… must answer {"ok":true}
 * (docs/API.md). Returns null when it does, otherwise the one plain sentence
 * SM.describeHealthReply makes out of the HTTP code and the reply.
 *
 * The reply itself is never shown. A dead /exec id answers Google's "Sorry, unable to open the
 * file" page, and dumping that HTML into the alert (M5b, the first real deployment) filled the
 * dialog with markup and said nothing the code and the sentence do not say better.
 */
function checkWebAppUrl_(url, key) {
  var res;
  try {
    res = UrlFetchApp.fetch(url + '?key=' + encodeURIComponent(key),
      { muteHttpExceptions: true, followRedirects: true });
  } catch (err) {
    return 'The request could not be made at all: ' + (err && err.message || err);
  }
  return SM.describeHealthReply(res.getResponseCode(), res.getContentText());
}

/**
 * Make a new pairing key. Every tablet stops syncing until it is reconnected, so this asks
 * first; nothing on a tablet is lost in the meantime (taps wait in its outbox).
 */
function changePairingKey() {
  var ui = SpreadsheetApp.getUi();
  var answer = ui.alert('Change the pairing key?',
    'A new 8-digit key is made now and the old one stops working at once.\n\n' +
    'Every tablet must then be reconnected: Manager › Change connection, then type the new key. ' +
    'Until that is done a tablet keeps recording taps — they wait in its outbox and are sent once it is ' +
    'reconnected — but nothing reaches this Sheet and the Tablet status tab reports it offline.\n\n' +
    'Do this if the key has been seen by anyone who should not have it.',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  var key = SM.newPairingKey(Math.random);
  PropertiesService.getScriptProperties().setProperty('PAIRING_KEY', key);
  ui.alert('New pairing key\n\n' + key +
    '\n\nGo to each tablet now: Manager › Change connection, then type this key. ' +
    'Do not email it, paste it into a chat, or leave it in a screenshot.\n\n' +
    '(ShiftMate › Show tablet connection details shows it again if you need it.)');
}

// ====================================================================== helpers
function configure_() {
  SM.setLocalParts(function (d) {
    var p = Utilities.formatDate(d, TZ, 'yyyy-MM-dd|u|H|m').split('|');
    return { date: p[0], dow: +p[1], hh: +p[2], mm: +p[3] };
  });
}
function sheet_(name) { return SpreadsheetApp.getActive().getSheetByName(name); }
/** First row with nothing in column A (checkbox columns don't count). */
function firstEmptyRow_(sh) {
  var a = sh.getRange(1, 1, sh.getMaxRows(), 1).getValues();
  for (var i = a.length - 1; i >= 0; i--) if (String(a[i][0]).trim()) return i + 2;
  return 1;
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function keyOk_(k) { return !!k && k === PropertiesService.getScriptProperties().getProperty('PAIRING_KEY'); }

function settings_() {
  var rows = sheet_(T.set).getDataRange().getValues();
  var s = {};
  rows.slice(1).forEach(function (r) { s[r[0]] = r[1]; });
  return {
    shopName: String(s['Shop name'] || 'Shop'),
    emails: String(s['Report email(s)'] || '').split(',').map(function (x) { return x.trim(); }).filter(String),
    folder: String(s['Drive folder'] || 'ShiftMate weekly reports'),
    offlineHours: Number(s['Tablet offline alert (hours)']) || 2,
  };
}

function employees_() {
  return sheet_(T.emp).getDataRange().getValues().slice(1)
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) {
      var pin = String(r[2]).trim();
      if (/^\d{1,3}$/.test(pin)) pin = ('000' + pin).slice(-4);   // a PIN typed as a number lost its leading zeros
      return { id: String(r[0]).trim(), name: String(r[1]).trim(), pin: pin,
               active: r[3] === true, manager: r[4] === true };
    });
}

function readLog_() {
  var sh = sheet_(T.log);
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, LOG_HEAD.length).getValues().map(function (r, i) {
    return { row: i + 2, event_id: String(r[0]), emp_id: String(r[1]).trim(), action: String(r[3]).trim(),
             time: r[4] instanceof Date ? r[4] : null, received: r[5] instanceof Date ? r[5] : null,
             edited: !!r[7], editedAt: r[8] instanceof Date ? r[8] : null,
             original: r[9] === '' ? undefined : r[9], note: String(r[10] || ''),
             tabletTime: r[11] instanceof Date ? r[11] : null };
  });
}

/**
 * Fill in Tablet time on a Sheet that was running before that column existed (M5b).
 *
 * Only rows the tablet wrote that no manager has touched — SM.tabletTimeBackfill decides,
 * and it is tested in Node. One write for the whole column, so repairing a year-old Sheet
 * is one operation rather than a thousand.
 */
function backfillTabletTime_(log) {
  var n = log.getLastRow() - 1;
  if (n < 1) return 0;
  var fill = SM.tabletTimeBackfill(readLog_());
  if (!fill.length) return 0;
  var rg = log.getRange(2, COL.tablet, n, 1);
  var col = rg.getValues();
  fill.forEach(function (f) { col[f.row - 2][0] = f.value; });
  rg.setValues(col);
  return fill.length;
}

function sha256Bytes_(s) { return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8); }

// ====================================================================== web app
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!keyOk_(p.key)) return json_({ ok: false, error: 'bad key' });
  configure_();
  var key = PropertiesService.getScriptProperties().getProperty('PAIRING_KEY');
  if (p.op === 'bootstrap') {
    var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    var log = readLog_();
    var todays = log.filter(function (ev) { return ev.time && Utilities.formatDate(ev.time, TZ, 'yyyy-MM-dd') === today; })
      .map(function (ev) { return { event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action, time: ev.time.toISOString() }; });
    return json_({
      ok: true, serverTime: new Date().toISOString(), shopName: settings_().shopName,
      employees: employees_().filter(function (x) { return x.active && /^\d{4}$/.test(x.pin); }).map(function (x) {
        return { id: x.id, name: x.name, manager: x.manager, pinHash: SM.pinHash(sha256Bytes_, key, x.id, x.pin) };
      }),
      today: todays,
      // anyone who forgot to clock out on an earlier day: the tablet cannot work this out
      // for itself (it only ever caches today), and a time a manager fixes in the Sheet
      // closes the shift and takes it off this list
      openShifts: SM.openShiftsBefore(log, today, OPEN_SHIFT_DAYS),
    });
  }
  return json_({ ok: true, serverTime: new Date().toISOString() });
}

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad json' }); }
  if (!keyOk_(body.key)) return json_({ ok: false, error: 'bad key' });
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(T.log);
    var n = sh.getLastRow() - 1;
    var have = {};
    if (n > 0) sh.getRange(2, 1, n, 1).getValues().forEach(function (r) { have[String(r[0])] = true; });
    var names = {};
    employees_().forEach(function (x) { names[x.id] = x.name; });
    var now = new Date();
    var rows = [], accepted = [];
    (body.events || []).slice().sort(function (a, b) { return String(a.tablet_time) < String(b.tablet_time) ? -1 : 1; })
      .forEach(function (ev) {
        if (!ev || !ev.event_id) return;
        accepted.push(ev.event_id);                    // already stored also counts as accepted
        if (have[ev.event_id] || SM.ACTIONS.indexOf(ev.action) < 0) return;
        have[ev.event_id] = true;
        var stamp = new Date(ev.tablet_time);
        // Time (E) is what the report reads and what a manager may correct; Tablet time (L) is
        // the same moment kept untouched, so a correction still knows what it replaced.
        rows.push([ev.event_id, ev.emp_id, names[ev.emp_id] || '', ev.action, stamp, now,
                   String(body.device || ''), '', '', '', '', stamp]);
      });
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, LOG_HEAD.length).setValues(rows);
    heartbeat_(String(body.device || 'tablet'), body.status || {}, now);
    return json_({ ok: true, accepted: accepted, inserted: rows.length });
  } finally {
    lock.releaseLock();
  }
}

function heartbeat_(device, st, now) {
  var sh = sheet_(T.tab);
  var vals = sh.getDataRange().getValues();
  var row = [device, now, Number(st.pending) || 0, st.oldest ? new Date(st.oldest) : '', st.persisted ? 'Yes' : 'No',
             String(st.version || ''), ''];
  for (var i = 1; i < vals.length; i++) {
    if (vals[i][0] === device) { row[6] = vals[i][6]; sh.getRange(i + 1, 1, 1, row.length).setValues([row]); return; }
  }
  sh.appendRow(row);
}

// ====================================================================== manager edits
/**
 * Audit every manager edit of the Time log, and fill in the housekeeping columns.
 *
 * **Neither `e.oldValue` nor `e.value` can be trusted here.** In the real Sheet (M5b) a Time
 * cell changed from 3:12 PM to 3:15 PM arrived with no old value and no new value at all —
 * the Audit row had both columns blank and Original value read "(empty)". Only text edits
 * (the Action column) come through. So:
 *
 *   Original value — a Time edit reads the **Tablet time** column, which the tablet wrote and
 *                    no manager edits; `e.oldValue` is only a fallback (SM.originalValue).
 *   New value      — read back off the sheet after the edit, as displayed, so it is formatted
 *                    exactly like the column the manager typed into.
 */
function onEditInstalled(e) {
  var r = e && e.range;
  if (!r || r.getSheet().getName() !== T.log || r.getRow() < 2) return;
  var c1 = r.getColumn(), c2 = c1 + r.getNumColumns() - 1;
  var touches = [COL.emp, COL.action, COL.time].some(function (c) { return c >= c1 && c <= c2; });
  if (!touches) return;
  var sh = r.getSheet();
  var who = (e.user && e.user.getEmail && e.user.getEmail()) || 'Manager';
  var now = new Date();
  var single = r.getNumRows() === 1 && r.getNumColumns() === 1;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    for (var row = r.getRow(); row < r.getRow() + r.getNumRows(); row++) {
      var rg = sh.getRange(row, 1, 1, LOG_HEAD.length);
      var vals = rg.getValues()[0];
      var disp = rg.getDisplayValues()[0];               // already the post-edit state: onEdit runs after
      if (!String(vals[COL.emp - 1]).trim() && !String(vals[COL.action - 1]).trim() && !vals[COL.time - 1]) continue;
      var id = String(vals[0]);
      var added = false;
      if (!id) {                                         // a row the manager added by hand
        added = true;
        id = 'manual-' + Utilities.getUuid();
        sh.getRange(row, COL.id).setValue(id);
        sh.getRange(row, COL.received, 1, 2).setValues([[now, 'Manual entry']]);
      }
      var empName = '';
      var emps = employees_();
      for (var k = 0; k < emps.length; k++) if (emps[k].id === String(vals[COL.emp - 1]).trim()) empName = emps[k].name;
      if (empName) sh.getRange(row, COL.name).setValue(empName);
      var oldV = SM.originalValue({ added: added, single: single, isTime: c1 === COL.time,
                                    tabletTime: disp[COL.tablet - 1], oldValue: e.oldValue }, serialAsTime_);
      if (vals[COL.orig - 1] === '') sh.getRange(row, COL.orig).setValue(oldV);
      sh.getRange(row, COL.by, 1, 2).setValues([[who, now]]);
      var action = String(vals[COL.action - 1]).trim();
      var field = c1 !== c2 ? 'Several fields'
        : c1 === COL.time ? (SM.FIELD[action] || action || 'Time') + ' time'
        : c1 === COL.action ? 'Action' : 'Employee ID';
      var newV = single ? disp[c1 - 1] : '(several cells changed)';
      sheet_(T.aud).appendRow([now, id, String(vals[COL.emp - 1]), field, oldV, newV, who]);
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * A spreadsheet date serial as a readable shop time — the one shape of `e.oldValue` that is
 * worth keeping when there is no Tablet time to fall back on. The serial carries a wall
 * clock with no zone, so it is read and printed as UTC: the digits come back unchanged.
 */
function serialAsTime_(n) {
  return Utilities.formatDate(new Date(Math.round((n - 25569) * 864e5)), 'UTC', 'EEE d MMM yyyy h:mm a');
}

// ====================================================================== timer
function tick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    configure_();
    var now = new Date();
    weeklyReports_(now);
    updatedReports_(now);
    tabletCheck_(now);
  } finally {
    lock.releaseLock();
  }
}

function ledger_() {
  return sheet_(T.rep).getDataRange().getValues().slice(1).map(function (r) {
    return { week: r[0] instanceof Date ? Utilities.formatDate(r[0], TZ, 'yyyy-MM-dd') : String(r[0]),
             version: Number(r[1]), status: String(r[2]), at: r[3] instanceof Date ? r[3] : null };
  });
}

function weeklyReports_(now) {
  var sent = ledger_().filter(function (l) { return l.status === 'SENT'; }).map(function (l) { return l.week; });
  var firstWeek = PropertiesService.getScriptProperties().getProperty('FIRST_WEEK') || SM.weekKeyOf(now);
  SM.weeksDue(now, sent, SEND_HOUR).filter(function (w) { return w >= firstWeek; }).forEach(function (week) {
    try {
      sendReport_(week, 1, false);
    } catch (err) {
      sheet_(T.rep).appendRow([week, 1, 'FAILED', now, '', '', String(err && err.message || err)]);
      failureAlert_(week, err, now);
    }
  });
}

function updatedReports_(now) {
  var led = ledger_().filter(function (l) { return l.status === 'SENT'; });
  var weeks = {};
  led.forEach(function (l) {
    var w = weeks[l.week] = weeks[l.week] || { maxV: 0, lastAt: null };
    if (l.version > w.maxV) w.maxV = l.version;
    if (!w.lastAt || l.at > w.lastAt) w.lastAt = l.at;
  });
  var recent = [SM.weekKeyOf(now), SM.addDays(SM.weekKeyOf(now), -7), SM.addDays(SM.weekKeyOf(now), -14)];
  var log = null;
  Object.keys(weeks).forEach(function (week) {
    if (recent.indexOf(week) < 0) return;
    log = log || readLog_();
    var days = SM.weekDays(week);
    var lastChange = null;
    log.forEach(function (ev) {
      if (!ev.time || days.indexOf(Utilities.formatDate(ev.time, TZ, 'yyyy-MM-dd')) < 0) return;
      [ev.received, ev.editedAt].forEach(function (t) { if (t && (!lastChange || t > lastChange)) lastChange = t; });
    });
    if (SM.updateDue(now, weeks[week].lastAt, lastChange, UPDATE_HOUR)) {
      try { sendReport_(week, weeks[week].maxV + 1, false); }
      catch (err) { sheet_(T.rep).appendRow([week, weeks[week].maxV + 1, 'FAILED', now, '', '', String(err && err.message || err)]); }
    }
  });
}

function failureAlert_(week, err, now) {
  var led = ledger_();
  if (led.some(function (l) { return l.week === week && l.status === 'ALERTED'; })) return;
  var fails = led.filter(function (l) { return l.week === week && l.status === 'FAILED'; }).length;
  if (fails < 4) return;                                    // about an hour of retries first
  var s = settings_();
  if (!s.emails.length) return;
  MailApp.sendEmail(s.emails.join(','), s.shopName + ' — ShiftMate weekly report could not be sent',
    'The weekly report for the week starting ' + week + ' has not been sent yet.\n\nLast error: ' +
    (err && err.message || err) + '\n\nShiftMate keeps retrying every 15 minutes. Check the Reports tab in the ShiftMate sheet.');
  sheet_(T.rep).appendRow([week, '', 'ALERTED', now, s.emails.join(', '), '', 'Failure alert sent']);
}

function tabletCheck_(now) {
  var hh = Number(Utilities.formatDate(now, TZ, 'H'));
  if (hh < ALERT_HOURS[0] || hh >= ALERT_HOURS[1]) return;
  var s = settings_();
  var sh = sheet_(T.tab);
  var vals = sh.getDataRange().getValues();
  for (var i = 1; i < vals.length; i++) {
    var last = vals[i][1];
    if (!(last instanceof Date)) continue;
    var stamp = last.toISOString();
    if ((now - last) / 36e5 < s.offlineHours || vals[i][6] === stamp || !s.emails.length) continue;
    MailApp.sendEmail(s.emails.join(','), s.shopName + ' — ShiftMate tablet is offline',
      'The ShiftMate tablet "' + vals[i][0] + '" has not been in touch since ' +
      Utilities.formatDate(last, TZ, 'EEE d MMM h:mm a') + '.\n\nStaff can keep using it — taps are saved on the tablet ' +
      'and sent when it reconnects. Please check the shop Wi-Fi and that the tablet is on and charging.');
    sh.getRange(i + 1, 7).setValue(stamp);
  }
}

// ====================================================================== reports
function sendTestReport() {
  configure_();
  var url = sendReport_(SM.weekKeyOf(new Date()), 1, true);
  SpreadsheetApp.getUi().alert('Test report sent to ' + settings_().emails.join(', ') + '\n\nDrive copy: ' + url);
}

function resendLastWeek() {
  configure_();
  var week = SM.addDays(SM.weekKeyOf(new Date()), -7);
  var maxV = 0;
  ledger_().forEach(function (l) { if (l.week === week && l.status === 'SENT' && l.version > maxV) maxV = l.version; });
  var url = sendReport_(week, maxV + 1, false);
  SpreadsheetApp.getUi().alert('Report for week starting ' + week + ' sent (v' + (maxV + 1) + ').\n\nDrive copy: ' + url);
}

function weekLabel_(week) {
  var mon = Utilities.parseDate(week, TZ, 'yyyy-MM-dd');
  var sun = Utilities.parseDate(SM.addDays(week, 6), TZ, 'yyyy-MM-dd');
  return Utilities.formatDate(mon, TZ, 'EEE d MMM') + ' – ' + Utilities.formatDate(sun, TZ, 'EEE d MMM yyyy');
}

/** Build, export, upload and email one week's report. Returns the Drive file URL. */
function sendReport_(week, version, isTest) {
  var s = settings_();
  if (!s.emails.length) throw new Error('No report email set on the Settings tab.');
  var days = SM.weekDays(week);
  var emps = employees_();
  var log = readLog_().filter(function (ev) { return ev.time && days.indexOf(Utilities.formatDate(ev.time, TZ, 'yyyy-MM-dd')) >= 0; });
  var shifts = SM.buildShifts(log);
  var ids = {};
  log.forEach(function (ev) { ids[ev.event_id] = ev; });
  var audit = sheet_(T.aud).getDataRange().getValues().slice(1)
    .filter(function (r) { return ids[String(r[1])]; })
    .map(function (r) {
      return { changedAt: r[0], emp_id: String(r[2]), field: r[3], oldValue: r[4], newValue: r[5], by: r[6],
               reason: ids[String(r[1])].note };
    });
  var meta = { shopName: s.shopName, weekLabel: weekLabel_(week), version: version,
               generatedLabel: Utilities.formatDate(new Date(), TZ, 'EEE d MMM yyyy, h:mm a') };
  var model = SMReport.buildReportModel({ SM: SM, meta: meta, employees: emps, shifts: shifts, audit: audit });

  var base = (isTest ? 'TEST_' : '') + 'ShiftMate_Weekly_Report_' + week + '_to_' + days[6] + (version > 1 ? '_v' + version : '');
  var blob = renderXlsx_(model, base);

  // Drive first (replacing a same-named copy, so a retry never makes duplicates), then email.
  var folders = DriveApp.getFoldersByName(s.folder);
  var folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(s.folder);
  var same = folder.getFilesByName(blob.getName());
  while (same.hasNext()) same.next().setTrashed(true);
  var file = folder.createFile(blob);

  var incomplete = shifts.filter(function (x) { return SM.shiftStatus(x).indexOf('Incomplete') === 0; }).length;
  var subject = (isTest ? '[TEST] ' : '') + s.shopName + ' — weekly hours report, ' + meta.weekLabel + (version > 1 ? ' (updated v' + version + ')' : '');
  var body = 'Hi,\n\nAttached is the ShiftMate hours report for ' + meta.weekLabel + '.\n\n' +
    '• Shifts recorded: ' + shifts.length + '\n' +
    '• Need checking (No entry): ' + incomplete + '\n' +
    (version > 1 ? '• This is an updated report: times were added or corrected after the earlier version.\n' : '') +
    '\nA copy is saved in Google Drive: ' + file.getUrl() + '\n\n— ShiftMate';
  MailApp.sendEmail({ to: s.emails.join(','), subject: subject, body: body, attachments: [blob] });

  sheet_(T.rep).appendRow([week, version, isTest ? 'TEST' : 'SENT', new Date(), s.emails.join(', '), file.getUrl(), '']);
  return file.getUrl();
}

/** Write the report model into a temporary Google Sheet, export it as .xlsx, then delete it. */
function renderXlsx_(model, baseName) {
  var ss = SpreadsheetApp.create(baseName);
  ss.setSpreadsheetTimeZone(TZ);
  try {
    var first = ss.getSheets()[0];
    model.sheets.forEach(function (m, idx) {
      var sh = idx === 0 ? first.setName(m.name) : ss.insertSheet(m.name);
      var width = Math.max.apply(null, m.rows.map(function (r) { return r.length; }).concat([m.widths.length]));
      var H = m.rows.length;
      var V = [], BG = [], FC = [], FW = [], FS = [], NT = [], AL = [], WR = [], SZ = [];
      m.rows.forEach(function (row) {
        var v = [], bg = [], fc = [], fw = [], fs = [], nt = [], al = [], wr = [], sz = [];
        for (var c = 0; c < width; c++) {
          var x = row[c];
          if (typeof x === 'string') x = { v: x };
          x = x || { v: '' };
          var val = x.v;
          if (val && val.$day) val = Utilities.parseDate(val.$day, TZ, 'yyyy-MM-dd');
          v.push(val === undefined || val === null ? '' : val);
          bg.push(x.bg || '#FFFFFF'); fc.push(x.fc || '#000000'); fw.push(x.bold ? 'bold' : 'normal');
          fs.push(x.italic ? 'italic' : 'normal'); nt.push(x.note || ''); al.push(x.align || 'left');
          wr.push(!!x.wrap); sz.push(x.size || 10);
        }
        V.push(v); BG.push(bg); FC.push(fc); FW.push(fw); FS.push(fs); NT.push(nt); AL.push(al); WR.push(wr); SZ.push(sz);
      });
      var rg = sh.getRange(1, 1, H, width);
      rg.setValues(V).setBackgrounds(BG).setFontColors(FC).setFontWeights(FW).setFontStyles(FS)
        .setNotes(NT).setHorizontalAlignments(AL).setWraps(WR).setFontSizes(SZ).setFontFamily('Arial')
        .setVerticalAlignment('middle');
      m.rows.forEach(function (row, r) {
        row.forEach(function (x, c) { if (x && x.fmt) sh.getRange(r + 1, c + 1).setNumberFormat(x.fmt); });
      });
      (m.merges || []).forEach(function (g) { sh.getRange(g[0], g[1], g[2], g[3]).merge(); });
      m.widths.forEach(function (w, i) { sh.setColumnWidth(i + 1, Math.round(w * 7 + 10)); });
      if (m.freeze) { sh.setFrozenRows(m.freeze.rows || 0); sh.setFrozenColumns(m.freeze.cols || 0); }
      if (m.headerHeight) sh.setRowHeight(m.headerHeight.row, m.headerHeight.px);
      sh.setHiddenGridlines(true);
    });
    SpreadsheetApp.flush();
    var res = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + ss.getId() + '/export?format=xlsx',
      { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('xlsx export failed: HTTP ' + res.getResponseCode());
    return res.getBlob().setName(baseName + '.xlsx');
  } finally {
    DriveApp.getFileById(ss.getId()).setTrashed(true);
  }
}

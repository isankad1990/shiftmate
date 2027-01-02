/**
 * ShiftMate Stage 1 — Google Apps Script backend (bound to the client's Google Sheet).
 *
 * Roles (docs/M6-PLAN.md): staff tap a 4-digit PIN and clock in and out; managers (the shop owner
 * and their managers) use a 6-digit PIN; the ShiftMate admin is Isanka, who has this Sheet and the
 * admin screen on the shop tablet. "Owner" in older notes means the ShiftMate admin.
 *
 * Tabs (created by ShiftMate › Set up sheets):
 *   Employees      staff are added here: ID, name, PIN (4 digits staff / 6 managers), active, manager
 *   Time log       one row per tap from the tablet; managers fix or add times here. The last
 *                  column, Tablet time, is what the tablet recorded and is never edited —
 *                  it is the "Original value" when a manager corrects a time (see onEditInstalled)
 *   Settings       shop name, report email(s), Drive folder, offline alert
 *   Reports        ledger of reports sent (so each week is sent exactly once)
 *   Audit          every manager edit to the Time log
 *   Tablet status  last heartbeat from each device
 *   Devices        a rendered VIEW of the device registry (the script property is the truth)
 *
 * Web app (Deploy › Web app, Execute as: Me, Who has access: Anyone):
 *   POST {op, token, auth{empId,pin}, key, requestId, payload}   every operation, including reads
 *        op: health | bootstrap | events | connectTablet | claimTablet | adminSignIn | managerSignIn
 *   LEGACY, for an rc3 tablet that has not upgraded yet (turned off with LEGACY_KEY_POSTS):
 *   GET  ?key=…                health check: {ok:true} (also what Set web app link… calls)
 *   GET  ?key=…&op=bootstrap   employees (PINs hashed with the pairing key), today's taps
 *   POST {key, device, events[], status{}}   store taps (deduplicated) + heartbeat
 *
 * Script Properties:
 *   PAIRING_KEY           the ShiftMate admin's 8-digit key. NEVER stored on a device: a tablet
 *                         types it once to get a token, and the admin screen asks again each time.
 *   PIN_SALT              per-shop salt for pinHash. NOT a secret (it is sent in bootstrap); it is
 *                         what makes every cached hash worthless when the pairing key is rotated.
 *   DEVICE_PEPPER         peppers the stored token hashes. A real secret; never leaves the Sheet.
 *   DEVICES               the device registry (JSON). One active shop tablet; several managers.
 *   PIN_LOCKS, REQ_SEEN, RATE   the 3-strike lockouts, seen requestIds, rate-limit counters.
 *   MANAGER_DEVICE_LIMIT  how many manager devices this shop may have (default 5).
 *   TRIAL_END             last day of the trial, shop-local 'YYYY-MM-DD'. NO PROPERTY = NO LIMIT,
 *                         which is both the licensed state and a Sheet where none was ever set.
 *   LEGACY_KEY_POSTS      'on' until the shop tablet has upgraded and claimed its registration.
 *   WEB_APP_URL           the deployed web app link, pasted in and health-checked (see
 *                         showConnection for why it is not read back from Apps Script).
 *   FIRST_WEEK            stops reports for weeks before ShiftMate was installed.
 *
 * Timer (installed by setup): tick() every 15 min sends the weekly report after Sunday 10 pm,
 * an updated report the next morning if data changed, and offline alerts.
 */
var TZ = 'Pacific/Auckland';
var SEND_HOUR = 22;          // Sunday 10 pm
var UPDATE_HOUR = 7;         // updated report: next morning from 7 am
var ALERT_HOURS = [7, 19];   // only send tablet-offline alerts between 7 am and 7 pm
var OPEN_SHIFT_DAYS = 14;    // bootstrap: how far back to look for shifts with no Out
var T = { emp: 'Employees', log: 'Time log', set: 'Settings', rep: 'Reports', aud: 'Audit',
          tab: 'Tablet status', dev: 'Devices' };
// Tablet status: 'Device type' and 'Device id' are APPENDED (M6-0). Every earlier column keeps its
// position, for the same reason Tablet time went on the end of the Time log.
var TAB_HEAD = ['Device', 'Last seen', 'Waiting to send', 'Oldest waiting', 'Storage protected',
                'App version', 'Alerted for', 'Device type', 'Device id'];
var DEV_HEAD = ['Device id', 'Type', 'Name', 'For (employee)', 'Connected', 'Last seen',
                'App version', 'Status', 'Pre-token'];
var DEVICES_NOTE = 'A view of the device registry. ShiftMate rewrites it each time a device reports in, ' +
  'so Last seen and App version here are live — about every 5 minutes from an idle tablet.\n\n' +
  'Editing this tab changes nothing: the registry itself is kept in the script, not here. To remove ' +
  'a device use ShiftMate › Devices › Remove a device…';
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
  var ui = SpreadsheetApp.getUi();
  ui.createMenu('ShiftMate')
    .addItem('Set up / repair sheets and timers', 'setup')
    .addItem('Set web app link…', 'setWebAppUrl')
    .addItem('Show tablet connection details', 'showConnection')
    .addSeparator()
    .addSubMenu(ui.createMenu('Devices')
      .addItem('Show devices', 'showDevices')
      .addItem('Remove a device…', 'removeDevice')
      .addItem('Set manager device limit…', 'setDeviceLimit'))
    .addSeparator()
    .addItem('Set trial end date…', 'setTrialEnd')
    .addItem('Clear trial (licensed)', 'clearTrialEnd')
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
  var emp = mk(T.emp, ['Employee ID', 'Name', 'PIN (4 digits, managers 6)', 'Active', 'Manager']);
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
    ['ShiftMate contact email', '', 'Shown on a device when the trial has ended. The ShiftMate address, not the shop\'s.'],
    ['ShiftMate contact phone', '', 'Shown beside it, so a shop can ring instead of emailing.'],
    ['Report schedule', 'Every Sunday 10:00 pm (Mon–Sun week)', 'Fixed.'],
  ];
  var have = set.getRange(1, 1, set.getLastRow(), 1).getValues().map(function (r) { return r[0]; });
  defaults.forEach(function (d) { if (have.indexOf(d[0]) < 0) set.appendRow(d); });
  set.setColumnWidths(1, 1, 220); set.setColumnWidths(2, 1, 300); set.setColumnWidths(3, 1, 420);
  // A phone number is not a number: 0284… typed into a plain cell becomes 284…, and the leading
  // zero is gone for good. Format that one value cell as text, like the PIN column on Employees.
  // (A number already stored there cannot be repaired by formatting — the digit is not there any
  // more — so docs/DEPLOY.md says to retype it with a leading apostrophe.)
  var keys = set.getRange(1, 1, set.getLastRow(), 1).getValues().map(function (r) { return String(r[0]); });
  var phoneRow = keys.indexOf('ShiftMate contact phone');
  if (phoneRow >= 0) set.getRange(phoneRow + 1, 2).setNumberFormat('@');

  mk(T.rep, ['Week (Mon)', 'Version', 'Status', 'At', 'Sent to', 'Drive file', 'Error']);
  mk(T.aud, ['Changed at', 'event_id', 'Employee ID', 'Field', 'Old value', 'New value', 'Changed by']);
  mk(T.tab, TAB_HEAD);
  var dev = mk(T.dev, DEV_HEAD);
  dev.getRange(1, 1).setNote(DEVICES_NOTE);
  dev.setColumnWidths(1, DEV_HEAD.length, 150);
  dev.getRange('E:F').setNumberFormat(TIME_FMT);     // set once here, not on every heartbeat
  ['Sheet1'].forEach(function (n) { var s = ss.getSheetByName(n); if (s && ss.getSheets().length > 1 && s.getLastRow() === 0) ss.deleteSheet(s); });

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FIRST_WEEK')) {          // never send reports for weeks before ShiftMate was installed
    configure_();
    props.setProperty('FIRST_WEEK', SM.weekKeyOf(new Date()));
  }
  if (!props.getProperty('PAIRING_KEY')) {
    props.setProperty('PAIRING_KEY', SM.newPairingKey(Math.random));
  }
  // M6-0. PIN_SALT replaces the pairing key as the pinHash salt, so no device has to store the
  // key (docs/M6-PLAN.md "Change A"). DEVICE_PEPPER is a real secret and never leaves this Sheet.
  if (!props.getProperty('PIN_SALT')) {
    props.setProperty('PIN_SALT', SM.newPinSalt(Utilities.getUuid, sha256Bytes_));
  }
  if (!props.getProperty('DEVICE_PEPPER')) {
    props.setProperty('DEVICE_PEPPER', SM.hexDigest(sha256Bytes_, Utilities.getUuid() + '|' + Utilities.getUuid()));
  }
  if (!props.getProperty('MANAGER_DEVICE_LIMIT')) props.setProperty('MANAGER_DEVICE_LIMIT', '5');
  if (!props.getProperty('LEGACY_KEY_POSTS')) props.setProperty('LEGACY_KEY_POSTS', 'on');
  renderDevicesTab_();
  // a Sheet that heartbeat before this fix has two rows for the same tablet: heal it now rather
  // than making the owner wait for the next heartbeat to do it
  healTabletStatus_();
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
  // The pairing key is NOT logged. It is the one secret in the system and an execution log is
  // readable long afterwards (docs/M6-PLAN.md §2.8). Read it from Show tablet connection details.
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
    '\n\nType both into the tablet (Connect this tablet). The tablet uses the key once to connect ' +
    'and does not keep it, so you will be asked for it again whenever the ShiftMate admin screen is ' +
    'opened.\n\nNever email the key, paste it into a chat, or leave it in a screenshot.');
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
 * Make a new pairing key, and a new PIN_SALT with it.
 *
 * Rotating both in one action is what makes the stolen-tablet runbook short: the key stops working
 * at once, and because PIN_SALT changes, every pinHash a device has cached is worthless too — a
 * thief who copied the staff list off a stolen tablet has nothing left to test PINs against. Every
 * device must reconnect and take a fresh staff list, which is what rotating the key already meant.
 */
function changePairingKey() {
  var ui = SpreadsheetApp.getUi();
  var answer = ui.alert('Change the pairing key?',
    'A new 8-digit key is made now and the old one stops working at once. The PIN salt is changed ' +
    'at the same time, so every PIN hash saved on a device becomes useless — which is the point if a ' +
    'tablet has been lost or stolen.\n\n' +
    'Every device must then be connected again, and will take a fresh staff list. Until that is done ' +
    'the shop tablet keeps recording taps — they wait in its outbox and are sent once it is ' +
    'reconnected — but nothing reaches this Sheet and the Tablet status tab reports it offline.\n\n' +
    'Do this if the key has been seen by anyone who should not have it, or if a device is missing.',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  var key = SM.newPairingKey(Math.random);
  withLock_(function () {
    setProp_('PAIRING_KEY', key);
    setProp_('PIN_SALT', SM.newPinSalt(Utilities.getUuid, sha256Bytes_));
  });
  ui.alert('New pairing key\n\n' + key +
    '\n\nGo to each device now and connect it again with this key. ' +
    'Do not email it, paste it into a chat, or leave it in a screenshot.\n\n' +
    'The PIN salt was changed too, so every device will take a fresh staff list.\n\n' +
    '(ShiftMate › Show tablet connection details shows the key again if you need it.)');
}

// ====================================================================== the trial
/** Where the shop is in its trial right now. No TRIAL_END property means no limit. */
function trial_() {
  configure_();
  return SM.trialStatus(prop_('TRIAL_END'), new Date());
}

/** The trial as `bootstrap` sends it: plain values, with the contact a locked screen shows. */
function trialPayload_() {
  var t = trial_();
  return { endDate: t.endDate, endsAt: t.endsAt ? t.endsAt.toISOString() : null,
           daysLeft: t.daysLeft, locked: t.locked, lastWeek: t.lastWeek,
           contact: settings_().contact };
}

/**
 * Set the last day of the trial. Shop-local date, and the trial runs to the END of it, so the
 * confirm says the day in words — "ends at the end of Friday 29 January 2027" is checkable in a way
 * that a bare 2027-01-29 is not.
 */
function setTrialEnd() {
  var ui = SpreadsheetApp.getUi();
  configure_();
  var current = prop_('TRIAL_END');
  var res = ui.prompt('Set trial end date',
    'The last day the shop can use ShiftMate, as YYYY-MM-DD (for example 2027-01-29).\n\n' +
    'The trial runs to the END of that day, shop time.\n\n' +
    (current ? 'Now: ' + current + '\n\n' : 'No trial date is set, so there is no limit.\n\n') +
    'Type the date:', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var key = String(res.getResponseText() || '').trim();
  var status = SM.trialStatus(key, new Date());
  if (!status.endDate) {
    ui.alert('That is not a date.\n\nIt must look like 2027-01-29 — four digits, two, two. ' +
      'Nothing was changed.');
    return;
  }
  var label = Utilities.formatDate(status.endsAt, TZ, 'EEEE d MMMM yyyy');
  var answer = ui.alert('Set the trial end date?',
    'The trial will end at the end of ' + label + ' (' + status.endDate + ').\n\n' +
    (status.locked
      ? 'That is in the PAST, so every device of this shop will lock as soon as it hears about it. ' +
        'Taps made before that moment are still accepted and still reach the Time log.\n\n'
      : 'Days left from today: ' + status.daysLeft + '.\n\n') +
    'Managers will see the date and the days left; staff see nothing until it locks.',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  withLock_(function () { setProp_('TRIAL_END', status.endDate); });
  var contact = settings_().contact;
  ui.alert('Trial end date set: ' + label + '.\n\n' +
    (contact.email || contact.phone
      ? 'A locked device will show ' + [contact.email, contact.phone].filter(String).join(' · ') + '.'
      : 'WARNING: no ShiftMate contact email or phone is set on the Settings tab, so a locked ' +
        'device cannot tell the shop who to contact. Fill those two rows in.') +
    '\n\nEach device picks this up at its next staff-list refresh (within 10 minutes).');
}

/** Remove the limit: the shop has bought ShiftMate. */
function clearTrialEnd() {
  var ui = SpreadsheetApp.getUi();
  var current = prop_('TRIAL_END');
  if (!current) {
    ui.alert('There is no trial date set, so this shop already has no limit.');
    return;
  }
  var answer = ui.alert('Clear the trial?',
    'The trial date ' + current + ' will be removed and this shop will have no limit.\n\n' +
    'Any device that has locked itself unlocks at its next staff-list refresh, and anything it has ' +
    'been holding back is sent then.', ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  withLock_(function () { props_().deleteProperty('TRIAL_END'); });
  ui.alert('Trial cleared. This shop now has no limit.');
}

// ====================================================================== devices
/**
 * Rewrite the Devices tab from the registry. A view: the script property is the truth.
 *
 * Called on every heartbeat as well as from the menu, so that Last seen and App version are live
 * rather than only correct after someone runs *Show devices* (Isanka, 31 Dec 2026 — they stayed
 * empty through two syncs). It is two Sheets calls on a tab with a handful of rows, next to the
 * Time log read that the same request is already doing, so the cost does not show. The column
 * formats are set once by Set up / repair instead of here.
 */
function renderDevicesTab_() {
  var sh = sheet_(T.dev);
  if (!sh) return;
  var rows = SM.renderDevices(devices_(), new Date());
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, DEV_HEAD.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, DEV_HEAD.length).setValues(rows);
}

function showDevices() {
  renderDevicesTab_();
  var list = devices_();
  var tablets = SM.activeDevices(list, 'shop_tablet');
  var managers = SM.activeDevices(list, 'manager');
  SpreadsheetApp.getUi().alert('Devices\n\n' +
    'Shop tablet: ' + (tablets.length ? tablets[0].name + (tablets[0].legacy ? ' (old app, no token yet)' : '') : 'none connected') + '\n' +
    'Manager devices: ' + managers.length + ' of ' + managerDeviceLimit_() + '\n\n' +
    'The Devices tab shows them all, and ShiftMate keeps it up to date by itself every time a ' +
    'device reports in — this menu item is only here for when you want to look now. It is a view: ' +
    'to remove a device, use ShiftMate › Devices › Remove a device…');
}

/**
 * Revoke one device. Its next request answers REVOKED, so the app can say so plainly instead of
 * looking broken. Removing a manager device never touches the shop tablet.
 */
function removeDevice() {
  var ui = SpreadsheetApp.getUi();
  renderDevicesTab_();
  var res = ui.prompt('Remove a device',
    'Type the Device id to remove (the first column of the Devices tab, e.g. D2).\n\n' +
    'That device stops working at once. If it is the shop tablet, anything still waiting on it is ' +
    'only sent if it is connected again.', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var id = String(res.getResponseText() || '').trim().toUpperCase();
  var list = devices_(), found = null;
  list.forEach(function (d) { if (String(d.id).toUpperCase() === id) found = d; });
  if (!found) {
    ui.alert('No device has the id "' + id + '". Nothing was removed.');
    return;
  }
  if (found.revokedAt) {
    ui.alert(found.id + ' (' + found.name + ') was already removed.');
    return;
  }
  // under the lock, and re-read there: a sync in flight must not write this row back as it was
  var removed = withLock_(function () {
    var fresh = devices_(), row = null;
    fresh.forEach(function (d) { if (String(d.id).toUpperCase() === id) row = d; });
    if (!row || row.revokedAt) return null;
    row.revokedAt = new Date().toISOString();
    setDevices_(fresh);
    renderDevicesTab_();
    return row;
  });
  if (!removed) {
    ui.alert(found.id + ' (' + found.name + ') is already removed.');
    return;
  }
  ui.alert('Removed ' + found.id + ' — ' + found.name + '.\n\n' +
    (found.kind === 'shop_tablet'
      ? 'This shop now has no shop tablet. Connect one with the pairing key.'
      : 'The shop tablet and the other manager devices are unaffected.'));
}

/** How many manager devices this shop may have. A licensing setting: the Sheet only. */
function setDeviceLimit() {
  var ui = SpreadsheetApp.getUi();
  var inUse = SM.activeDevices(devices_(), 'manager').length;
  var res = ui.prompt('Manager device limit',
    'How many manager devices may this shop have?\n\nNow: ' + managerDeviceLimit_() +
    ' (in use: ' + inUse + ')\n\nThe shop tablet is not counted — there is always exactly one of those.',
    ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var n = Number(String(res.getResponseText() || '').trim());
  if (!isFinite(n) || n < 1 || n !== Math.floor(n)) {
    ui.alert('That is not a whole number of devices. Nothing was changed.');
    return;
  }
  withLock_(function () { setProp_('MANAGER_DEVICE_LIMIT', n); });
  ui.alert('Manager device limit is now ' + n + '.' +
    (n < inUse ? '\n\nThis shop already has ' + inUse + ' connected. None is cut off — but no more can be added until some are removed.' : ''));
}

// ====================================================================== the script lock
/**
 * Run `fn` with the script lock held. Re-entrant, so a function that needs the lock can be called
 * from one that already has it without a second waitLock (which would block on itself: getScriptLock
 * hands back a new Lock object each time, and the lock belongs to the execution).
 *
 * EVERY read-modify-write of a script property goes through this. They are all
 * read-then-write-the-whole-value, so two requests overlapping lose one of the two changes - and for
 * DEVICES that cost a revoke: a sync in flight wrote back the row it had read before the lock and
 * quietly undid a *Remove a device…* (Isanka, 1 Jan 2027). The same shape was in PIN_LOCKS (a lost
 * wrong-PIN attempt weakens the 3-strike lockout), RATE (likewise the pairing-key freeze) and
 * REQ_SEEN (a lost requestId means a retried write runs twice).
 */
var LOCK_DEPTH_ = 0;
function withLock_(fn) {
  if (LOCK_DEPTH_ > 0) {
    LOCK_DEPTH_++;
    try { return fn(); } finally { LOCK_DEPTH_--; }
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  LOCK_DEPTH_ = 1;
  try {
    return fn();
  } finally {
    LOCK_DEPTH_ = 0;
    lock.releaseLock();
  }
}

/**
 * The same, but a pass that cannot get the lock in `ms` gives up instead of queueing — which is what
 * a 15-minute timer wants: there will be another one along shortly, and two overlapping report runs
 * would be worse than a skipped one. Returns `skipped` when it did not run.
 */
function withTryLock_(ms, fn) {
  if (LOCK_DEPTH_ > 0) {
    LOCK_DEPTH_++;
    try { return fn(); } finally { LOCK_DEPTH_--; }
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(ms)) return 'skipped';
  LOCK_DEPTH_ = 1;
  try {
    return fn();
  } finally {
    LOCK_DEPTH_ = 0;
    lock.releaseLock();
  }
}

// ====================================================================== script properties
function props_() { return PropertiesService.getScriptProperties(); }
function prop_(k) { return props_().getProperty(k); }
function setProp_(k, v) { props_().setProperty(k, String(v)); }

/** A JSON script property, with its default when it is missing or unreadable. */
function jsonProp_(k, dflt) {
  var raw = prop_(k);
  if (!raw) return dflt;
  try { return JSON.parse(raw); } catch (err) { return dflt; }
}
function setJsonProp_(k, v) { setProp_(k, JSON.stringify(v)); }

function devices_() { return jsonProp_('DEVICES', []); }
function setDevices_(list) { setJsonProp_('DEVICES', list || []); }
function pinSalt_() { return prop_('PIN_SALT') || ''; }
function pepper_() { return prop_('DEVICE_PEPPER') || ''; }
function strictManagerPins_() { return prop_('MANAGER_PIN_STRICT') === 'true'; }
function managerDeviceLimit_() { return Number(prop_('MANAGER_DEVICE_LIMIT')) || 5; }
function legacyPostsOn_() { return (prop_('LEGACY_KEY_POSTS') || 'on') !== 'off'; }

/**
 * Save a device row by id, replacing it in place, under the lock.
 *
 * Only for a row built INSIDE the lock (connecting, claiming, revoking). To record that a device has
 * been heard from, use touchDevice_, which re-reads and patches three fields - writing a whole row
 * that was read earlier is how a revoke got lost.
 */
function saveDevice_(dev) {
  return withLock_(function () {
    var list = devices_();
    var found = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === dev.id) { list[i] = dev; found = true; }
    }
    if (!found) list.push(dev);
    setDevices_(list);
    return dev;
  });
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
function keyOk_(k) { return !!k && k === prop_('PAIRING_KEY'); }

/** One plain sentence per error code — the app may show these as they stand. */
var MESSAGES = {
  BAD_OP: 'This ShiftMate Sheet does not know that operation. It may need a new version deployed.',
  BAD_TOKEN: 'This device is not connected to ShiftMate. Connect it again.',
  REVOKED: 'ShiftMate removed this device. Ask ShiftMate to connect it again.',
  WRONG_DEVICE_KIND: 'This device cannot do that.',
  BAD_KEY: 'That pairing key was not accepted.',
  BAD_PIN: 'That PIN didn’t match.',
  PIN_LOCKED: 'Sign-in locked for 1 minute.',
  PIN_LENGTH: 'That PIN is the wrong length.',
  NOT_MANAGER: 'That person is not a manager.',
  NOT_FOUND: 'ShiftMate could not find that person.',
  SHOP_TABLET_EXISTS: 'This shop already has a shop tablet.',
  DEVICE_LIMIT: 'This shop has as many manager devices as its licence allows.',
  FROZEN: 'Too many wrong tries. Try again later.',
  BAD_REQUEST_ID: 'That request was missing its requestId.',
  TRIAL_ENDED: 'ShiftMate\'s trial for this shop has ended. Contact ShiftMate to keep using it.',
  LEGACY_OFF: 'This tablet is running an old version of the app and can no longer connect.',
};

function fail_(op, code, extra) {
  var out = { ok: false, op: op || null, error: code, message: MESSAGES[code] || code };
  Object.keys(extra || {}).forEach(function (k) { out[k] = extra[k]; });
  return json_(out);
}

function done_(op, data, requestId) {
  return json_({ ok: true, op: op || null, serverTime: new Date().toISOString(),
                 requestId: requestId || null, data: data || {} });
}

/**
 * The Settings tab as plain values — except the two ShiftMate contact rows, which are read as they
 * are DISPLAYED.
 *
 * A phone number typed as 0284… is a number to Sheets, and a number has no leading zero: the cell
 * then holds 284… and that is what a locked tablet would have shown the shop (Isanka, 1 Jan 2027).
 * The display value is what a person sees in the cell, so that is what gets sent. *Set up / repair*
 * also formats the cell as plain text, which stops it happening to anything typed from then on.
 */
function settings_() {
  var rg = sheet_(T.set).getDataRange();
  var rows = rg.getValues();
  var shown = rg.getDisplayValues();
  var s = {};
  var d = {};
  rows.slice(1).forEach(function (r, i) {
    s[r[0]] = r[1];
    d[r[0]] = shown[i + 1][1];
  });
  return {
    shopName: String(s['Shop name'] || 'Shop'),
    emails: String(s['Report email(s)'] || '').split(',').map(function (x) { return x.trim(); }).filter(String),
    folder: String(s['Drive folder'] || 'ShiftMate weekly reports'),
    offlineHours: Number(s['Tablet offline alert (hours)']) || 2,
    // what a locked device shows a stranded shop assistant: deliberately NOT Report email(s),
    // which is where the weekly report goes (the ShiftMate admin account)
    contact: { name: 'ShiftMate',
               email: String(d['ShiftMate contact email'] || '').trim(),
               phone: String(d['ShiftMate contact phone'] || '').trim() },
  };
}

function employees_() {
  return sheet_(T.emp).getDataRange().getValues().slice(1)
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) {
      var pin = String(r[2]).trim();
      // A PIN typed as a number lost its leading zeros. Column C is formatted as text by
      // Set up / repair, so this only bites on a hand-typed sheet: 1-3 digits is a 4-digit PIN,
      // and 5 digits on a manager is a 6-digit one. A 6-digit manager PIN typed as a number with
      // two leading zeros is genuinely ambiguous with a 4-digit one and is left alone.
      if (/^\d{1,3}$/.test(pin)) pin = ('000' + pin).slice(-4);
      else if (/^\d{5}$/.test(pin) && r[4] === true) pin = '0' + pin;
      return { id: String(r[0]).trim(), name: String(r[1]).trim(), pin: pin,
               active: r[3] === true, manager: r[4] === true };
    });
}

/** One employee by id, or null. */
function employee_(empId) {
  var found = null;
  employees_().forEach(function (x) { if (x.id === String(empId || '').trim()) found = x; });
  return found;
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
/**
 * LEGACY ONLY (docs/M6-PLAN.md §2.7). An rc3 tablet reads the staff list with
 * `GET ?key=…&op=bootstrap` and the pairing key in the query string, and salts pinHash with that
 * key. Both are kept working, unchanged, until the tablet has upgraded — turned off by setting
 * LEGACY_KEY_POSTS to 'off'. Set web app link… also calls the health check here.
 *
 * Everything else is a POST, with every secret in the body and none in a URL.
 */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!keyOk_(p.key)) return json_({ ok: false, error: 'bad key' });
  configure_();
  if (p.op === 'bootstrap') {
    if (!legacyPostsOn_()) return json_({ ok: false, error: 'bad key' });
    return json_(bootstrapData_(prop_('PAIRING_KEY'), SM.ALGO_LEGACY, { legacy: true }));
  }
  return json_({ ok: true, serverTime: new Date().toISOString() });
}

/**
 * The staff list and today's taps.
 *
 * `salt` is what pinHash is salted with and `algo` says which it was: the pairing key for an rc3
 * tablet ('sha256-v1'), PIN_SALT for everything since M6-0 ('sha256-salt-v2'). The app reads
 * policy.pinAlgo and picks the matching verifier, so the two can coexist with no flag day.
 */
function bootstrapData_(salt, algo, opts) {
  var options = opts || {};
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var log = readLog_();
  var strict = strictManagerPins_();
  var todays = log.filter(function (ev) { return ev.time && Utilities.formatDate(ev.time, TZ, 'yyyy-MM-dd') === today; })
    .map(function (ev) { return { event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action, time: ev.time.toISOString() }; });
  var out = {
    ok: true, serverTime: new Date().toISOString(), shopName: settings_().shopName,
    employees: employees_().filter(function (x) { return x.active && SM.pinUsable(x, strict); }).map(function (x) {
      var shape = SM.pinShape(x, strict);
      return { id: x.id, name: x.name, manager: x.manager,
               pinLength: shape.length, pinNeedsUpgrade: shape.needsUpgrade,
               pinHash: SM.pinHashFor(algo, sha256Bytes_, salt, x.id, x.pin) };
    }),
    today: todays,
    // anyone who forgot to clock out on an earlier day: the tablet cannot work this out
    // for itself (it only ever caches today), and a time a manager fixes in the Sheet
    // closes the shift and takes it off this list
    openShifts: SM.openShiftsBefore(log, today, OPEN_SHIFT_DAYS),
    policy: {
      pinAlgo: algo,
      staffPinLength: SM.STAFF_PIN_LEN,
      managerPinLength: SM.MANAGER_PIN_LEN,
      managerPinStrict: strict,
      managerDeviceLimit: managerDeviceLimit_(),
    },
  };
  // PIN_SALT is not a secret — it is sent to every device — but there is no reason to hand it to
  // an rc3 tablet that cannot use it, so it rides with the algorithm that needs it.
  if (algo === SM.ALGO_SALT) out.policy.pinSalt = salt;
  // the trial, with the contact a locked screen shows. A reply with NO trial field at all means no
  // limit, so a tablet talking to an older deployment can never lock itself by accident.
  out.trial = trialPayload_();
  if (options.device) {
    out.device = { id: options.device.id, kind: options.device.kind, name: options.device.name || '' };
  }
  return out;
}

// ---------------------------------------------------------------------- the POST router
/**
 * Every operation arrives here as a plain string body (no preflight — CLAUDE.md rule 3).
 *
 * A POST with no `op` is an rc3 tablet sending taps with the pairing key, and is answered in the
 * old shape with the old error strings ('bad key' / 'bad json'), which is what that version of
 * friendlyError() understands.
 */
function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad json' }); }
  if (!body || !body.op) return legacyPost_(body || {});
  return route_(body);
}

function route_(body) {
  var op = String(body.op);
  var spec = SM.opSpec(op);
  if (!spec) return fail_(op, 'BAD_OP');
  configure_();

  var device = body.token ? SM.findDevice(devices_(), SM.hashToken(sha256Bytes_, pepper_(), body.token)) : null;

  // The pairing key has its own counter: guessing at it on a shop counter freezes for 15 minutes
  // and emails the ShiftMate admin. Checked before anything is read from the Sheet.
  var keyOk = false;
  if (spec.key) {
    var frozen = SM.rateCheck(jsonProp_('RATE', {}), 'pairing', Date.now());
    if (frozen.frozen) return fail_(op, 'FROZEN', { until: new Date(frozen.until).toISOString() });
    keyOk = keyOk_(body.key);
    noteKeyAttempt_(keyOk);
  }

  var auth = body.auth || {};
  var hasAuth = !!(auth.empId && auth.pin);
  var allowed = SM.authorise(spec, { hasToken: !!body.token, device: device, keyOk: keyOk,
                                     hasKey: !!body.key, hasAuth: hasAuth, requestId: body.requestId });
  if (!allowed.ok) return fail_(op, allowed.error);

  if (spec.auth) {
    var checked = checkPin_(auth.empId, auth.pin);
    if (!checked.ok) return fail_(op, checked.error, checked.extra);
  }

  // A manager write after the trial has ended is refused outright, with who to contact. Reads, the
  // heartbeat and every admin operation go through: the admin must be able to connect a device and
  // extend the trial from the tablet, and a manager must be able to press Sync now so taps from
  // before the end date still reach the Sheet. `events` is not blocked here either — each tap is
  // judged by its own time in storeEvents_.
  if (SM.trialBlocks(spec, trial_())) {
    return fail_(op, 'TRIAL_ENDED', { contact: settings_().contact, trial: trialPayload_() });
  }

  // Idempotency: the same requestId twice returns the first answer instead of doing the work again.
  if (spec.requestId) {
    var seen = SM.findRequest(jsonProp_('REQ_SEEN', {}), body.requestId);
    if (seen) return json_(seen);
  }

  if (op === 'health') return done_(op, { shopName: settings_().shopName });
  if (op === 'bootstrap') {
    // the row may have been revoked since it was read a few lines ago; touchDevice_ re-reads it
    if (!touchDevice_(device.id, body.status || {})) return fail_(op, 'REVOKED');
    return json_(bootstrapData_(pinSalt_(), SM.ALGO_SALT, { device: device }));
  }
  if (op === 'events') return opEvents_(body, device);
  if (op === 'adminSignIn') return done_(op, { admin: true });
  if (op === 'managerSignIn') return opManagerSignIn_(auth);
  if (op === 'connectTablet' || op === 'claimTablet') return opConnect_(op, body);
  return fail_(op, 'BAD_OP');
}

/**
 * Wrong pairing keys feed the rate counter; a right one clears it. Under the lock: two wrong keys
 * arriving together must both count, or the freeze can be walked past in pairs.
 */
function noteKeyAttempt_(ok) {
  var froze = withLock_(function () {
    var state = jsonProp_('RATE', {});
    if (ok) {
      setJsonProp_('RATE', SM.rateClear(state, 'pairing'));
      return null;
    }
    var next = SM.rateFail(state, 'pairing', Date.now());
    setJsonProp_('RATE', next.state);
    return next.justFroze ? next.until : null;
  });
  if (froze) alertFrozen_('pairing key', froze);    // the email is sent outside the lock
}

function alertFrozen_(what, until) {
  var s = settings_();
  if (!s.emails.length) return;
  MailApp.sendEmail(s.emails.join(','), s.shopName + ' — ShiftMate froze ' + what + ' tries',
    'Someone tried the wrong ' + what + ' too many times for ' + s.shopName + '.\n\n' +
    'ShiftMate has stopped accepting tries until ' + Utilities.formatDate(new Date(until), TZ, 'EEE d MMM h:mm a') +
    '.\n\nIf that was not you or a staff member, change the pairing key: ShiftMate › Change pairing key…\n\n' +
    '— ShiftMate');
}

/**
 * Check a PIN against the Employees sheet, with the same 3-strikes / 1-minute lockout as the
 * tablet's keypad. This is the check that decides whether a write happens; the tablet's own copy
 * only decides whether its keypad takes more digits (docs/M6-PLAN.md §2.5).
 */
function checkPin_(empId, pin) {
  var id = String(empId || '').trim();
  var emp = employee_(id);                          // read the Sheet before taking the lock
  var strict = strictManagerPins_();
  return withLock_(function () {
    var now = Date.now();
    var locks = SM.pruneLocks(jsonProp_('PIN_LOCKS', {}), now);
    if (SM.isLocked(locks, id, now)) {
      return { ok: false, error: 'PIN_LOCKED', extra: { lockedForMs: SM.lockedMsLeft(locks, id, now) } };
    }
    var result = SM.verifyPin(emp, pin, strict);
    var attempt = SM.registerAttempt(locks, id, now, result.ok);
    setJsonProp_('PIN_LOCKS', attempt.locks);
    if (result.ok) return { ok: true, manager: result.manager };
    if (attempt.locked) return { ok: false, error: 'PIN_LOCKED', extra: { lockedForMs: attempt.lockedMsLeft } };
    return { ok: false, error: result.error || 'BAD_PIN', extra: { triesLeft: attempt.triesLeft } };
  });
}

function opManagerSignIn_(auth) {
  var emp = employee_(String(auth.empId || '').trim());
  if (!emp) return fail_('managerSignIn', 'NOT_FOUND');
  if (!emp.manager) return fail_('managerSignIn', 'NOT_MANAGER');
  var shape = SM.pinShape(emp, strictManagerPins_());
  return done_('managerSignIn', { empId: emp.id, name: emp.name, manager: true,
                                  pinLength: shape.length, pinNeedsUpgrade: shape.needsUpgrade });
}

/**
 * connectTablet — this shop's ONE shop tablet, in exchange for the pairing key.
 * claimTablet    — the same, for an rc3 tablet taking over the registration its legacy POSTs
 *                  created, so our own upgrade cannot trip the one-tablet rule (§2.7).
 */
function opConnect_(op, body) {
  return withLock_(function () {
    var list = devices_();
    var name = String((body.payload && body.payload.deviceName) || body.device || 'Shop tablet').trim();
    var legacyRow = null;
    SM.activeDevices(list, 'shop_tablet').forEach(function (d) { if (d.legacy) legacyRow = d; });

    if (op === 'claimTablet' && legacyRow) {
      legacyRow.legacy = false;
      legacyRow.name = name || legacyRow.name;
      var claimed = issueToken_(legacyRow);
      saveDevice_(claimed.device);
      renderDevicesTab_();
      return remember_(op, body.requestId, { token: claimed.token, deviceId: claimed.device.id,
                                             deviceKind: 'shop_tablet', claimed: true });
    }

    var allowed = SM.canRegisterTablet(list);
    if (!allowed.ok) return fail_(op, allowed.error, { existing: allowed.existing });

    var row = issueToken_({ id: SM.nextDeviceId(list), kind: 'shop_tablet', name: name,
                            empId: null, createdAt: new Date().toISOString(), lastSeenAt: null,
                            appVersion: '', revokedAt: null, legacy: false, pending: 0 });
    saveDevice_(row.device);
    renderDevicesTab_();
    return remember_(op, body.requestId, { token: row.token, deviceId: row.device.id,
                                           deviceKind: 'shop_tablet', claimed: false });
  });
}

/**
 * A new token for a device row. The token is returned once, to the device, and only its peppered
 * hash is kept — nothing here or in the registry can be turned back into it.
 */
function issueToken_(device) {
  var token = SM.newDeviceToken(Utilities.getUuid, sha256Bytes_, pepper_(),
                                device.id + '|' + Date.now());
  device.tokenHash = SM.hashToken(sha256Bytes_, pepper_(), token);
  return { token: token, device: device };
}

/** Answer a write, and remember the answer against its requestId so a retry repeats it. */
function remember_(op, requestId, data) {
  var reply = { ok: true, op: op, serverTime: new Date().toISOString(), requestId: requestId || null, data: data };
  if (requestId) {
    withLock_(function () {
      setJsonProp_('REQ_SEEN', SM.rememberRequest(jsonProp_('REQ_SEEN', {}), requestId, reply, Date.now()));
    });
  }
  return json_(reply);
}

// ---------------------------------------------------------------------- taps
function opEvents_(body, device) {
  return withLock_(function () {
    // Re-check the registry now that the lock is held: `device` was read before it, and a
    // *Remove a device…* in between means this tablet is no longer allowed to write. Doing it
    // first also means a revoked tablet is told so instead of having its taps quietly stored.
    var fresh = touchDevice_(device.id, body.status || {});
    if (!fresh) return fail_('events', 'REVOKED');
    var status = trial_();
    var stored = storeEvents_(body.events, fresh.name || body.device || 'Shop tablet', status.endsAt);
    heartbeat_(fresh.name || 'Shop tablet', body.status || {}, new Date(), fresh);
    return done_('events', { accepted: stored.accepted, deferred: stored.deferred,
                             inserted: stored.inserted, trial: trialPayload_() });
  });
}

/**
 * An rc3 tablet: `{key, device, events, status}` with no `op`. The first such POST adopts this
 * shop's one shop tablet registration (legacy: no token yet), so the upgraded app can claim that
 * same row instead of being refused as a second tablet.
 */
function legacyPost_(body) {
  if (!keyOk_(body.key)) return json_({ ok: false, error: 'bad key' });
  if (!legacyPostsOn_()) return json_({ ok: false, error: 'bad key' });
  configure_();
  return withLock_(function () {
    var name = String(body.device || 'Shop tablet');
    var legacyDevice = adoptLegacyTablet_(name);
    // an rc3 tablet does not know about `deferred` and will keep re-sending a tap the trial does
    // not cover. That is at-least-once working as designed: nothing is lost, nothing is stored.
    var stored = storeEvents_(body.events, name, trial_().endsAt);
    if (legacyDevice) touchDevice_(legacyDevice.id, body.status || {});
    heartbeat_(name, body.status || {}, new Date(), legacyDevice);
    return json_({ ok: true, accepted: stored.accepted, inserted: stored.inserted });
  });
}

/** The registry row for a tablet that has no token yet. Made once, then reused. */
function adoptLegacyTablet_(name) {
  var list = devices_();
  var existing = null;
  SM.activeDevices(list, 'shop_tablet').forEach(function (d) { if (d.legacy) existing = d; });
  if (existing) return existing;
  if (!SM.canRegisterTablet(list).ok) return null;          // a real tablet already holds the slot
  var row = { id: SM.nextDeviceId(list), kind: 'shop_tablet', name: name, empId: null,
              createdAt: new Date().toISOString(), lastSeenAt: null, appVersion: '',
              revokedAt: null, legacy: true, pending: 0, tokenHash: '' };
  saveDevice_(row);
  renderDevicesTab_();
  return row;
}

/**
 * Write taps into the Time log, deduplicated by event_id. Shared by the op and the legacy path.
 *
 * `endsAt` is the trial's last moment, or null for a licensed shop. A tap made BEFORE it is stored
 * however late it arrives — it is payroll, and payroll belongs to the client whether or not they
 * have paid. A tap made after it is neither stored nor accepted: it comes back in `deferred`, and
 * the tablet holds it without deleting it and without retrying (docs/M6-PLAN.md §3.4).
 */
function storeEvents_(events, deviceName, endsAt) {
  var sh = sheet_(T.log);
  var n = sh.getLastRow() - 1;
  var have = {};
  if (n > 0) sh.getRange(2, 1, n, 1).getValues().forEach(function (r) { have[String(r[0])] = true; });
  var names = {};
  employees_().forEach(function (x) { names[x.id] = x.name; });
  var now = new Date();
  var rows = [], accepted = [], deferred = [];
  (events || []).slice().sort(function (a, b) { return String(a.tablet_time) < String(b.tablet_time) ? -1 : 1; })
    .forEach(function (ev) {
      if (!ev || !ev.event_id) return;
      // a tap the trial does not cover: held on the tablet, not stored and not accepted. One
      // already in the log stays accepted, so a licence that lapsed cannot un-store anything.
      if (!have[ev.event_id] && !SM.tapAllowed(ev.tablet_time, endsAt)) {
        deferred.push(ev.event_id);
        return;
      }
      accepted.push(ev.event_id);                    // already stored also counts as accepted
      if (have[ev.event_id] || SM.ACTIONS.indexOf(ev.action) < 0) return;
      have[ev.event_id] = true;
      var stamp = new Date(ev.tablet_time);
      // Time (E) is what the report reads and what a manager may correct; Tablet time (L) is
      // the same moment kept untouched, so a correction still knows what it replaced.
      rows.push([ev.event_id, ev.emp_id, names[ev.emp_id] || '', ev.action, stamp, now,
                 String(deviceName || ''), '', '', '', '', stamp]);
    });
  if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, LOG_HEAD.length).setValues(rows);
  return { accepted: accepted, deferred: deferred, inserted: rows.length };
}

/**
 * Record that a device has been heard from: its id, NOT the row `route_` read earlier.
 *
 * The row is re-read inside the lock and only lastSeenAt / appVersion / pending are written, so a
 * *Remove a device…* that lands while a sync is in flight can no longer be overwritten by a stale
 * copy. A revoked row is not written to at all — the answer is REVOKED and nothing changes.
 *
 * `pending` and the app version move only when a status really came with the request: a bootstrap
 * carries none, and zeroing the count there would make *Replace shop tablet* promise that a tablet
 * with taps still on it has nothing to lose.
 *
 * Returns the fresh row, or null if it has gone or been revoked.
 */
function touchDevice_(deviceId, st) {
  if (!deviceId) return null;
  return withLock_(function () {
    var patch = SM.touchDevicePatch(devices_(), deviceId, st, new Date().toISOString());
    if (!patch.device) return null;
    setDevices_(patch.devices);
    renderDevicesTab_();            // the view is live, not menu-refreshed
    return patch.device;
  });
}

/** Make sure a tab is at least `n` columns wide, for a Sheet repaired later than it was deployed. */
function ensureColumns_(sh, n) {
  if (sh.getMaxColumns() < n) sh.insertColumnsAfter(sh.getMaxColumns(), n - sh.getMaxColumns());
}

/** The Tablet status data rows, as SM.tabletStatusRow and SM.offlineAlertRows want them. */
function tabletStatusRows_(sh) {
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  var width = Math.min(TAB_HEAD.length, sh.getMaxColumns());
  return sh.getRange(2, 1, n, width).getValues().map(function (r, i) {
    return { row: i + 2, name: String(r[0] || ''), lastSeen: r[1] instanceof Date ? r[1] : null,
             alertedFor: r[6] || '', kind: String(r[7] || ''), deviceId: String(r[8] || '') };
  }).filter(function (r) { return r.name; });
}

/**
 * The Tablet status row for this device.
 *
 * Which row, and what to clean up, is decided by SM.tabletStatusRow — including adopting the
 * name-keyed row a pre-M6 tablet wrote instead of appending a second row for the same tablet.
 * This function only applies the answer: write, then delete the leftovers (highest row first, so
 * nothing shifts under the row just written).
 */
function heartbeat_(name, st, now, device) {
  var sh = sheet_(T.tab);
  ensureColumns_(sh, TAB_HEAD.length);
  var plan = SM.tabletStatusRow(tabletStatusRows_(sh), {
    name: name, deviceId: (device && device.id) || '', kind: device && device.kind,
    lastSeen: now, pending: st.pending, oldest: st.oldest ? new Date(st.oldest) : '',
    persisted: st.persisted, version: st.version,
  });
  if (plan.row) sh.getRange(plan.row, 1, 1, TAB_HEAD.length).setValues([plan.values]);
  else sh.appendRow(plan.values);
  plan.deleteRows.forEach(function (r) { sh.deleteRow(r); });
}

/**
 * Delete Tablet status rows that a device has already moved off: no Device id, but another row
 * carries an id for the same name. A heartbeat heals this by itself, but *Set up / repair* should
 * not make the owner wait five minutes to see one row where there were two.
 */
function healTabletStatus_() {
  var sh = sheet_(T.tab);
  if (!sh) return 0;
  return withLock_(function () {
    var stale = SM.staleStatusRows(tabletStatusRows_(sh));
    stale.forEach(function (r) { sh.deleteRow(r); });        // highest first: no index shifts
    return stale.length;
  });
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
  withLock_(function () {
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
  });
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
  withTryLock_(5000, function () {
    configure_();
    var now = new Date();
    weeklyReports_(now);
    updatedReports_(now);
    tabletCheck_(now);
  });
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

/**
 * Email about a tablet that has gone quiet. Which rows qualify is SM.offlineAlertRows' decision -
 * it skips manager devices, rows already alerted for that same Last seen, and **stale pre-M6
 * leftovers**, which are frozen by definition and would otherwise raise a false alarm about a
 * tablet that is working perfectly well (found in the real Sheet, 31 Dec 2026).
 */
function tabletCheck_(now) {
  var hh = Number(Utilities.formatDate(now, TZ, 'H'));
  if (hh < ALERT_HOURS[0] || hh >= ALERT_HOURS[1]) return;
  var s = settings_();
  if (!s.emails.length) return;
  var sh = sheet_(T.tab);
  var rows = tabletStatusRows_(sh);
  var byRow = {};
  rows.forEach(function (r) { byRow[r.row] = r; });
  SM.offlineAlertRows(rows, now, s.offlineHours).forEach(function (rowNo) {
    var r = byRow[rowNo];
    MailApp.sendEmail(s.emails.join(','), s.shopName + ' — ShiftMate tablet is offline',
      'The ShiftMate tablet "' + r.name + '" has not been in touch since ' +
      Utilities.formatDate(r.lastSeen, TZ, 'EEE d MMM h:mm a') + '.\n\nStaff can keep using it — taps are saved on the tablet ' +
      'and sent when it reconnects. Please check the shop Wi-Fi and that the tablet is on and charging.');
    sh.getRange(rowNo, 7).setValue(r.lastSeen.toISOString());
  });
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

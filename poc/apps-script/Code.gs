/**
 * ShiftMate proof-of-concept — Google Apps Script backend.
 *
 * What it does:
 *   doPost: receives a batch of tap events from the tablet and appends them to the
 *           "Time log" sheet. Each event has a unique event_id; an event that is
 *           already in the sheet is accepted again but NOT written twice (idempotent).
 *   doGet:  health check, so the tablet can show "connected".
 *
 * Setup: run setup() once from the editor, then Deploy > New deployment > Web app
 *        (Execute as: Me, Who has access: Anyone). The pairing key is printed in the log.
 */
const SHEET_NAME = 'Time log';
const KEY_PROP = 'PAIRING_KEY';
const HEADERS = ['event_id', 'employee', 'action', 'tablet_time', 'received_at', 'device'];

function setup() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) sh.appendRow(HEADERS);
  sh.setFrozenRows(1);
  sh.getRange('D:E').setNumberFormat('ddd d mmm yyyy h:mm:ss am/pm');
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty(KEY_PROP)) {
    props.setProperty(KEY_PROP, String(Math.floor(10000000 + Math.random() * 89999999)));
  }
  Logger.log('Pairing key: ' + props.getProperty(KEY_PROP));
}

function json_(obj) {
  // ContentService output is what lets a browser on another site read the reply (CORS).
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function keyOk_(key) {
  return key && key === PropertiesService.getScriptProperties().getProperty(KEY_PROP);
}

function sheet_() {
  return SpreadsheetApp.getActive().getSheetByName(SHEET_NAME);
}

function doGet(e) {
  if (!keyOk_(e && e.parameter && e.parameter.key)) return json_({ ok: false, error: 'bad key' });
  return json_({ ok: true, serverTime: new Date().toISOString(), rows: Math.max(0, sheet_().getLastRow() - 1) });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents); // the tablet sends JSON as plain text (no CORS preflight)
  } catch (err) {
    return json_({ ok: false, error: 'bad json' });
  }
  if (!keyOk_(body.key)) return json_({ ok: false, error: 'bad key' });

  const lock = LockService.getScriptLock(); // one write at a time, so two syncs can't both insert
  lock.waitLock(20000);
  try {
    const sh = sheet_();
    const n = sh.getLastRow() - 1;
    const existing = new Set(n > 0 ? sh.getRange(2, 1, n, 1).getValues().map(function (r) { return String(r[0]); }) : []);
    const now = new Date();
    const rows = [];
    const accepted = [];
    (body.events || []).forEach(function (ev) {
      if (!ev || !ev.event_id) return;
      accepted.push(ev.event_id);              // already stored = safe for the tablet to delete
      if (existing.has(ev.event_id)) return;   // duplicate: do not write again
      existing.add(ev.event_id);
      rows.push([ev.event_id, ev.employee || '', ev.action || '', new Date(ev.tablet_time), now, body.device || '']);
    });
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);
    return json_({ ok: true, accepted: accepted, inserted: rows.length });
  } finally {
    lock.releaseLock();
  }
}

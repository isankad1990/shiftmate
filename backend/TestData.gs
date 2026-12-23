/**
 * TEST ONLY — adds made-up employees and taps for the current week, written by the script
 * (exactly like the tablet would), so the weekly report can be tested before the tablet app exists.
 * Delete this file before handing the system to the client.
 *
 * Covers: a normal shift, a short shift with "no break", a forgotten Out (-> No entry),
 * and normal shifts on another day.
 */
function loadTestData() {
  configure_();
  var already = sheet_(T.log).getDataRange().getValues().some(function (r) { return String(r[0]).indexOf('test-') === 0; });
  if (already) {
    throw new Error('Test data is already loaded. Run removeTestData first if you want to load it again.');
  }
  var week = SM.weekKeyOf(new Date());
  var at = function (dayOffset, hhmm) {
    return Utilities.parseDate(SM.addDays(week, dayOffset) + ' ' + hhmm, TZ, 'yyyy-MM-dd HH:mm');
  };

  var emp = sheet_(T.emp);
  var have = emp.getDataRange().getValues().map(function (r) { return String(r[0]); });
  [['T01', 'Test Aroha', '1111', true, true], ['T02', 'Test Ben', '2222', true, false],
   ['T03', 'Test Priya', '3333', true, false], ['T04', 'Test Tom', '4444', true, false]]
    .forEach(function (row) {
      if (have.indexOf(row[0]) >= 0) return;
      var r = firstEmptyRow_(emp);
      emp.getRange(r, 1, 1, 5).setValues([row]);
    });

  var taps = [
    ['T01', 0, 'in', '08:00'], ['T01', 0, 'break_start', '12:00'], ['T01', 0, 'break_end', '12:30'], ['T01', 0, 'out', '16:30'],
    ['T02', 0, 'in', '11:00'], ['T02', 0, 'no_break', '14:30'], ['T02', 0, 'out', '14:30'],
    ['T03', 0, 'in', '08:30'], ['T03', 0, 'break_start', '12:45'], ['T03', 0, 'break_end', '13:15'],      // forgot Out
    ['T04', 1, 'in', '09:00'], ['T04', 1, 'break_start', '13:00'], ['T04', 1, 'break_end', '13:30'], ['T04', 1, 'out', '17:00'],
    ['T01', 1, 'in', '08:00'], ['T01', 1, 'break_start', '12:00'], ['T01', 1, 'break_end', '12:30'], ['T01', 1, 'out', '16:00'],
  ];
  var names = { T01: 'Test Aroha', T02: 'Test Ben', T03: 'Test Priya', T04: 'Test Tom' };
  var now = new Date();
  var rows = taps.map(function (t) {
    return ['test-' + Utilities.getUuid(), t[0], names[t[0]], t[2], at(t[1], t[3]), now, 'Test data', '', '', '', ''];
  });
  var log = sheet_(T.log);
  log.getRange(log.getLastRow() + 1, 1, rows.length, LOG_HEAD.length).setValues(rows);
  Logger.log('Added ' + rows.length + ' test taps for the week starting ' + week);
}

/** Removes everything loadTestData() added (rows whose event_id starts with "test-", employees T01–T04). */
function removeTestData() {
  var log = sheet_(T.log);
  var v = log.getDataRange().getValues();
  for (var i = v.length - 1; i >= 1; i--) if (String(v[i][0]).indexOf('test-') === 0) log.deleteRow(i + 1);
  var emp = sheet_(T.emp);
  var e = emp.getDataRange().getValues();
  for (var j = e.length - 1; j >= 1; j--) if (/^T0[1-4]$/.test(String(e[j][0]))) emp.deleteRow(j + 1);
  Logger.log('Test data removed');
}

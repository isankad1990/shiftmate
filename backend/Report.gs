/**
 * ShiftMate — weekly report model (pure; runs in Apps Script and Node).
 *
 * buildReportModel() returns plain data: sheets -> rows -> cells. Code.gs writes it to a
 * temporary Google Sheet and exports it as .xlsx; the tests write the same model with
 * openpyxl and recalculate it, so the formulas are checked before they ever reach a client.
 *
 * Cell: { v, fmt, bg, fc, bold, italic, note, align, wrap }  — v may be:
 *   a number/string, a formula string starting with '=', a Date (a time of day),
 *   or { $day: 'YYYY-MM-DD' } (a calendar date).
 *
 * Every time cell comes from SM.shiftCells, which drops the seconds, so the Daily log's
 * formulas calculate on precisely the minutes they print and the owner can check the hours
 * by hand (docs/DECISIONS.md "Whole minutes").
 */
var SMReport = (function () {
  var C = {
    dark: '#16181D', white: '#FFFFFF', muted: '#5B6070', total: '#EEEDE8',
    redBg: '#FEE2E2', redFg: '#991B1B', amberBg: '#FEF3C7', amberFg: '#8A3A0B',
    blueBg: '#E0E7FF', blueFg: '#3730A3', greyFg: '#5B6070',
  };
  var TIME = 'h:mm am/pm';
  var DATE = 'ddd d mmm yyyy';
  var DLH = 11; // Daily log header row

  function isDate(x) { return Object.prototype.toString.call(x) === '[object Date]'; }
  function cell(v, o) { var c = { v: v }; for (var k in (o || {})) c[k] = o[k]; return c; }
  function hdr(v) { return cell(v, { bold: true, bg: C.dark, fc: C.white, align: 'center', wrap: true }); }

  function header(title, meta, width) {
    var rows = [
      [cell(meta.shopName + ' — ' + title, { bold: true, size: 14 })],
      [cell('Week: ' + meta.weekLabel + '   ·   Generated: ' + meta.generatedLabel +
            '   ·   Report version: v' + meta.version, { fc: C.muted, size: 9 })],
    ];
    if (meta.version > 1) {
      rows.push([cell('UPDATED REPORT — includes changes made after the first report was sent.',
        { bold: true, fc: C.amberFg, bg: C.amberBg, size: 9 })]);
    } else {
      rows.push([]);
    }
    return { rows: rows, merges: meta.version > 1 ? [[3, 1, 1, width]] : [] };
  }

  function buildReportModel(input) {
    var SM_ = input.SM;
    var meta = input.meta;               // { shopName, weekLabel, generatedLabel, version }
    var names = {};
    input.employees.forEach(function (e) { names[e.id] = e.name; });
    var shifts = input.shifts;

    // ------------------------------------------------------------ Daily log
    var dl = header('Daily time log', meta, 11);
    dl.rows.push([]);
    dl.rows.push([cell('How to read this sheet', { bold: true })]);
    var legend = [
      ['No entry', C.redBg, C.redFg, 'Time was not recorded and not corrected before the report was sent. That day\'s paid hours are not calculated and not counted in the totals.'],
      ['No break', C.amberBg, C.amberFg, 'Employee confirmed on the tablet that no break was taken (short shift).'],
      ['Edited by manager', C.blueBg, C.blueFg, 'A manager corrected this time. Hover over the cell to see the original value; details are on the Audit log sheet.'],
    ];
    legend.forEach(function (l, i) {
      dl.rows.push([cell(l[0], { bg: l[1], fc: l[2], bold: true, align: 'center' }), cell(l[3])]);
      dl.merges.push([6 + i, 2, 1, 10]);
    });
    dl.rows.push([cell('Paid hours = (Out − In) − (Break end − Break start), in decimal hours (7.50 = 7 h 30 m). ' +
      'Times are counted to the whole minute — seconds are not counted — so the hours add up exactly from the times shown here.',
      { fc: C.muted, size: 9 })]);
    dl.rows.push([]);
    dl.rows.push(['Date', 'Employee ID', 'Employee', 'In', 'Break start', 'Break end', 'Out',
                  'Break (min)', 'Paid hours', 'Status', 'Manager notes'].map(hdr));

    var first = DLH + 1;
    shifts.forEach(function (s, i) {
      var r = first + i;
      var c = SM_.shiftCells(s);
      var timeCell = function (key) {
        var v = c[key];
        if (v === SM_.NE) return cell(v, { bg: C.redBg, fc: C.redFg, bold: true, align: 'center' });
        if (v === SM_.NB) return cell(v, { bg: C.amberBg, fc: C.amberFg, align: 'center' });
        var o = { fmt: TIME, align: 'center' };
        if (s.edited[key]) {
          o.bg = C.blueBg; o.fc = C.blueFg;
          o.note = 'Edited by manager.\nOriginal: ' + (s.edited[key].original === undefined || s.edited[key].original === ''
            ? '(empty)' : s.edited[key].original);
        }
        return cell(v, o);
      };
      var status = SM_.shiftStatus(s);
      var stCol = status.indexOf('Incomplete') === 0 ? [C.redBg, C.redFg]
        : status === 'No break' ? [C.amberBg, C.amberFg]
        : status === 'Edited by manager' ? [C.blueBg, C.blueFg] : [null, null];
      var notes = s.notes.slice();
      if (s.extra.length) notes.push(s.extra.length + ' extra tap(s) ignored: ' +
        s.extra.map(function (e) { return SM_.FIELD[e.action] || e.action; }).join(', '));
      dl.rows.push([
        cell({ $day: s.date }, { fmt: DATE, align: 'center' }),
        cell(s.emp_id, { align: 'center' }),
        cell(names[s.emp_id] || '(unknown ID)'),
        timeCell('in'), timeCell('break_start'), timeCell('break_end'), timeCell('out'),
        cell('=IF(AND(ISNUMBER(E' + r + '),ISNUMBER(F' + r + ')),ROUND((F' + r + '-E' + r + ')*1440,0),' +
             'IF(AND(E' + r + '="' + SM_.NB + '",F' + r + '="' + SM_.NB + '"),0,"Not calculated"))', { fmt: '0', align: 'center' }),
        cell('=IF(OR(NOT(ISNUMBER(D' + r + ')),NOT(ISNUMBER(G' + r + '))),"Not calculated",' +
             'IF(AND(ISNUMBER(E' + r + '),ISNUMBER(F' + r + ')),ROUND((G' + r + '-D' + r + '-(F' + r + '-E' + r + '))*24,2),' +
             'IF(AND(E' + r + '="' + SM_.NB + '",F' + r + '="' + SM_.NB + '"),ROUND((G' + r + '-D' + r + ')*24,2),"Not calculated")))',
             { fmt: '0.00', align: 'center' }),
        cell(status, { bg: stCol[0], fc: stCol[1], bold: !!stCol[0], align: 'center' }),
        cell(notes.join(' · '), { wrap: true }),
      ]);
    });
    if (!shifts.length) dl.rows.push([cell('No time records this week.', { fc: C.muted, italic: true })]);
    var last = Math.max(first, first + shifts.length - 1);
    dl.widths = [16, 11, 20, 11, 12, 12, 11, 12, 12, 20, 32];
    dl.freeze = { rows: DLH, cols: 0 };   // no column freeze: Google Sheets refuses it across merged legend cells
    dl.name = 'Daily log';

    // ------------------------------------------------------------ Summary
    var empIds = [];
    input.employees.forEach(function (e) { if (e.active !== false) empIds.push(e.id); });
    shifts.forEach(function (s) { if (empIds.indexOf(s.emp_id) < 0) empIds.push(s.emp_id); });
    var sm = header('Weekly hours summary', meta, 9);
    sm.rows.push([]);
    sm.rows.push(['Employee ID', 'Employee', 'Days worked', 'Complete days', 'Incomplete days\n(No entry)',
                  'No-break days', 'Edited days', 'Total break (min)', 'Total paid hours\n(complete days)'].map(hdr));
    var rng = function (col) { return "'Daily log'!$" + col + '$' + first + ':$' + col + '$' + last; };
    var s0 = 6;
    empIds.forEach(function (id, i) {
      var r = s0 + i;
      sm.rows.push([
        cell(id, { align: 'center' }), cell(names[id] || '(unknown ID)'),
        cell('=COUNTIFS(' + rng('B') + ',A' + r + ')', { align: 'center' }),
        cell('=COUNTIFS(' + rng('B') + ',A' + r + ',' + rng('I') + ',">=0")', { align: 'center' }),
        cell('=COUNTIFS(' + rng('B') + ',A' + r + ',' + rng('J') + ',"Incomplete*")', { align: 'center' }),
        cell('=COUNTIFS(' + rng('B') + ',A' + r + ',' + rng('J') + ',"No break")', { align: 'center' }),
        cell('=COUNTIFS(' + rng('B') + ',A' + r + ',' + rng('J') + ',"Edited by manager")', { align: 'center' }),
        cell('=SUMIFS(' + rng('H') + ',' + rng('B') + ',A' + r + ')', { fmt: '0', align: 'center' }),
        cell('=SUMIFS(' + rng('I') + ',' + rng('B') + ',A' + r + ')', { fmt: '0.00', align: 'center' }),
      ]);
    });
    var tr = s0 + empIds.length;
    var totals = [cell('Total', { bold: true, bg: C.total, align: 'center' }), cell('', { bg: C.total })];
    'CDEFGHI'.split('').forEach(function (L) {
      totals.push(cell(empIds.length ? '=SUM(' + L + s0 + ':' + L + (tr - 1) + ')' : 0,
        { bold: true, bg: C.total, align: 'center', fmt: L === 'I' ? '0.00' : '0' }));
    });
    sm.rows.push(totals);
    sm.rows.push([]);
    ['Total paid hours counts complete days only. Days marked “Incomplete – No entry” are left out until the time is corrected; a corrected time arrives in an updated report.',
     'Break (min) and Paid hours are calculated on the Daily log sheet, to the whole minute (seconds are not counted). Paid hours are decimal hours (7.50 = 7 h 30 m).']
      .forEach(function (t, i) {
        sm.rows.push([cell(t, { fc: C.muted, size: 9 })]);
        sm.merges.push([tr + 2 + i, 1, 1, 9]);
      });
    sm.widths = [12, 20, 12, 13, 16, 13, 12, 15, 18];
    sm.freeze = { rows: 5, cols: 0 };
    sm.name = 'Summary';
    sm.headerHeight = { row: 5, px: 36 };

    // ------------------------------------------------------------ Exceptions
    var ex = header('Exceptions to check', meta, 5);
    ex.rows.push([]);
    ex.rows.push(['Date', 'Employee ID', 'Employee', 'Status', 'What happened'].map(hdr));
    var what = {
      'Incomplete – No entry': 'A time was not recorded and not corrected before the report was sent. Paid hours not calculated.',
      'No break': 'Employee confirmed no break was taken.',
      'Edited by manager': 'A manager corrected a time. See Audit log.',
    };
    var exCount = 0;
    shifts.forEach(function (s) {
      var st = SM_.shiftStatus(s);
      if (st === 'Complete') return;
      var col = st.indexOf('Incomplete') === 0 ? [C.redBg, C.redFg] : st === 'No break' ? [C.amberBg, C.amberFg] : [C.blueBg, C.blueFg];
      ex.rows.push([cell({ $day: s.date }, { fmt: DATE, align: 'center' }), cell(s.emp_id, { align: 'center' }),
        cell(names[s.emp_id] || '(unknown ID)'), cell(st, { bg: col[0], fc: col[1], bold: true, align: 'center' }),
        cell(what[st], { wrap: true })]);
      exCount++;
    });
    if (!exCount) ex.rows.push([cell('Nothing to check this week.', { fc: C.muted, italic: true })]);
    ex.widths = [16, 12, 20, 22, 70];
    ex.name = 'Exceptions';

    // ------------------------------------------------------------ Audit log
    var au = header('Manager corrections (audit log)', meta, 8);
    au.rows.push([]);
    au.rows.push(['Changed at', 'Employee ID', 'Employee', 'Field', 'Old value', 'New value', 'Changed by', 'Reason / note'].map(hdr));
    input.audit.forEach(function (a) {
      au.rows.push([cell(a.changedAt, { fmt: 'ddd d mmm yyyy h:mm am/pm', align: 'center' }), cell(a.emp_id, { align: 'center' }),
        cell(names[a.emp_id] || ''), cell(a.field, { align: 'center' }), cell(a.oldValue, { align: 'center', fmt: isDate(a.oldValue) ? TIME : undefined }),
        cell(a.newValue, { align: 'center', fmt: isDate(a.newValue) ? TIME : undefined }),
        cell(a.by), cell(a.reason || '', { wrap: true })]);
    });
    if (!input.audit.length) au.rows.push([cell('No manager corrections this week.', { fc: C.muted, italic: true })]);
    au.widths = [24, 12, 18, 12, 14, 14, 26, 30];
    au.name = 'Audit log';

    return { sheets: [sm, dl, ex, au], dailyLogRange: [first, last] };
  }

  return { buildReportModel: buildReportModel, COLORS: C };
})();

if (typeof module !== 'undefined') module.exports = SMReport;

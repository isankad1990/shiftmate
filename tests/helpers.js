// Shared bits for the Node unit tests (run: node --test tests/*.test.js).
//
// app/js/*.js and backend/Logic.gs are classic scripts with a `module.exports` footer,
// so Node can require() them straight in. That keeps them in the test's own realm —
// loading them in a vm context (as backend/test/backend.test.js does) gives every object
// a different Object.prototype, and assert.deepStrictEqual then rejects values that are
// structurally identical ("same structure but not reference-equal").
'use strict';
const path = require('path');

const ROOT = path.join(__dirname, '..');

/** Load app/js/state.js, app/js/pin.js or backend/Logic.gs by its path from the repo root. */
function load(rel) {
  return require(path.join(ROOT, rel));
}

// Shop-local time, the way Apps Script's Utilities.formatDate does it
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
const DOW = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const localParts = (d) => {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, dow: DOW[p.weekday], hh: +p.hour, mm: +p.minute };
};

// December is NZ daylight time (+13:00)
const nz = (day, hms, off = '+13:00') =>
  new Date(`2026-12-${String(day).padStart(2, '0')}T${hms.length === 5 ? hms + ':00' : hms}${off}`);

module.exports = { ROOT, load, localParts, nz };

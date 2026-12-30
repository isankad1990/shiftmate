/**
 * A stand-in for the Google Apps Script web app, for the end-to-end tests.
 *
 * It copies the two behaviours that shape the tablet's code (see docs/API.md and
 * poc/test/test_offline_poc.py):
 *   - every request is answered with a 302 redirect to a second origin, the way
 *     script.google.com redirects to script.googleusercontent.com;
 *   - only that second response carries Access-Control-Allow-Origin: *, so the tablet
 *     must send a request simple enough to need no CORS preflight.
 *
 * Supports GET health check, GET op=bootstrap, and POST with event_id dedupe.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

/**
 * The real doGet builds `today` and `openShifts` with backend/Logic.gs, so this fake runs
 * that same file (loaded the way backend/test does) rather than a second guess at the rules.
 */
function loadLogic() {
  const ctx = { module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'Logic.gs'), 'utf8'), ctx);
  const SM = ctx.module.exports;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const DOW = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  SM.setLocalParts((d) => {
    const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, dow: DOW[p.weekday], hh: +p.hour, mm: +p.minute };
  });
  return SM;
}
const SM = loadLogic();
const OPEN_SHIFT_DAYS = 14;
const shopDay = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

const sha256hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** The same hash the backend puts in bootstrap: sha256(pairingKey:empId:pin). */
function pinHashFor(key, empId, pin) {
  return sha256hex(`${key}:${empId}:${pin}`);
}

/**
 * start({ execPort, echoPort, key, employees, shopName })
 * -> { url, state, stop }
 *
 * state.sheet   the Time log: one row per stored event, in arrival order
 * state.posts   how many POSTs arrived
 * state.heartbeats  how many of those carried no events at all (CLAUDE.md rule 8)
 * state.loseNextReply  write the row but drop the reply, to test a re-send
 * state.failNext       answer the next POST with ok:false
 * state.omitOpenShifts  leave openShifts out, like a web app deployed before M5
 * state.today   rows the next bootstrap should report as already on the server. Rows from
 *               an earlier day belong in state.sheet instead: like the real doGet, this
 *               fake reports only today in `today`, and reads the whole log for openShifts.
 */
function start(options) {
  const opts = Object.assign({ execPort: 8801, echoPort: 8802, key: '12345678',
                               shopName: 'Sunrise Café', employees: [] }, options);
  const replies = new Map();
  const state = {
    sheet: [],
    posts: 0,
    heartbeats: 0,
    bootstraps: 0,
    loseNextReply: false,
    failNext: false,
    holdBootstrap: false,
    omitOpenShifts: false,      // answer like a deployment that predates openShifts
    held: [],
    today: [],
    employees: opts.employees.slice(),
    shopName: opts.shopName,
    lastStatus: null,
    lastDevice: null,
  };

  const echo = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${opts.echoPort}`);
    const token = url.searchParams.get('t');
    const body = replies.get(token);
    replies.delete(token);
    res.writeHead(body ? 200 : 404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',          // only this hop allows the origin
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body || { ok: false, error: 'expired' }));
  });

  const exec = http.createServer((req, res) => {
    const redirect = (body) => {
      const token = crypto.randomUUID();
      replies.set(token, body);
      res.writeHead(302, {
        Location: `http://127.0.0.1:${opts.echoPort}/echo?t=${token}`,
        'Access-Control-Allow-Origin': '*',
      });
      res.end();
    };

    const url = new URL(req.url, `http://127.0.0.1:${opts.execPort}`);

    if (req.method === 'GET') {
      if (url.searchParams.get('key') !== opts.key) return redirect({ ok: false, error: 'bad key' });
      if (url.searchParams.get('op') === 'bootstrap') {
        state.bootstraps++;
        // the real doGet reads the Time log as it stands when the request arrives, so the
        // answer is built now even if it is held back
        const today = shopDay(new Date());
        const log = state.today.concat(state.sheet).map((r) => ({
          event_id: r.event_id, emp_id: r.emp_id, action: r.action,
          time: new Date(r.time || r.tablet_time),
        }));
        const payload = {
          ok: true,
          serverTime: new Date().toISOString(),
          shopName: state.shopName,
          employees: state.employees.map((e) => ({
            id: e.id, name: e.name, manager: !!e.manager, pinHash: pinHashFor(opts.key, e.id, e.pin),
          })),
          today: log.filter((r) => shopDay(r.time) === today)
            .map((r) => ({ event_id: r.event_id, emp_id: r.emp_id, action: r.action, time: r.time.toISOString() })),
          // the Sheet's own reading of the fortnight before today, from backend/Logic.gs
          openShifts: SM.openShiftsBefore(log, today, OPEN_SHIFT_DAYS)
            .map((s) => ({ emp_id: s.emp_id, date: s.date })),
        };
        if (state.omitOpenShifts) delete payload.openShifts;
        if (state.holdBootstrap) {
          state.held.push(() => redirect(payload));   // answer later, with this older view
          return undefined;
        }
        return redirect(payload);
      }
      return redirect({ ok: true, serverTime: new Date().toISOString() });
    }

    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      state.posts++;
      let body;
      try { body = JSON.parse(raw); } catch (err) { return redirect({ ok: false, error: 'bad json' }); }
      if (body.key !== opts.key) return redirect({ ok: false, error: 'bad key' });
      if (state.failNext) {
        state.failNext = false;
        return redirect({ ok: false, error: 'bad key' });
      }

      state.lastDevice = body.device;
      state.lastStatus = body.status || null;
      if (!(body.events || []).length) state.heartbeats++;   // a status with no taps

      const have = new Set(state.sheet.map((r) => r.event_id));
      const accepted = [];
      let inserted = 0;
      // the real doPost sorts by tablet_time before writing
      const events = (body.events || []).slice().sort((a, b) =>
        String(a.tablet_time) < String(b.tablet_time) ? -1 : 1);
      for (const ev of events) {
        if (!ev || !ev.event_id) continue;
        accepted.push(ev.event_id);                       // already stored still counts as accepted
        if (have.has(ev.event_id)) continue;
        have.add(ev.event_id);
        if (!['in', 'break_start', 'break_end', 'no_break', 'out'].includes(ev.action)) continue;
        state.sheet.push({ event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action,
                           tablet_time: ev.tablet_time, received: new Date().toISOString() });
        inserted++;
      }

      if (state.loseNextReply) {                          // the row is written, the tablet never hears back
        state.loseNextReply = false;
        req.destroy();
        return;
      }
      return redirect({ ok: true, accepted, inserted });
    });
  });

  return new Promise((resolve) => {
    echo.listen(opts.echoPort, '127.0.0.1', () => {
      exec.listen(opts.execPort, '127.0.0.1', () => {
        resolve({
          url: `http://127.0.0.1:${opts.execPort}/exec`,
          key: opts.key,
          state,
          /** Let every held bootstrap answer now, with the view it had when it arrived. */
          releaseBootstraps: () => { const held = state.held.splice(0); held.forEach((send) => send()); return held.length; },
          stop: () => Promise.all([
            new Promise((done) => exec.close(done)),
            new Promise((done) => echo.close(done)),
          ]),
        });
      });
    });
  });
}

module.exports = { start, pinHashFor, sha256hex };

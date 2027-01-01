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
    // M6-0: the device registry, the PIN salt and the ops the tablet now posts
    devices: [],
    pinSalt: 'e2e0salt0for0the0fake0apps0scrip',
    managerPinStrict: false,
    managerDeviceLimit: 5,
    legacyPosts: true,
    lastOp: null,
    ops: [],
    // M6a: the trial. null = no limit, which is the licensed state and the default here.
    trialEnd: null,
    contact: { name: 'ShiftMate', email: 'shiftmate@example.com', phone: '021 555 0100' },
  };

  /** The trial as the real trial_()/trialPayload_() build it, from the real Logic.gs. */
  function trialNow() {
    return SM.trialStatus(state.trialEnd, new Date());
  }
  function trialPayload() {
    const t = trialNow();
    return { endDate: t.endDate, endsAt: t.endsAt ? t.endsAt.toISOString() : null,
             daysLeft: t.daysLeft, locked: t.locked, lastWeek: t.lastWeek, contact: state.contact };
  }

  /** A device row plus its token, the way connectTablet issues one. */
  function issueToken(kind, name, empId) {
    const token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
    const id = `D${state.devices.length + 1}`;
    state.devices.push({ id, kind: kind || 'shop_tablet', name: name || 'Shop tablet',
                         empId: empId || null, token, revokedAt: null, legacy: false,
                         lastSeenAt: null, appVersion: '', pending: 0 });
    return { token, deviceId: id, deviceKind: kind || 'shop_tablet' };
  }

  const deviceFor = (token) => state.devices.find((d) => d.token && d.token === token) || null;
  const activeTablet = () => state.devices.find((d) => d.kind === 'shop_tablet' && !d.revokedAt) || null;

  /**
   * The staff list exactly as the real bootstrapData_ builds it. `algo` decides the salt: the
   * pairing key for a legacy GET, PIN_SALT for a token POST (docs/M6-PLAN.md §2.4a).
   */
  function bootstrapPayload(algo) {
    const salt = algo === 'sha256-v1' ? opts.key : state.pinSalt;
    const today = shopDay(new Date());
    const log = state.today.concat(state.sheet).map((r) => ({
      event_id: r.event_id, emp_id: r.emp_id, action: r.action,
      time: new Date(r.time || r.tablet_time),
    }));
    const payload = {
      ok: true,
      serverTime: new Date().toISOString(),
      shopName: state.shopName,
      employees: state.employees.map((e) => {
        const length = String(e.pin).length;
        return { id: e.id, name: e.name, manager: !!e.manager, pinLength: length,
                 pinNeedsUpgrade: !!e.manager && length === 4,
                 pinHash: pinHashFor(salt, e.id, e.pin) };
      }),
      today: log.filter((r) => shopDay(r.time) === today)
        .map((r) => ({ event_id: r.event_id, emp_id: r.emp_id, action: r.action, time: r.time.toISOString() })),
      // the Sheet's own reading of the fortnight before today, from backend/Logic.gs
      openShifts: SM.openShiftsBefore(log, today, OPEN_SHIFT_DAYS)
        .map((s) => ({ emp_id: s.emp_id, date: s.date })),
      policy: {
        pinAlgo: algo,
        staffPinLength: 4,
        managerPinLength: 6,
        managerPinStrict: state.managerPinStrict,
        managerDeviceLimit: state.managerDeviceLimit,
      },
    };
    if (algo === 'sha256-salt-v2') payload.policy.pinSalt = state.pinSalt;
    if (state.omitOpenShifts) delete payload.openShifts;
    payload.trial = trialPayload();
    return payload;
  }

  /**
   * Store taps, deduplicated by event_id, exactly as storeEvents_ does - including the trial rule:
   * a tap made before the trial ended is stored however late it arrives, and one made after it is
   * neither stored nor accepted but listed in `deferred` (docs/M6-PLAN.md §3.4).
   */
  function storeEvents(events) {
    const endsAt = trialNow().endsAt;
    const have = new Set(state.sheet.map((r) => r.event_id));
    const accepted = [];
    const deferred = [];
    let inserted = 0;
    const sorted = (events || []).slice().sort((a, b) =>
      String(a.tablet_time) < String(b.tablet_time) ? -1 : 1);
    for (const ev of sorted) {
      if (!ev || !ev.event_id) continue;
      if (!have.has(ev.event_id) && !SM.tapAllowed(ev.tablet_time, endsAt)) {
        deferred.push(ev.event_id);
        continue;
      }
      accepted.push(ev.event_id);                       // already stored still counts as accepted
      if (have.has(ev.event_id)) continue;
      have.add(ev.event_id);
      if (!['in', 'break_start', 'break_end', 'no_break', 'out'].includes(ev.action)) continue;
      state.sheet.push({ event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action,
                         tablet_time: ev.tablet_time, received: new Date().toISOString() });
      inserted++;
    }
    return { accepted, deferred, inserted };
  }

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
        if (!state.legacyPosts) return redirect({ ok: false, error: 'bad key' });
        state.bootstraps++;
        // the real doGet reads the Time log as it stands when the request arrives, so the
        // answer is built now even if it is held back. A legacy GET is salted with the pairing
        // key, which is what a 1.0.x tablet hashes with.
        const payload = bootstrapPayload('sha256-v1');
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
      state.lastOp = body.op || null;
      state.ops.push(body.op || '(legacy)');

      // ---------------------------------------------------------- M6-0 ops
      if (body.op) {
        const op = String(body.op);
        // the same sentences Code.gs sends, so the tests see the words a real tablet would
        const MESSAGES = {
          BAD_OP: 'This ShiftMate Sheet does not know that operation. It may need a new version deployed.',
          BAD_TOKEN: 'This device is not connected to ShiftMate. Connect it again.',
          REVOKED: 'ShiftMate removed this device. Ask ShiftMate to connect it again.',
          WRONG_DEVICE_KIND: 'This device cannot do that.',
          BAD_KEY: 'That pairing key was not accepted.',
          BAD_PIN: 'That PIN didn’t match.',
          NOT_MANAGER: 'That person is not a manager.',
          NOT_FOUND: 'ShiftMate could not find that person.',
          SHOP_TABLET_EXISTS: 'This shop already has a shop tablet.',
        };
        const fail = (error, extra) => redirect(Object.assign(
          { ok: false, op, error, message: MESSAGES[error] || error }, extra || {}));
        const done = (data) => redirect({ ok: true, op, serverTime: new Date().toISOString(),
                                          requestId: body.requestId || null, data: data || {} });

        if (op === 'connectTablet' || op === 'claimTablet') {
          if (body.key !== opts.key) return fail('BAD_KEY');
          const name = (body.payload && body.payload.deviceName) || 'Shop tablet';
          const legacyRow = state.devices.find((d) => d.kind === 'shop_tablet' && d.legacy && !d.revokedAt);
          if (op === 'claimTablet' && legacyRow) {
            legacyRow.legacy = false;
            legacyRow.name = name;
            legacyRow.token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
            return done({ token: legacyRow.token, deviceId: legacyRow.id,
                          deviceKind: 'shop_tablet', claimed: true });
          }
          const live = activeTablet();
          if (live) {
            return fail('SHOP_TABLET_EXISTS', { existing: { id: live.id, name: live.name,
                                                            lastSeenAt: live.lastSeenAt, pending: live.pending } });
          }
          return done(Object.assign(issueToken('shop_tablet', name), { claimed: false }));
        }

        if (op === 'health') return done({ shopName: state.shopName });

        const device = body.token ? deviceFor(body.token) : null;
        if (!body.token || !device) return fail('BAD_TOKEN');
        if (device.revokedAt) return fail('REVOKED');

        if (op === 'adminSignIn') {
          if (body.key !== opts.key) return fail('BAD_KEY');
          return done({ admin: true });
        }

        if (op === 'managerSignIn') {
          const auth = body.auth || {};
          const emp = state.employees.find((e) => e.id === auth.empId);
          if (!emp) return fail('NOT_FOUND');
          if (String(auth.pin) !== String(emp.pin)) return fail('BAD_PIN', { triesLeft: 2 });
          if (!emp.manager) return fail('NOT_MANAGER');
          return done({ empId: emp.id, name: emp.name, manager: true, pinLength: String(emp.pin).length });
        }

        if (op === 'bootstrap') {
          if (device.kind !== 'shop_tablet' && device.kind !== 'manager') return fail('WRONG_DEVICE_KIND');
          state.bootstraps++;
          device.lastSeenAt = new Date().toISOString();
          const payload = bootstrapPayload('sha256-salt-v2');
          payload.device = { id: device.id, kind: device.kind, name: device.name };
          const reply = { ok: true, op, serverTime: payload.serverTime, data: payload };
          if (state.holdBootstrap) {
            state.held.push(() => redirect(reply));
            return undefined;
          }
          return redirect(reply);
        }

        if (op === 'events') {
          if (device.kind !== 'shop_tablet') return fail('WRONG_DEVICE_KIND');
          if (state.failNext) {
            state.failNext = false;
            return fail('BAD_TOKEN');
          }
          state.lastDevice = body.device;
          state.lastStatus = body.status || null;
          if (!(body.events || []).length) state.heartbeats++;   // a status with no taps
          device.lastSeenAt = new Date().toISOString();
          device.appVersion = (body.status && body.status.version) || device.appVersion;
          device.pending = (body.status && body.status.pending) || 0;
          const stored = storeEvents(body.events);
          if (state.loseNextReply) {                      // the row is written, the tablet never hears back
            state.loseNextReply = false;
            req.destroy();
            return undefined;
          }
          return done({ accepted: stored.accepted, deferred: stored.deferred,
                        inserted: stored.inserted, trial: trialPayload() });
        }

        return fail('BAD_OP');
      }

      // ---------------------------------------------------------- legacy (an rc3 tablet)
      if (body.key !== opts.key) return redirect({ ok: false, error: 'bad key' });
      if (!state.legacyPosts) return redirect({ ok: false, error: 'bad key' });
      if (state.failNext) {
        state.failNext = false;
        return redirect({ ok: false, error: 'bad key' });
      }

      state.lastDevice = body.device;
      state.lastStatus = body.status || null;
      if (!(body.events || []).length) state.heartbeats++;   // a status with no taps

      // the first key-signed POST adopts this shop's one shop tablet registration, with no token
      if (!state.devices.some((d) => d.kind === 'shop_tablet' && !d.revokedAt)) {
        state.devices.push({ id: `D${state.devices.length + 1}`, kind: 'shop_tablet',
                             name: String(body.device || 'Shop tablet'), empId: null, token: '',
                             revokedAt: null, legacy: true, lastSeenAt: new Date().toISOString(),
                             appVersion: '', pending: 0 });
      }

      const stored = storeEvents(body.events);
      if (state.loseNextReply) {                          // the row is written, the tablet never hears back
        state.loseNextReply = false;
        req.destroy();
        return undefined;
      }
      return redirect({ ok: true, accepted: stored.accepted, inserted: stored.inserted });
    });
  });

  return new Promise((resolve) => {
    echo.listen(opts.echoPort, '127.0.0.1', () => {
      exec.listen(opts.execPort, '127.0.0.1', () => {
        resolve({
          url: `http://127.0.0.1:${opts.execPort}/exec`,
          key: opts.key,
          state,
          /** Register a device and hand back its token, as connectTablet would. */
          issueToken,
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

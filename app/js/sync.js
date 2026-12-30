/**
 * ShiftMate — talking to the Apps Script web app (docs/API.md).
 *
 * Three calls, all CORS-safe: Apps Script answers with a 302 to script.googleusercontent.com
 * and cannot answer a preflight, so the POST body is a plain string (which the browser sends
 * as text/plain) and NO custom header is ever set (CLAUDE.md rule 3).
 *
 * Sync is at-least-once and idempotent: send everything waiting, delete only the ids the
 * server lists in `accepted`, re-send the rest later. The server dedupes by event_id, so a
 * lost reply costs one extra send and never a duplicate row.
 *
 * Browser-only: covered by the end-to-end tests, not the Node unit tests.
 */
'use strict';
var SMSync = (function () {
  var SYNC_EVERY_MS = 30 * 1000;
  var HEARTBEAT_EVERY_MS = 5 * 60 * 1000;
  var BOOTSTRAP_EVERY_MS = 10 * 60 * 1000;
  var MAX_CHAIN = 20;                 // stop the follow-up sync from looping without end

  var current = null;       // the pass in flight, or null. One sync at a time.
  var lastForcedAt = 0;     // when the server was last ASKED to notice us (sent or tried)
  var started = false;
  var listeners = [];

  /** The UI re-renders from these; it never waits for a sync to finish. */
  function onChange(fn) { listeners.push(fn); }
  function emit(info) {
    listeners.forEach(function (fn) { try { fn(info); } catch (err) { /* a listener must not break sync */ } });
  }

  // ------------------------------------------------------------------ requests
  function getJson(url) {
    return fetch(url, { redirect: 'follow' }).then(function (res) { return res.json(); });
  }

  /** GET ?key= — health check, used by the setup screen. */
  function health(conn) {
    return getJson(conn.url + '?key=' + encodeURIComponent(conn.key));
  }

  /** GET ?key=&op=bootstrap — shop name, employees with pinHash, today's taps. */
  function fetchBootstrap(conn) {
    return getJson(conn.url + '?key=' + encodeURIComponent(conn.key) + '&op=bootstrap');
  }

  /** POST — string body, no headers. `events: []` with a status is a valid heartbeat. */
  function postBatch(conn, events, status) {
    return fetch(conn.url, {
      method: 'POST',
      body: JSON.stringify({ key: conn.key, device: conn.device, events: events, status: status }),
      redirect: 'follow',
    }).then(function (res) { return res.json(); });
  }

  function buildStatus() {
    return Promise.all([SMDb.pendingInfo(), SMDb.getPersisted()]).then(function (r) {
      return { pending: r[0].pending, oldest: r[0].oldest, persisted: r[1], version: APP_VERSION };
    });
  }

  // ------------------------------------------------------------------ sync
  /**
   * One pass: send every waiting tap oldest first, delete exactly what came back in
   * `accepted`. With `force` it posts even when nothing is waiting — that is the
   * heartbeat, which the Sheet needs to know the tablet is alive.
   *
   * Never rejects: a failure comes back as { ok: false, error }.
   */
  function onePass(force) {
    return SMDb.getConn().then(function (conn) {
      if (!conn) return { skipped: 'not set up' };
      return Promise.all([SMDb.allEvents(), buildStatus()]).then(function (r) {
        var events = r[0], status = r[1];
        if (!events.length && !force) return { skipped: 'nothing waiting' };
        return postBatch(conn, events, status).then(function (data) {
          if (!data || !data.ok) throw new Error((data && data.error) || 'server said no');
          var accepted = data.accepted || [];
          var isAccepted = {};
          accepted.forEach(function (id) { isAccepted[id] = true; });
          var confirmed = events.filter(function (ev) { return isAccepted[ev.event_id]; });
          // file them under "today" first: they must not disappear from the screens
          // between leaving the outbox and the next bootstrap
          return SMDb.addToToday(confirmed)
            .then(function () { return SMDb.deleteEvents(accepted); })
            .then(function () { return SMDb.setSync({ lastSyncAt: new Date().toISOString(), lastError: null }); })
            .then(function () { return { ok: true, accepted: accepted.length, inserted: data.inserted || 0 }; });
        });
      });
    }).catch(function (err) {
      var message = err && err.message ? err.message : String(err);
      return SMDb.setSync({ lastError: message }).then(function () { return { ok: false, error: message }; });
    });
  }

  /**
   * A pass, plus the follow-up CLAUDE.md rule 4 asks for: if it succeeded and the outbox
   * is still not empty, go again at once (a tap made during a sync must not wait 30 s for
   * the next timer). On failure we stop — the outbox stays full when the server is
   * unreachable, and retrying straight away would spin.
   *
   * The follow-up calls this, not syncNow(), so it is never turned away by the one-at-a-
   * time guard below: it IS the pass in flight.
   */
  function chain(reason, force, depth) {
    return onePass(force).then(function (result) {
      emit({ reason: reason, result: result });
      if (result && result.ok && depth < MAX_CHAIN) {
        return SMDb.pendingInfo()
          .then(function (p) { return p.pending > 0 ? chain(reason + '+again', false, depth + 1) : result; })
          .catch(function () { return result; });
      }
      return result;
    });
  }

  /**
   * One sync at a time. An ordinary pass that arrives while another is running is simply
   * dropped — the one in flight sends the same outbox.
   *
   * A FORCED pass is different: it waits its turn and then goes. Dropping it was the
   * 1.0.0-rc2 bug — HEARTBEAT_EVERY_MS is an exact multiple of SYNC_EVERY_MS, so every
   * heartbeat tick landed in the same tick as a 30-second pass, saw the in-flight flag and
   * vanished without a trace. See docs/DECISIONS.md "The heartbeat that never fired".
   */
  function syncNow(reason, opts) {
    var force = !!(opts && opts.force);
    if (force) lastForcedAt = Date.now();
    if (current) {
      if (!force) return Promise.resolve({ skipped: 'already running' });
      // .catch first: a forced pass must still go even if the one it is waiting for broke
      return current.catch(function () { /* its own result, not ours */ })
        .then(function () { return syncNow(reason, opts); });
    }
    var mine = chain(reason, force, (opts && opts.depth) || 0).then(function (result) {
      if (current === mine) current = null;
      return result;
    });
    current = mine;
    return mine;
  }

  /** CLAUDE.md rule 8: every 5 minutes, even with an empty outbox. */
  function heartbeat() { return syncNow('heartbeat', { force: true }); }

  /**
   * Is the Sheet owed a heartbeat? Asked on every 30-second tick rather than armed on a
   * second timer of its own, because elapsed time is the thing that matters: Chrome
   * freezes timers while the tablet's screen is asleep, and a tablet coming back has to
   * report in at once, not up to five minutes later.
   */
  function heartbeatDue(now) {
    return (now || Date.now()) - lastForcedAt >= HEARTBEAT_EVERY_MS;
  }

  /** Network failures read as "Failed to fetch"; the manager needs something it can act on. */
  function friendlyError(err) {
    var message = err && err.message ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed/i.test(message)) {
      return 'Could not reach that link. Check the tablet’s Wi-Fi and the link.';
    }
    if (message === 'bad key') return 'The pairing key was not accepted.';
    if (message === 'bad json') return 'The link answered, but not with ShiftMate.';
    return message;
  }

  /**
   * Setup: check a connection WITHOUT saving it. Both the health check and bootstrap must
   * pass, so the manager cannot save a link that answers but holds no staff list.
   */
  function testConnection(conn) {
    if (!SMState.looksLikeWebAppUrl(conn.url)) {
      return Promise.resolve({ ok: false,
        error: 'That is not the web app link. It should start https://script.google.com/macros/s/ and end /exec.' });
    }
    if (!SMState.looksLikePairingKey(conn.key)) {
      return Promise.resolve({ ok: false, error: 'The pairing key is 8 digits.' });
    }
    return health(conn).then(function (reply) {
      if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'The link did not answer as ShiftMate.');
      var startedAt = Date.now();
      return fetchBootstrap(conn).then(function (data) {
        if (!data || !data.ok) throw new Error((data && data.error) || 'Could not read the staff list.');
        return { ok: true, data: data, startedAt: startedAt, finishedAt: Date.now() };
      });
    }).catch(function (err) {
      return { ok: false, error: friendlyError(err) };
    });
  }

  /** Save a connection that testConnection() has already proved, with its staff list. */
  function saveConnection(conn, tested) {
    return SMDb.setConn(conn)
      .then(function () { return applyBootstrap(tested.data, tested.startedAt, tested.finishedAt); })
      .then(function () { return { ok: true }; });
  }

  function applyBootstrap(data, startedAt, finishedAt) {
    return SMDb.setBootstrap(data, startedAt).then(function () {
      return SMDb.setSync({
        lastBootstrapAt: new Date().toISOString(),
        serverTime: data.serverTime || null,
        driftMs: SMState.clockDrift(data.serverTime, startedAt, finishedAt),
        lastError: null,
      });
    });
  }

  function refreshBootstrap() {
    return SMDb.getConn().then(function (conn) {
      if (!conn) return { skipped: 'not set up' };
      // note when the request goes out: the answer describes today as it was at that
      // moment, so setBootstrap() keeps anything confirmed after it (see db.js)
      var startedAt = Date.now();
      return fetchBootstrap(conn).then(function (data) {
        if (!data || !data.ok) throw new Error((data && data.error) || 'server said no');
        return applyBootstrap(data, startedAt, Date.now())
          .then(function () { return { ok: true, employees: (data.employees || []).length }; });
      });
    }).catch(function (err) {
      return { ok: false, error: friendlyError(err) };
    }).then(function (result) {
      emit({ reason: 'bootstrap', result: result });
      return result;
    });
  }

  /**
   * Save taps locally, then start a sync. Deliberately does not wait for the sync:
   * the UI carries on the moment IndexedDB has the taps (CLAUDE.md rule 1).
   */
  function record(events) {
    return SMDb.addEvents(events).then(function () {
      emit({ reason: 'tap' });
      syncNow('tap');
      return events;
    });
  }

  /**
   * One timer decides both jobs, every 30 seconds: send what is waiting, and if the Sheet
   * has not heard from us for five minutes, post anyway. Two separate timers is what broke
   * in 1.0.0-rc2 — see syncNow() above.
   */
  function tick() {
    if (heartbeatDue()) return heartbeat();
    return syncNow('timer');
  }

  function start() {
    if (started) return;
    started = true;
    window.addEventListener('online', function () { syncNow('online'); refreshBootstrap(); });
    window.addEventListener('offline', function () { emit({ reason: 'offline' }); });
    // Back from a sleeping screen or from the background: report in now, not in 30 s.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && heartbeatDue()) heartbeat();
    });
    setInterval(tick, SYNC_EVERY_MS);
    setInterval(refreshBootstrap, BOOTSTRAP_EVERY_MS);
  }

  return {
    SYNC_EVERY_MS: SYNC_EVERY_MS, HEARTBEAT_EVERY_MS: HEARTBEAT_EVERY_MS,
    BOOTSTRAP_EVERY_MS: BOOTSTRAP_EVERY_MS,
    health: health, fetchBootstrap: fetchBootstrap, postBatch: postBatch, buildStatus: buildStatus,
    testConnection: testConnection, saveConnection: saveConnection, friendlyError: friendlyError,
    syncNow: syncNow, heartbeat: heartbeat, heartbeatDue: heartbeatDue,
    refreshBootstrap: refreshBootstrap, record: record,
    onChange: onChange, start: start,
  };
})();

if (typeof module !== 'undefined') module.exports = SMSync;

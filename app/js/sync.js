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
  /**
   * Since M6-0 every call is a POST with the device token in the body, and nothing travels in a
   * URL (docs/M6-PLAN.md §2.1). A tablet with no token yet — one upgraded from 1.0.x that has not
   * claimed its registration — keeps using the old shapes, which the Sheet still answers, until
   * the claim goes through.
   */
  function hasToken(conn) { return !!(conn && conn.token); }

  /** POST {op:'health'} — used when connecting. The old GET is the fallback for a saved key. */
  function health(conn) {
    if (hasToken(conn)) return SMAuth.post(conn, 'health', null, {});
    return fetch(conn.url + '?key=' + encodeURIComponent(conn.key), { redirect: 'follow' })
      .then(function (res) { return res.json(); });
  }

  /** The staff list, their pinHashes, today's taps, the open shifts and the PIN policy. */
  function fetchBootstrap(conn) {
    if (hasToken(conn)) {
      return SMAuth.post(conn, 'bootstrap', null, { status: null }).then(unwrap);
    }
    return fetch(conn.url + '?key=' + encodeURIComponent(conn.key) + '&op=bootstrap', { redirect: 'follow' })
      .then(function (res) { return res.json(); });
  }

  /**
   * A reply in the new envelope carries its payload in `data`; the legacy shapes are flat. The
   * screens only ever see the flat shape, so this is the one place that knows the difference.
   */
  function unwrap(reply) {
    if (!reply || reply.ok !== true) return reply;
    if (!reply.data) return reply;
    var out = { ok: true, serverTime: reply.serverTime || null };
    Object.keys(reply.data).forEach(function (k) { out[k] = reply.data[k]; });
    return out;
  }

  /** POST the outbox. `events: []` with a status is a valid heartbeat. */
  function postBatch(conn, events, status) {
    if (hasToken(conn)) {
      return SMAuth.post(conn, 'events', null, { events: events, status: status }).then(unwrap);
    }
    return fetch(conn.url, {
      method: 'POST',
      body: JSON.stringify({ key: conn.key, device: conn.device, events: events, status: status }),
      redirect: 'follow',
    }).then(function (res) { return res.json(); });
  }

  /**
   * Connect this device as the shop's one shop tablet: the pairing key goes out once, a token
   * comes back, and the key is never written to IndexedDB (docs/M6-PLAN.md "Change A").
   *
   * `claim` is the rc3 migration: an upgraded tablet takes over the registration its key-signed
   * POSTs created, instead of being refused as a second shop tablet.
   */
  function connectTablet(conn, key, opts) {
    var op = (opts && opts.claim) ? 'claimTablet' : 'connectTablet';
    return SMAuth.post(conn, op, { deviceName: conn.device }, { key: key, requestId: newId() })
      .then(unwrap);
  }

  function newId() {
    return (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(16).slice(2);
  }

  function buildStatus() {
    return Promise.all([SMDb.pendingInfo(), SMDb.getPersisted()]).then(function (r) {
      return { pending: r[0].pending, held: r[0].held, oldest: r[0].oldest,
               persisted: r[1], version: APP_VERSION };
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
      // held taps are left out: the Sheet has already refused them until the licence is sorted
      return Promise.all([SMDb.sendableEvents(), buildStatus()]).then(function (r) {
        var events = r[0], status = r[1];
        if (!events.length && !force) return { skipped: 'nothing waiting' };
        return postBatch(conn, events, status).then(function (data) {
          if (!data || !data.ok) throw new Error(replyError(data, 'server said no'));
          var accepted = data.accepted || [];
          // taps the trial does not cover: keep them, stop offering them (docs/M6-PLAN.md §3.4)
          var deferred = data.deferred || [];
          var isAccepted = {};
          accepted.forEach(function (id) { isAccepted[id] = true; });
          var confirmed = events.filter(function (ev) { return isAccepted[ev.event_id]; });
          // file them under "today" first: they must not disappear from the screens
          // between leaving the outbox and the next bootstrap
          return SMDb.addToToday(confirmed)
            .then(function () { return SMDb.deleteEvents(accepted); })
            .then(function () { return SMDb.holdEvents(deferred); })
            .then(function () { return SMDb.setSync({ lastSyncAt: new Date().toISOString(), lastError: null }); })
            .then(function () {
              return { ok: true, accepted: accepted.length, deferred: deferred.length,
                       inserted: data.inserted || 0 };
            });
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
        // `sendable`, not `pending`: a held tap is not waiting for us, and chaining on it would
        // spin the follow-up sync for as long as the trial stayed over
        return SMDb.pendingInfo()
          .then(function (p) { return p.sendable > 0 ? chain(reason + '+again', false, depth + 1) : result; })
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

  /**
   * Network failures read as "Failed to fetch"; the manager needs something it can act on.
   * The server's own error codes carry a `message` with them, and those are used as they stand —
   * this is for what the browser throws and for the two legacy strings an older Sheet still sends.
   */
  function friendlyError(err) {
    var message = err && err.message ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed/i.test(message)) {
      return 'Could not reach that link. Check the tablet’s Wi-Fi and the link.';
    }
    if (message === 'bad key') return 'The pairing key was not accepted.';
    if (message === 'bad json') return 'The link answered, but not with ShiftMate.';
    return message;
  }

  /** What a failed reply says, in a sentence: the server's own message, or its code. */
  function replyError(reply, fallback) {
    if (!reply) return fallback;
    if (reply.message) return reply.message;
    if (reply.error === 'bad key') return 'The pairing key was not accepted.';
    if (reply.error === 'bad json') return 'The link answered, but not with ShiftMate.';
    return reply.error || fallback;
  }

  /**
   * Setup: connect this tablet as the shop's one shop tablet, and save what comes back.
   *
   * The order matters. The link and the key are checked for shape before the network is touched;
   * then the server issues a device token; then the staff list is read with that token. Only a
   * token that the server really issued is saved, and the pairing key is never saved at all —
   * `conn` is built without one (docs/M6-PLAN.md "Change A").
   *
   * A second shop tablet is refused by the server, not by this app: the reply says which tablet
   * already holds the slot and how much it still has waiting.
   */
  function connect(conn, key) {
    if (!SMState.looksLikeWebAppUrl(conn.url)) {
      return Promise.resolve({ ok: false, field: 'url',
        error: 'That is not the web app link. It should start https://script.google.com/macros/s/ and end /exec.' });
    }
    if (!SMState.looksLikePairingKey(key)) {
      return Promise.resolve({ ok: false, field: 'key', error: 'The pairing key is 8 digits.' });
    }
    var saved = { url: conn.url, device: conn.device, key: '', token: '', deviceId: '',
                  deviceKind: 'shop_tablet' };
    return connectTablet(saved, key, {}).then(function (reply) {
      if (!reply || !reply.ok) {
        return { ok: false, field: reply && reply.error === 'BAD_KEY' ? 'key' : null,
                 error: replyError(reply, 'The link did not answer as ShiftMate.'),
                 existing: reply && reply.existing };
      }
      saved.token = reply.token;
      saved.deviceId = reply.deviceId;
      saved.deviceKind = reply.deviceKind || 'shop_tablet';
      // the token is this device's identity from here on; the key is not written anywhere
      return SMDb.setConn(saved).then(function () {
        var startedAt = Date.now();
        return fetchBootstrap(saved).then(function (data) {
          if (!data || !data.ok) {
            return { ok: false, error: replyError(data, 'Could not read the staff list.') };
          }
          return applyBootstrap(data, startedAt, Date.now())
            .then(function () { return { ok: true, data: data }; });
        });
      });
    }).catch(function (err) {
      return { ok: false, error: friendlyError(err) };
    });
  }

  /**
   * An upgraded 1.0.x tablet: it still has the pairing key it saved, and no token. Claim the
   * device registration its key-signed POSTs created, then forget the key for good.
   *
   * Until this succeeds the tablet keeps syncing the old way, so a shop with no Wi-Fi on upgrade
   * day loses nothing and nobody is locked out (docs/M6-PLAN.md §2.7).
   */
  function claimRegistration() {
    return SMDb.getConn().then(function (conn) {
      if (!conn || conn.token || !conn.key) return { skipped: 'nothing to claim' };
      return connectTablet(conn, conn.key, { claim: true }).then(function (reply) {
        if (!reply || !reply.ok) {
          return { ok: false, error: replyError(reply, 'Could not claim this tablet.') };
        }
        return SMDb.setConn({ url: conn.url, device: conn.device, key: '', token: reply.token,
                              deviceId: reply.deviceId, deviceKind: reply.deviceKind || 'shop_tablet' })
          .then(function () { return refreshBootstrap(); })
          .then(function () { return { ok: true, deviceId: reply.deviceId }; });
      });
    }).catch(function (err) {
      return { ok: false, error: friendlyError(err) };
    });
  }

  /** The ShiftMate admin's key, checked by the server — it is not stored on this tablet. */
  function adminSignIn(key) {
    return SMDb.getConn().then(function (conn) {
      if (!conn) return { ok: false, error: 'This tablet is not connected.' };
      SMAuth.setAdminKey(key);
      if (!conn.token) {
        // a 1.0.x tablet that has not claimed yet still holds the key it saved, so it can check
        // the digits itself — exactly as that version did
        var matches = SMPin.sameHash(String(key), String(conn.key || ''));
        if (!matches) SMAuth.clearAdminKey();
        return { ok: matches, error: matches ? null : 'That pairing key didn’t match.' };
      }
      return SMAuth.post(conn, 'adminSignIn', null, { admin: true }).then(function (reply) {
        if (reply && reply.ok) return { ok: true };
        return { ok: false, error: replyError(reply, 'That pairing key didn’t match.'),
                 code: reply && reply.error };
      });
    }).catch(function (err) {
      return { ok: false, error: friendlyError(err) };
    });
  }

  function applyBootstrap(data, startedAt, finishedAt) {
    // the licence is good again (extended, or bought): free the held taps and send them now, rather
    // than leaving a shop that has just paid watching them sit there until the next 30-second tick
    var release = (!data.trial || !data.trial.locked) ? SMDb.releaseHeld() : Promise.resolve(0);
    return release.then(function (freed) {
      if (freed) setTimeout(function () { syncNow('released'); }, 0);
      return SMDb.setBootstrap(data, startedAt);
    }).then(function () {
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
        if (!data || !data.ok) throw new Error(replyError(data, 'server said no'));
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
    window.addEventListener('online', function () {
      claimRegistration().then(function () { syncNow('online'); refreshBootstrap(); });
    });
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
    connect: connect, connectTablet: connectTablet, claimRegistration: claimRegistration,
    adminSignIn: adminSignIn, replyError: replyError, friendlyError: friendlyError,
    syncNow: syncNow, heartbeat: heartbeat, heartbeatDue: heartbeatDue,
    refreshBootstrap: refreshBootstrap, record: record,
    onChange: onChange, start: start,
  };
})();

if (typeof module !== 'undefined') module.exports = SMSync;

/**
 * ShiftMate — who this device is, and who is standing in front of it (docs/M6-PLAN.md §2).
 *
 * Three secrets, three lifetimes:
 *   device token   issued by the server, kept in IndexedDB, sent with every request. It says
 *                  WHICH DEVICE this is, and nothing about who is using it.
 *   manager PIN    typed on the keypad, held in memory for 5 minutes, sent with every manager
 *                  request. It says WHO is asking. The server checks it every single time — this
 *                  window is a convenience on the device, never an authorisation.
 *   pairing key    the ShiftMate admin's key. NEVER stored (docs/M6-PLAN.md "Change A"): it is
 *                  typed when the admin screen is opened, kept in memory for that screen only, and
 *                  forgotten on the way out. Connecting a tablet uses it once and then drops it.
 *
 * Nothing here is persisted but the token. A variable dies with the page; IndexedDB does not, and
 * this tablet sits on a shop counter.
 *
 * Browser-only apart from the window logic, which takes `now` so the Node tests can drive it.
 */
'use strict';
var SMAuth = (function () {
  var WINDOW_MS = 5 * 60 * 1000;          // how long a typed manager PIN is remembered

  // in memory only, on purpose
  var unlock = null;                      // { empId, pin, openedAt }
  var adminKey = null;                    // the pairing key, while the admin screen is open
  var listeners = [];

  function onClose(fn) { listeners.push(fn); }
  function emitClosed(reason) {
    listeners.forEach(function (fn) { try { fn(reason); } catch (err) { /* never break the caller */ } });
  }

  // ------------------------------------------------------------------ the unlock window
  /** A manager has just proved their PIN. Remember it for WINDOW_MS. */
  function openWindow(empId, pin, now) {
    unlock = { empId: String(empId), pin: String(pin), openedAt: Number(now) || Date.now() };
    return unlock;
  }

  function isOpen(now) {
    if (!unlock) return false;
    return (Number(now) || Date.now()) - unlock.openedAt < WINDOW_MS;
  }

  function msLeft(now) {
    if (!unlock) return 0;
    var left = WINDOW_MS - ((Number(now) || Date.now()) - unlock.openedAt);
    return left > 0 ? left : 0;
  }

  function who(now) { return isOpen(now) ? unlock.empId : null; }

  /**
   * Forget the PIN. Called on the timeout, on leaving the manager area, on pagehide, when the
   * screen goes away — and on any BAD_PIN or PIN_LOCKED from the server, because at that point
   * what we are holding is wrong and sending it again only burns a try.
   */
  function close(reason) {
    var had = !!unlock;
    unlock = null;
    if (had) emitClosed(reason || 'closed');
  }

  /** The auth block for a manager request, or null when the window has expired. */
  function authBlock(now) {
    return isOpen(now) ? { empId: unlock.empId, pin: unlock.pin } : null;
  }

  // ------------------------------------------------------------------ the admin key
  function setAdminKey(key) { adminKey = String(key || '') || null; }
  function hasAdminKey() { return !!adminKey; }
  function getAdminKey() { return adminKey; }
  function clearAdminKey() { adminKey = null; }

  // ------------------------------------------------------------------ requests
  /**
   * One POST to the web app. Plain string body, no headers (CLAUDE.md rule 3), every secret in
   * the body and none in the URL.
   *
   * `opts.auth` adds the manager PIN, `opts.admin` adds the pairing key, `opts.requestId` makes it
   * idempotent. A BAD_PIN or PIN_LOCKED reply closes the unlock window on the way back.
   */
  function post(conn, op, payload, opts) {
    var options = opts || {};
    var body = { op: op };
    if (conn && conn.token) body.token = conn.token;
    if (conn && conn.device) body.device = conn.device;
    if (options.requestId) body.requestId = options.requestId;
    if (options.auth) {
      var auth = authBlock(options.now);
      if (!auth) return Promise.resolve({ ok: false, error: 'PIN_WINDOW_CLOSED',
                                          message: 'Enter your PIN again.' });
      body.auth = auth;
    }
    if (options.admin) {
      if (!adminKey) return Promise.resolve({ ok: false, error: 'BAD_KEY',
                                              message: 'Enter the pairing key again.' });
      body.key = adminKey;
    }
    if (options.key) body.key = options.key;            // connecting: used once, never stored
    if (payload) body.payload = payload;
    if (options.events) body.events = options.events;
    if (options.status) body.status = options.status;

    return fetch(conn.url, { method: 'POST', body: JSON.stringify(body), redirect: 'follow' })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.ok === false && (data.error === 'BAD_PIN' || data.error === 'PIN_LOCKED')) {
          close(data.error);
        }
        if (data && data.ok === false && data.error === 'BAD_KEY') clearAdminKey();
        return data;
      });
  }

  // ------------------------------------------------------------------ wiring
  /** Close the window when the page goes away or is hidden: a counter tablet is left unattended. */
  function start() {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', function () { close('pagehide'); clearAdminKey(); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { close('hidden'); clearAdminKey(); }
    });
  }

  return {
    WINDOW_MS: WINDOW_MS,
    openWindow: openWindow, isOpen: isOpen, msLeft: msLeft, who: who, close: close,
    authBlock: authBlock, onClose: onClose,
    setAdminKey: setAdminKey, hasAdminKey: hasAdminKey, getAdminKey: getAdminKey,
    clearAdminKey: clearAdminKey,
    post: post, start: start,
  };
})();

if (typeof module !== 'undefined') module.exports = SMAuth;

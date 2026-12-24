/**
 * ShiftMate — PIN checking and the 3-strikes lockout (pure).
 *
 * A PIN is never stored on the tablet in plain text (CLAUDE.md rule 7). bootstrap gives
 * pinHash = lowercase hex SHA-256 of `pairingKey:empId:pin`; the keypad's four digits are
 * hashed the same way and the two hashes are compared.
 *
 * The SHA-256 function is injected — WebCrypto in Chrome, node:crypto in the tests — the
 * same way backend/Logic.gs takes sha256Bytes, so the one hash rule is tested on both sides.
 * The lockout functions take and return a plain object, so db.js can persist it in
 * IndexedDB (it must survive a reload: closing the app may not clear a lock).
 */
'use strict';
var SMPin = (function () {
  var MAX_FAILS = 3;
  var LOCK_MS = 60 * 1000;

  // ------------------------------------------------------------------ hashing
  /** Exactly the string backend/Logic.gs pinHash() hashes. */
  function hashInput(pairingKey, empId, pin) {
    return String(pairingKey) + ':' + String(empId) + ':' + String(pin).trim();
  }

  /** sha256Hex is injected: (string) -> hex string or Promise of one. */
  function pinHash(sha256Hex, pairingKey, empId, pin) {
    return Promise.resolve(sha256Hex(hashInput(pairingKey, empId, pin)));
  }

  /** Compare two hex hashes without an early exit. */
  function sameHash(a, b) {
    a = String(a == null ? '' : a).toLowerCase();
    b = String(b == null ? '' : b).toLowerCase();
    if (!a.length || a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  /** Does `pin` match this employee's pinHash from bootstrap? */
  function verify(sha256Hex, pairingKey, empId, pin, expectedHash) {
    if (!/^\d{4}$/.test(String(pin))) return Promise.resolve(false);
    return pinHash(sha256Hex, pairingKey, empId, pin).then(function (h) {
      return sameHash(h, expectedHash);
    });
  }

  /** WebCrypto SHA-256 — the tablet's sha256Hex. Only touched in a browser. */
  function browserSha256Hex(str) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then(function (buf) {
      var b = new Uint8Array(buf), hex = '';
      for (var i = 0; i < b.length; i++) hex += (b[i] < 16 ? '0' : '') + b[i].toString(16);
      return hex;
    });
  }

  // ------------------------------------------------------------------ lockout
  // locks: { '<emp_id>': { fails: 0..n, lockedUntil: epoch ms or 0 } }
  function entryOf(locks, empId) {
    var e = locks && locks[empId];
    return { fails: (e && e.fails) || 0, lockedUntil: (e && e.lockedUntil) || 0 };
  }

  function copy(locks) {
    var out = {};
    Object.keys(locks || {}).forEach(function (k) {
      out[k] = { fails: locks[k].fails, lockedUntil: locks[k].lockedUntil };
    });
    return out;
  }

  function lockedMsLeft(locks, empId, now) {
    var left = entryOf(locks, empId).lockedUntil - Number(now);
    return left > 0 ? left : 0;
  }

  function isLocked(locks, empId, now) { return lockedMsLeft(locks, empId, now) > 0; }

  function clearFailures(locks, empId) {
    var out = copy(locks);
    delete out[empId];
    return out;
  }

  /** One wrong PIN. The MAX_FAILS-th in a row locks this employee for LOCK_MS. */
  function recordFailure(locks, empId, now) {
    var out = copy(locks), e = entryOf(out, empId), t = Number(now);
    var expired = e.lockedUntil && e.lockedUntil <= t;        // a finished lock starts a fresh count
    var fails = expired ? 1 : e.fails + 1;
    var lockedUntil = fails >= MAX_FAILS ? t + LOCK_MS : (e.lockedUntil > t ? e.lockedUntil : 0);
    out[empId] = { fails: fails, lockedUntil: lockedUntil };
    return out;
  }

  /**
   * One call for the PIN screen: pass the verify() result, get back the locks to persist
   * and what to show the staff member.
   */
  function registerAttempt(locks, empId, now, ok) {
    var next = ok ? clearFailures(locks, empId) : recordFailure(locks, empId, now);
    return {
      ok: !!ok,
      locks: next,
      locked: isLocked(next, empId, now),
      lockedMsLeft: lockedMsLeft(next, empId, now),
      triesLeft: ok ? MAX_FAILS : Math.max(0, MAX_FAILS - entryOf(next, empId).fails),
    };
  }

  /** Drop finished locks so the stored object does not grow forever. */
  function pruneLocks(locks, now) {
    var out = {}, t = Number(now);
    Object.keys(locks || {}).forEach(function (k) {
      var e = entryOf(locks, k);
      if (e.lockedUntil > t || (e.fails && !e.lockedUntil)) out[k] = e;
    });
    return out;
  }

  return {
    MAX_FAILS: MAX_FAILS, LOCK_MS: LOCK_MS,
    hashInput: hashInput, pinHash: pinHash, sameHash: sameHash, verify: verify,
    browserSha256Hex: browserSha256Hex,
    isLocked: isLocked, lockedMsLeft: lockedMsLeft, recordFailure: recordFailure,
    clearFailures: clearFailures, registerAttempt: registerAttempt, pruneLocks: pruneLocks,
  };
})();

if (typeof module !== 'undefined') module.exports = SMPin;

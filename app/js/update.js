/**
 * ShiftMate — installing a new version on a tablet nobody is watching.
 *
 * The tablet sits on a shop counter running pinned, all day. A service worker that called
 * skipWaiting() on install would reload the page under whoever is standing there: mid-PIN,
 * or on My day with a finger over "Start break". So a new version downloads in the
 * background and then WAITS. It is let through only when all three are true:
 *
 *   - the screen is Home,
 *   - nobody is signed in,
 *   - no tap is being saved (SMUi.view.busy).
 *
 * Which is exactly the state the tablet idles in, so in practice the update lands within
 * seconds of the last person walking away, and never while someone is using it.
 *
 * A tap already recorded is safe either way — it is in IndexedDB before anything else
 * (CLAUDE.md rule 1) and the new version sends it. The reload is about the screen, not
 * the data.
 */
'use strict';
var SMUpdate = (function () {
  var CHECK_EVERY_MS = 30 * 60 * 1000;   // ask the server for a new version every 30 min
  var IDLE_POLL_MS = 5 * 1000;           // backstop for the hook SMUi.goHome() calls

  var reg = null;
  var pending = null;        // the installed-but-waiting worker, or null
  var applying = false;      // we have asked it to take over; the reload is coming
  var polling = null;

  /** Only the one quiet state is safe. Anything else and the update keeps waiting. */
  function safeToReload() {
    if (typeof SMUi === 'undefined') return false;
    var view = SMUi.view;
    return view.screen === 'home' && !view.busy && !view.empId;
  }

  function isWaiting() { return !!pending && !applying; }

  /**
   * Let the waiting version take over, if now is a good moment. The reload itself happens
   * on `controllerchange`, once the new worker is actually in charge — reloading before
   * that would just re-run the old version.
   */
  function applyIfSafe() {
    if (!isWaiting() || !safeToReload()) return false;
    applying = true;
    pending.postMessage({ type: 'SM_ACTIVATE_UPDATE' });
    return true;
  }

  /** SMUi.goHome() calls this, so an update lands the moment the tablet goes quiet. */
  function onIdle() { return applyIfSafe(); }

  /** Watch one worker until it is installed and waiting its turn. */
  function track(worker) {
    if (!worker) return;
    var check = function () {
      if (worker.state === 'installed' && navigator.serviceWorker.controller) {
        pending = reg.waiting || worker;
        applyIfSafe();
      }
    };
    worker.addEventListener('statechange', check);
    check();
  }

  function watch(registration) {
    reg = registration;
    if (reg.waiting && navigator.serviceWorker.controller) {
      pending = reg.waiting;
      applyIfSafe();
    }
    reg.addEventListener('updatefound', function () { track(reg.installing); });
  }

  function check() {
    return reg ? Promise.resolve(reg.update()).catch(function () { /* offline: try later */ })
               : Promise.resolve();
  }

  function start() {
    if (!('serviceWorker' in navigator)) return Promise.resolve(null);

    // Reload only for an update WE asked for. The very first install also fires
    // controllerchange (the worker claims this page), and reloading then would be a
    // pointless flicker on every freshly installed tablet.
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (applying) window.location.reload();
    });

    // updateViaCache:'none' — the default, 'imports', lets the HTTP cache answer the
    // update check for js/version.js, and the version is the only thing that changes
    // between releases (see tests/e2e/sw-version.spec.js).
    return navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' })
      .then(function (registration) {
        watch(registration);
        setInterval(check, CHECK_EVERY_MS);
        window.addEventListener('online', check);
        clearInterval(polling);
        polling = setInterval(applyIfSafe, IDLE_POLL_MS);
        return registration;
      })
      .catch(function (err) {
        // No service worker is not fatal: the app still runs, it just will not open
        // offline. The manager panel shows "Offline ready: No".
        console.error('[shiftmate] service worker not registered', err);
        return null;
      });
  }

  return {
    CHECK_EVERY_MS: CHECK_EVERY_MS,
    start: start, check: check, onIdle: onIdle, applyIfSafe: applyIfSafe,
    safeToReload: safeToReload, isWaiting: isWaiting,
  };
})();

if (typeof module !== 'undefined') module.exports = SMUpdate;

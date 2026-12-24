/**
 * ShiftMate — start-up.
 *
 * Asks for persistent storage, reads the saved connection, draws Home from whatever is
 * already in IndexedDB (so the tablet opens with no Wi-Fi), then starts the sync loops.
 * Nothing on screen waits for the network.
 */
'use strict';
(function () {
  function boot() {
    SMUi.wire();
    SMUi.tickClocks();
    setInterval(SMUi.tickClocks, 1000);
    SMSync.onChange(function () { SMUi.refresh(); });

    SMDb.requestPersist()
      .then(function () { return SMDb.getConn(); })
      .then(function (conn) {
        if (!conn) {
          SMUi.show('setup');              // the real setup screen comes in M3
          return null;
        }
        return SMUi.reload().then(function () {
          SMUi.goHome();                   // cached employees and taps: works offline
          SMSync.start();
          SMSync.heartbeat();              // say hello to the Sheet right after a restart

          return SMSync.refreshBootstrap().then(function () { return SMUi.refresh(); });
        });
      })
      .catch(function (err) {
        console.error('[shiftmate] start-up failed', err);
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

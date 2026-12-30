/**
 * ShiftMate — start-up.
 *
 * Asks for persistent storage, reads the saved connection, draws Home from whatever is
 * already in IndexedDB (so the tablet opens with no Wi-Fi), then starts the sync loops.
 * With no connection saved it opens straight to setup instead.
 * Nothing on screen waits for the network.
 *
 * The service worker is registered separately and never blocks any of this: the first
 * launch of a brand-new tablet needs Wi-Fi anyway (there is nothing cached and no
 * connection saved), and from then on it is the service worker that serves this page.
 */
'use strict';
(function () {
  function boot() {
    SMUi.wire();
    SMManager.wire();
    SMUi.tickClocks();
    setInterval(SMUi.tickClocks, 1000);
    SMSync.onChange(function () { SMUi.refresh(); });
    SMUpdate.start();                    // keep a copy of the app on the tablet
    SMAuth.start();                      // forget a typed PIN when the page goes away

    SMDb.requestPersist()
      .then(function () { return SMUi.reload(); })
      .then(function () { return SMDb.getConn(); })
      .then(function (conn) {
        if (!conn) {
          SMManager.openSetup({ changing: false });
          return null;
        }
        SMUi.goHome();                     // cached employees and taps: works offline
        SMSync.start();
        SMSync.heartbeat();                // say hello to the Sheet right after a restart
        // Upgraded from 1.0.x? Trade the saved pairing key for a device token and forget the key.
        // It needs the network, so it is simply tried again on the next `online` event.
        return SMSync.claimRegistration()
          .then(function () { return SMSync.refreshBootstrap(); })
          .then(function () { return SMUi.refresh(); });
      })
      .catch(function (err) {
        console.error('[shiftmate] start-up failed', err);
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

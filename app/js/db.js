/**
 * ShiftMate — local storage on the tablet (IndexedDB).
 *
 * Three stores:
 *   outbox    taps waiting to be sent, keyPath event_id. Written BEFORE any network
 *             call (CLAUDE.md rule 1) and deleted only once the server lists the id
 *             in `accepted` (rule 2).
 *   cache     the last bootstrap: employees (with pinHash), today's server-side taps,
 *             the shop name, and the shifts the Sheet holds with no Out. This is what
 *             makes PIN checks and "who is working" work with no Wi-Fi (rule 6).
 *   settings  connection (url, pairing key, device name), the PIN lockout counters,
 *             whether storage is persisted, and the last sync/bootstrap results.
 *
 * Browser-only: covered by the end-to-end tests, not the Node unit tests.
 */
'use strict';
var SMDb = (function () {
  var DB_NAME = 'shiftmate';
  var DB_VERSION = 1;
  var OUTBOX = 'outbox', CACHE = 'cache', SETTINGS = 'settings';
  var dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, { keyPath: 'event_id' });
        if (!db.objectStoreNames.contains(CACHE)) db.createObjectStore(CACHE, { keyPath: 'k' });
        if (!db.objectStoreNames.contains(SETTINGS)) db.createObjectStore(SETTINGS, { keyPath: 'k' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }

  function tx(store, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var req = fn(t.objectStore(store));
        t.oncomplete = function () { resolve(req ? req.result : undefined); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function getRow(store, k) { return tx(store, 'readonly', function (s) { return s.get(k); }); }
  function putRow(store, row) { return tx(store, 'readwrite', function (s) { return s.put(row); }); }
  function delRow(store, k) { return tx(store, 'readwrite', function (s) { return s.delete(k); }); }

  // ------------------------------------------------------------------ outbox
  /**
   * Save taps. One transaction, so the no_break + out pair lands together or not at all.
   * put(), not add(), so re-saving the same event_id can never throw.
   */
  function addEvents(events) {
    return tx(OUTBOX, 'readwrite', function (s) {
      (events || []).forEach(function (ev) { s.put(ev); });
      return null;
    });
  }

  function addEvent(ev) { return addEvents([ev]); }

  /**
   * EVERY waiting tap, oldest first (CLAUDE.md rule 4 — send sorted by tablet_time).
   * Includes taps from earlier days: those must still be sent. Only the display layer
   * narrows to today, via SMState.todayOnly().
   */
  function allEvents() {
    return tx(OUTBOX, 'readonly', function (s) { return s.getAll(); }).then(function (rows) {
      return (rows || []).sort(function (a, b) {
        var x = String(a.tablet_time), y = String(b.tablet_time);
        return x < y ? -1 : x > y ? 1 : 0;      // ISO strings with fixed ms sort as times
      });
    });
  }

  /**
   * The taps a sync may actually send: everything in the outbox except the ones the Sheet has
   * DEFERRED (docs/M6-PLAN.md §3.4). A deferred tap was made after the trial ended, so the Sheet
   * neither stored it nor accepted it; re-sending it every 30 seconds would be pointless traffic,
   * and deleting it would throw away a record that becomes payroll the day the shop licenses
   * ShiftMate. So it waits here, held, until a bootstrap says the shop is no longer locked.
   */
  function sendableEvents() {
    return allEvents().then(function (rows) {
      return rows.filter(function (ev) { return !ev.held; });
    });
  }

  /** Mark taps as held: not deleted, not retried, still counted on the screens. */
  function holdEvents(ids) {
    if (!ids || !ids.length) return Promise.resolve(0);
    var wanted = {};
    ids.forEach(function (id) { wanted[id] = true; });
    return tx(OUTBOX, 'readwrite', function (s) {
      var req = s.getAll();
      req.onsuccess = function () {
        (req.result || []).forEach(function (ev) {
          if (wanted[ev.event_id] && !ev.held) {
            ev.held = true;
            s.put(ev);
          }
        });
      };
      return null;
    }).then(function () { return ids.length; });
  }

  /**
   * The licence is good again: let every held tap be sent. Resolves with how many were freed, so
   * the caller can start a sync at once instead of leaving them until the next 30-second tick.
   */
  function releaseHeld() {
    var freed = 0;
    return tx(OUTBOX, 'readwrite', function (s) {
      var req = s.getAll();
      req.onsuccess = function () {
        (req.result || []).forEach(function (ev) {
          if (ev.held) {
            delete ev.held;
            freed++;
            s.put(ev);
          }
        });
      };
      return null;
    }).then(function () { return freed; });
  }

  function deleteEvents(ids) {
    if (!ids || !ids.length) return Promise.resolve();
    return tx(OUTBOX, 'readwrite', function (s) {
      ids.forEach(function (id) { s.delete(id); });
      return null;
    });
  }

  /**
   * What the heartbeat reports and the screens count: how many are waiting and since when.
   *
   * `pending` is EVERYTHING in the outbox, held taps included, because that is what would be lost
   * if this tablet were replaced — the Sheet is told the true number. `held` says how many of them
   * are waiting for the licence rather than for Wi-Fi, which is a different sentence on the panel
   * and a different thing to do about it.
   */
  function pendingInfo() {
    return allEvents().then(function (rows) {
      var held = rows.filter(function (ev) { return ev.held; });
      var sendable = rows.filter(function (ev) { return !ev.held; });
      return { pending: rows.length, held: held.length, sendable: sendable.length,
               oldest: rows.length ? rows[0].tablet_time : null,
               oldestSendable: sendable.length ? sendable[0].tablet_time : null };
    });
  }

  // ------------------------------------------------------------------ connection
  /**
   * url + device token + device id + kind + name.
   *
   * The pairing key is NOT here (docs/M6-PLAN.md "Change A"). A tablet types it once to get a
   * token and then forgets it; the ShiftMate admin screen asks for it again every time it is
   * opened. `key` only ever holds a value on a tablet upgraded from 1.0.x, which stored one — it
   * is used to claim the device registration and is cleared the moment that succeeds.
   */
  function getConn() {
    return getRow(SETTINGS, 'conn').then(function (r) {
      if (!r || !r.url) return null;
      return { url: r.url, device: r.device, key: r.key || '', token: r.token || '',
               deviceId: r.deviceId || '', deviceKind: r.deviceKind || 'shop_tablet' };
    });
  }

  function setConn(c) {
    return putRow(SETTINGS, { k: 'conn', url: String(c.url || '').trim(),
                              device: String(c.device || '').trim(),
                              key: String(c.key || '').trim(),
                              token: String(c.token || '').trim(),
                              deviceId: String(c.deviceId || '').trim(),
                              deviceKind: String(c.deviceKind || 'shop_tablet').trim() });
  }

  function clearConn() { return delRow(SETTINGS, 'conn'); }

  // ------------------------------------------------------------------ bootstrap cache
  function getBootstrap() {
    return getRow(CACHE, 'bootstrap').then(function (r) { return r || null; });
  }

  /**
   * Remember taps the server has confirmed, so the screens keep showing them once they
   * leave the outbox. Without this a tap would disappear from Home and My day the moment
   * it synced, until the next bootstrap ten minutes later.
   * The next bootstrap replaces this list with the server's own, which is the real truth
   * (it also reflects anything a manager corrected in the Sheet).
   */
  function addToToday(events) {
    if (!events || !events.length) return Promise.resolve();
    return getRow(CACHE, 'bootstrap').then(function (boot) {
      if (!boot) return undefined;                 // no employees cached yet: nothing to show
      var today = (boot.today || []).slice();
      var have = {};
      today.forEach(function (ev) { have[ev.event_id] = true; });
      events.forEach(function (ev) {
        if (have[ev.event_id]) return;
        have[ev.event_id] = true;
        today.push({ event_id: ev.event_id, emp_id: ev.emp_id, action: ev.action,
                     time: ev.tablet_time, confirmedAt: Date.now() });
      });
      boot.today = today;
      return putRow(CACHE, boot);
    });
  }

  /**
   * Store a fresh bootstrap. `startedAt` is when its request was sent (Date.now()).
   *
   * The server builds its list of today's taps when the request arrives, so a tap that
   * synced while the request was in flight is missing from the answer. Overwriting blindly
   * would erase that tap from the screens — it has already left the outbox, so nothing
   * else holds it. Any locally confirmed tap newer than `startedAt` is therefore carried
   * over. A tap confirmed BEFORE the request went out is not carried over: the server had
   * it by then, so if it is missing now a manager deleted it and the server is right.
   */
  function setBootstrap(b, startedAt) {
    return getRow(CACHE, 'bootstrap').then(function (prev) {
      var today = (b.today || []).slice();
      var have = {};
      today.forEach(function (ev) { have[ev.event_id] = true; });
      var since = Number(startedAt) || 0;
      ((prev && prev.today) || []).forEach(function (ev) {
        if (!ev.confirmedAt || ev.confirmedAt < since || have[ev.event_id]) return;
        have[ev.event_id] = true;
        today.push(ev);
      });
      return putRow(CACHE, { k: 'bootstrap', shopName: b.shopName || '', employees: b.employees || [],
                             today: today, serverTime: b.serverTime || null,
                             // how to check a PIN offline: which hash the server sent and the salt
                             // it used (docs/M6-PLAN.md §2.4a). An older deployment sends none, and
                             // then pin.js falls back to the pairing-key rule an rc3 tablet used.
                             policy: b.policy || null,
                             device: b.device || null,
                             // no `trial` field at all means no limit: an older deployment can
                             // never lock a tablet by accident (docs/M6-PLAN.md §3.2)
                             trial: b.trial || null,
                             // null, not [], when the reply has no openShifts at all: an empty
                             // list means "the Sheet says nobody is stuck", and the manager
                             // screen words the notice differently when it knows that
                             openShifts: Array.isArray(b.openShifts) ? b.openShifts : null,
                             fetchedAt: new Date().toISOString() });
    });
  }

  // ------------------------------------------------------------------ PIN lockout
  function getLocks() {
    return getRow(SETTINGS, 'locks').then(function (r) { return (r && r.locks) || {}; });
  }

  function setLocks(locks) { return putRow(SETTINGS, { k: 'locks', locks: locks || {} }); }

  // ------------------------------------------------------------------ sync state
  function emptySync() {
    return { lastSyncAt: null, lastBootstrapAt: null, lastError: null,
             serverTime: null, driftMs: null };
  }

  function getSync() {
    return getRow(SETTINGS, 'sync').then(function (r) { return r || emptySync(); });
  }

  /**
   * Merge into the stored row — every field already there is carried over.
   *
   * Read and write inside ONE transaction. The start-up heartbeat and the first bootstrap
   * each patch this row within milliseconds of each other, and a read in one transaction
   * followed by a write in another loses whichever of them landed first: the manager panel
   * then said "Not synced yet" until the next heartbeat five minutes later. IndexedDB runs
   * readwrite transactions on the same store one after another, so this cannot interleave.
   */
  function setSync(patch) {
    return tx(SETTINGS, 'readwrite', function (s) {
      var req = s.get('sync');
      req.onsuccess = function () {
        var row = req.result || emptySync();
        Object.keys(patch || {}).forEach(function (k) { row[k] = patch[k]; });
        row.k = 'sync';
        s.put(row);
      };
      return null;
    });
  }

  // ------------------------------------------------------------------ persistent storage
  /** CLAUDE.md rule 8: ask once at start-up and remember the answer for the heartbeat. */
  function requestPersist() {
    if (!navigator.storage || !navigator.storage.persist) return Promise.resolve(false);
    return navigator.storage.persist().then(function (granted) {
      return putRow(SETTINGS, { k: 'persisted', value: !!granted }).then(function () { return !!granted; });
    }).catch(function () { return false; });
  }

  function getPersisted() {
    return getRow(SETTINGS, 'persisted').then(function (r) { return !!(r && r.value); });
  }

  return {
    DB_NAME: DB_NAME, open: open,
    addEvent: addEvent, addEvents: addEvents, allEvents: allEvents, deleteEvents: deleteEvents,
    sendableEvents: sendableEvents, holdEvents: holdEvents, releaseHeld: releaseHeld,
    pendingInfo: pendingInfo,
    getConn: getConn, setConn: setConn, clearConn: clearConn,
    getBootstrap: getBootstrap, setBootstrap: setBootstrap, addToToday: addToToday,
    getLocks: getLocks, setLocks: setLocks,
    getSync: getSync, setSync: setSync,
    requestPersist: requestPersist, getPersisted: getPersisted,
  };
})();

if (typeof module !== 'undefined') module.exports = SMDb;

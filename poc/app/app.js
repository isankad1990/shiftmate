/* ShiftMate proof-of-concept — offline outbox + sync to Google Apps Script.
 *
 * Every tap becomes an event with a random event_id and is written to IndexedDB FIRST.
 * A sync loop sends waiting events to the Apps Script web app and deletes only the
 * ones the server confirms. If the network drops mid-sync, the same events are sent
 * again later and the server ignores the ones it already has (at-least-once + dedupe).
 */
'use strict';

const DB_NAME = 'shiftmate-poc';
const STORE = 'outbox';
const SYNC_EVERY_MS = 30000;
let syncing = false;
let sentThisSession = 0;

const $ = (id) => document.getElementById(id);
const log = (msg) => {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  $('log').textContent = line + '\n' + $('log').textContent;
  console.log('[shiftmate] ' + msg);
};

// ---------------------------------------------------------------- config
const cfg = () => JSON.parse(localStorage.getItem('shiftmate-cfg') || 'null');
const saveCfg = (c) => localStorage.setItem('shiftmate-cfg', JSON.stringify(c));

// ---------------------------------------------------------------- IndexedDB outbox
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'event_id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function withStore(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const addEvent = (ev) => withStore('readwrite', (s) => s.add(ev));
const allEvents = () => withStore('readonly', (s) => s.getAll());
const deleteEvents = (ids) => withStore('readwrite', (s) => { ids.forEach((id) => s.delete(id)); return null; });

// ---------------------------------------------------------------- UI helpers
async function refresh() {
  const pending = (await allEvents()).length;
  $('pending').textContent = pending;
  $('sent').textContent = sentThisSession;
  const online = navigator.onLine;
  $('net').textContent = online ? 'Online' : 'Offline — saving on tablet';
  $('net').className = online ? 'on' : 'off';
}

function show(configured) {
  $('setup').classList.toggle('hidden', configured);
  $('app').classList.toggle('hidden', !configured);
  $('status').classList.toggle('hidden', !configured);
}

// ---------------------------------------------------------------- tap
async function tap(action) {
  const ev = {
    event_id: crypto.randomUUID(),
    employee: $('who').value,
    action,
    tablet_time: new Date().toISOString(),
  };
  await addEvent(ev);                    // saved locally before anything else
  log(`saved ${action} for ${ev.employee} (${ev.event_id.slice(0, 8)})`);
  await refresh();
  sync();
}

// ---------------------------------------------------------------- sync
async function sync() {
  const c = cfg();
  if (!c || syncing) return;
  const events = await allEvents();
  if (!events.length) return;
  syncing = true;
  try {
    // A string body is sent as text/plain: a "simple" request with no CORS preflight,
    // which Apps Script web apps cannot answer.
    const res = await fetch(c.url, {
      method: 'POST',
      body: JSON.stringify({ key: c.key, device: c.device, events }),
      redirect: 'follow',
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'server said no');
    await deleteEvents(data.accepted);
    sentThisSession += data.accepted.length;
    $('last').textContent = new Date().toLocaleTimeString();
    log(`synced ${data.accepted.length} (new rows: ${data.inserted})`);
  } catch (err) {
    log(`sync failed, will retry: ${err.message}`);
  } finally {
    syncing = false;
    refresh();
  }
}

// ---------------------------------------------------------------- setup
async function testConnection(c) {
  const res = await fetch(`${c.url}?key=${encodeURIComponent(c.key)}`, { redirect: 'follow' });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'not ok');
  return data;
}

async function init() {
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('sw.js');
    } catch (err) {
      log('service worker failed: ' + err.message);
    }
  }
  if (navigator.storage && navigator.storage.persist) {
    const granted = await navigator.storage.persist();
    $('persist').textContent = granted ? 'Protected' : 'Not protected yet';
  }
  $('save').onclick = async () => {
    const c = { url: $('url').value.trim(), key: $('key').value.trim(), device: $('device').value.trim() };
    try {
      const d = await testConnection(c);
      saveCfg(c);
      show(true);
      log(`connected · sheet has ${d.rows} rows`);
    } catch (err) {
      alert('Could not connect: ' + err.message);
    }
  };
  $('reset').onclick = () => { localStorage.removeItem('shiftmate-cfg'); show(false); };
  $('sync').onclick = sync;
  document.querySelectorAll('[data-action]').forEach((b) => { b.onclick = () => tap(b.dataset.action); });
  window.addEventListener('online', () => { refresh(); sync(); });
  window.addEventListener('offline', refresh);
  setInterval(sync, SYNC_EVERY_MS);
  show(!!cfg());
  await refresh();
  sync();
}

init();

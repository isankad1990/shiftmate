# Build plan — Stage 1 tablet app

Work one milestone at a time. At the end of each: run the tests, summarise what changed, and wait for Isanka's OK.

## M1 — Data layer (no UI polish yet)
- `app/js/db.js`: IndexedDB stores `outbox` (keyPath `event_id`), `cache` (bootstrap: employees, today, shopName),
  `settings` (url, key, device). Request `navigator.storage.persist()` at start.
- `app/js/sync.js`: POST outbox (sorted by `tablet_time`), delete only `accepted`, follow-up sync if not empty,
  triggers (tap, online, 30 s), heartbeat every 5 min, bootstrap every 10 min + on online.
- `app/js/state.js`: pure functions — status of each employee today, next action (table in `docs/API.md`),
  hours so far, `no_break` timestamp = `out` − 1 ms. Unit-test these with `node --test tests/`.
- `app/js/pin.js`: WebCrypto SHA-256 hash, compare with `pinHash`, 3-strikes 1-minute lockout per employee.
- **Done when:** unit tests pass for state.js and pin.js (incl. a hash that matches `backend/test` vectors).

## M2 — Screens
- Home, PIN, My day, No-break confirm, per `docs/UI-SPEC.md` and `docs/design/`. Offline banner, idle timeouts.
- **Done when:** a Playwright test walks a full shift (In → Break start → Break end → Out) and a no-break shift.

## M3 — Manager & setup
- First-time setup screen, manager PIN, status panel, Sync now / Refresh / Change connection.
- The pairing key is the owner's master code: a "Use pairing key" link accepts the 8 digits at any time.
- Warn if the tablet clock differs from `serverTime` by more than 2 minutes.
- Notice if any employee has a shift from an earlier day with no Out ("fix it in the Google Sheet").
- No link to the Google Sheet from the tablet (it would escape Android app pinning): plain text instead.
- **Done when:** a Playwright test does first setup against the fake Apps Script and shows ✅.

## M4 — Offline + PWA
- `sw.js` app-shell cache with `CACHE_VERSION`, `manifest.json` (landscape, standalone, icons).
- **Done when:** Playwright: go offline → reload → app opens → taps queue → back online → synced, no duplicates;
  lost reply → re-send → still no duplicates (reuse `poc/test/test_offline_poc.py` ideas, fake server returns
  `bootstrap` too).

## M5 — Real backend + emulator

### M5a — code (done)
- `bootstrap` also returns `openShifts`: shifts with no Out in the 14 shop days before today, built with
  `SM.buildShifts` so the tablet and the weekly report agree, and so a time a manager fixes closes the shift.
- The manager's "never clocked out" notice uses that list plus the tablet's own records, deduplicated, and
  drops the "From this tablet's records" sentence once the Sheet has answered with a list.
- `docs/DEPLOY.md` written; `APP_VERSION` bumped to `1.0.0-rc1`.
- **Done when:** backend + app unit tests and the Playwright suite pass (they do).

### M5b — the real deployment (Isanka, by hand)
- Follow `docs/DEPLOY.md`: paste the backend, *Manage deployments › Edit › New version*, check `bootstrap`
  in a browser, drag `app/` onto the existing Netlify site, check `_headers`, deal with the Netlify badge.
- Then the emulator (Pixel Tablet, API 36): install, first setup, shifts for 2 test employees, airplane-mode
  test, check the Time log, the open-shift notice, and a TEST report.
- **First run done (30 Dec 2026): everything passed except the five findings below** — see
  `docs/DECISIONS.md` "The emulator run".

### M5b-2 — the emulator findings (code, done)
- A manager's edit of a **time** reached `onEdit` with no `e.oldValue` and no `e.value`, so Original value
  and the whole Audit row came out blank. The Time log now keeps a last column **Tablet time** that `doPost`
  writes and nobody edits; Original value reads that, New value is read back off the cell after the edit.
  *Set up / repair* adds the column to the running Sheet and fills it in for untouched rows.
- The offline banner no longer says "0 entries will sync".
- *Set web app link…* answers with the HTTP code and one sentence instead of Google's error page.
- `docs/DEPLOY.md`: UTF-8 on every `Get-Content`, the new Netlify drop zone and project visibility, the
  badge, and how to type a time in this Sheet's locale.
- `APP_VERSION` bumped to `1.0.0-rc2`.
- **Done when:** 35 backend tests, 89 app unit tests and 63 Playwright tests pass (they do), and the
  emulator run is repeated from §4.8.

### M5b-3 — whole-minute rounding (code, done)
- The report calculates on whole minutes: every tap time is floored in `SM.floorMinute`, called from
  `SM.shiftCells`, so the owner can add the week up by hand from the times the report prints. The tablet
  mirrors the rule in `SMState.floorMinute`.

### M5b-4 — the heartbeat fix (code, done)
- **The 5-minute heartbeat never fired on its own** (found on the emulator, 1.0.0-rc2): `HEARTBEAT_EVERY_MS`
  is an exact multiple of `SYNC_EVERY_MS` and both timers were armed in the same tick, so every heartbeat
  landed in the same tick as a 30-second pass, hit the in-flight guard and was dropped without a trace.
  One 30-second timer now does both jobs and asks *how long since the Sheet last heard from us*; a forced
  pass that arrives mid-sync waits its turn instead of being thrown away. `tests/e2e/heartbeat.spec.js`
  advances a fake clock eleven minutes and counts the POSTs.
- The service worker answers a navigation with the cached `index.html` **only for `/` and `/index.html`**;
  a file URL gets the file.
- `APP_VERSION` bumped to `1.0.0-rc3`, which is also how the switched-off Netlify badge reaches a tablet.
- **Done when:** 41 backend tests, 94 app unit tests and the Playwright suite pass (they do), and the
  emulator run is repeated from §4.8 — including a quiet half hour that must produce heartbeats.

## M6 — trial, roles, devices and licensing

The whole plan is `docs/M6-PLAN.md` (approved 30 Dec 2026). Order: **M6-0** auth spine → **M6a** trial
lock → **M6b** staff management in the app → **M6c** time corrections in the app → **M6d** devices and
licensing → **M6e** hand-over. One milestone at a time.

### M6-0 — the auth spine (code, done; `APP_VERSION 1.1.0-rc1`)
- Every operation is a POST with the device token in the body: `health`, `bootstrap`, `events`,
  `connectTablet`, `claimTablet`, `adminSignIn`, `managerSignIn` (`docs/API.md`). No secret in a URL.
- Server-issued 256-bit device tokens, stored only as a peppered hash; **one active shop tablet per
  shop**, enforced by the server; a **Devices** tab as a rendered view of the registry.
- Manager PINs verified in Apps Script on every request, with the 3-strikes / 1-minute lockout mirrored
  from `app/js/pin.js`; `requestId` makes writes idempotent; wrong pairing keys are rate-limited.
- `PIN_SALT` replaces the pairing key as the `pinHash` salt, so **no device stores the key**, and
  `Change pairing key…` rotates both.
- A 1.0.x tablet keeps working (legacy GET + key-signed POST) and claims its own registration.
- Migration fix from the real Sheet (31 Dec 2026): a heartbeat adopts the name-keyed Tablet status row
  a pre-M6 tablet wrote, deletes the stale blank-id row when both exist, and *Set up / repair* heals a
  Sheet already in that state; the offline alert ignores stale rows; the Devices tab is rewritten on
  every heartbeat. `docs/DEPLOY.md` §5a.
- `1.1.0-rc2`: the manager panel's "This tablet" card fits its rows at 1280x800 and scrolls inside
  itself beyond that, with `tests/e2e/panel-fit.spec.js` holding it at the tablet's own size.
- **Done when:** 82 backend tests, 111 app unit tests and 81 Playwright tests pass (they do), and the
  emulator run is repeated from `docs/DEPLOY.md` §4.8.

### M6a — the trial lock (code, done; `APP_VERSION 1.2.0-rc1`)
- `TRIAL_END` script property, a shop-local date set only from **ShiftMate › Set trial end date…**
  (and removed by **Clear trial (licensed)**). No property = no limit. The trial runs to the END of
  that day in shop time, computed once in `SM.shopInstant`.
- `bootstrap` carries `trial` (endDate, endsAt, daysLeft, locked, lastWeek, contact). Two new
  Settings rows hold the ShiftMate contact a locked screen shows.
- Taps are judged by their OWN time: made before the end date, stored however late they sync; made
  after it, returned in `deferred` and held on the tablet - not deleted, not retried - until a
  bootstrap says the shop is unlocked, then sent with their original times.
- A locked tablet shows the lock screen instead of Home; the Manager door stays open, read-only, with
  Sync now enabled. Managers see the date and the days left; staff see nothing until it locks.
- **48-hour offline grace** (§3.4a): out of touch with the Sheet for more than ten minutes, the
  tablet keeps recording past the end date and warns managers. The server stays authoritative.
- The weekly report, the updated report and the offline alert are untouched - pinned by a test that
  reads the source of `tick` and friends.
- Also: the sign-in screen's subtitle is the shop name, and "Use pairing key" is now
  **ShiftMate admin**.
- `1.2.0-rc2`, from the emulator run: a revoke can no longer be undone by a sync in flight (every
  script-property read-modify-write is under one re-entrant lock helper, and `touchDevice_` takes an
  id and patches three fields); the manager card is redesigned for a 680-tall screen with the
  technical facts in a Details grid; the panel header says "Admin / ShiftMate" for the pairing-key
  door; the ShiftMate contact phone keeps its leading zero.
- **Done when:** 98 backend tests, 120 app unit tests and 99 Playwright tests pass (they do), and the
  trial is exercised on the emulator.

## M6-hand-over — the real tablet (unchanged from the original M6 list)
- Real Galaxy Tab A11+: battery protection Maximum, app pinning, screen timeout, landscape lock.
- **Screen timeout / stay awake.** Chrome freezes a page's timers while the screen is asleep, so a sleeping
  tablet sends no heartbeat and the Sheet will call it offline. Decide one of: screen timeout set to the
  longest the tablet offers (30 min) plus *Developer options › Stay awake while charging* with the tablet
  always on its charger, or accept the gap and widen the backend's offline window. Check on the real device
  that a heartbeat arrives within a minute of the screen coming back on (`SMSync` asks for one on
  `visibilitychange` as well as on every 30-second tick).
- Remove test data (`removeTestData`, delete `TestData.gs`), set Settings (shop name, owner email), real staff.
- One-page guide for the owner: adding staff, fixing a forgotten time, where reports go.

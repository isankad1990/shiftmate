# ShiftMate — staff time clock for a small NZ shop (Stage 1)

Read this file first, then `docs/PLAN.md`, `docs/API.md` and `docs/UI-SPEC.md`.
**Read `docs/DECISIONS.md` before changing behaviour** — it records why each choice was made, including several settled by a test that disproved an assumption.

## What we are building
A **very simple tablet time clock** for one shop (≤10 staff, NZ, shop closes before 7 pm).
Staff tap their name, enter a 4-digit PIN, and record **In → Break start → Break end → Out**
(one main/meal break per shift; a short shift may clock out with **No break** after a confirm).
Every **Sunday 10:00 pm (Pacific/Auckland)** the backend emails a weekly .xlsx report (Mon–Sun)
to the owner and saves a copy to Google Drive. **The tablet must keep working with no Wi-Fi.**

## Architecture (decided — do not change without asking Isanka)
- **`app/` — the staff tablet app: an installable PWA (plain HTML/CSS/JS, no framework, no build step).**
  Hosted on Netlify (static, HTTPS). Installed from Chrome on a Samsung Galaxy Tab A11+ (11", landscape),
  locked with Android app pinning. Must open and work fully offline.
- **`backend/` — Google Apps Script bound to the owner's Google Sheet** (already built, tested and
  running in Isanka's test Sheet). Deployed as a web app (Execute as: Me, Access: Anyone).
  The Sheet *is* the admin panel: Employees, Time log (managers correct times here), Settings, Reports, Audit, Tablet status.
- **`poc/` — proof-of-concept that proved the offline approach.** Reference only; the new app replaces it.
  `poc/app/app.js` has the working IndexedDB outbox + sync loop to build on.

## Non-negotiable rules for the tablet app
1. **Write locally first.** Every tap becomes an event `{event_id: crypto.randomUUID(), emp_id, action, tablet_time}`
   saved to IndexedDB *before* any network call. The UI never waits for the network.
2. **At-least-once + idempotent.** Re-send until the server lists the `event_id` in `accepted`; only then delete it
   locally. The server dedupes by `event_id`, so re-sending is always safe. An id in **`deferred`**
   (the trial ended before that tap) is the other answer: **hold it — do not delete it and do not
   retry it** until a `bootstrap` reports the shop unlocked (M6a).
3. **POST as a plain string body** (`fetch(url, {method:'POST', body: JSON.stringify(...)})` → `text/plain`).
   Never set `Content-Type: application/json` or custom headers: Apps Script cannot answer a CORS preflight.
4. **Sync triggers:** after each tap, on the `online` event, every 30 s, and **again immediately after a sync
   if the outbox is still not empty** (POC bug: taps made during a sync waited 30 s). Send events sorted by `tablet_time`.
5. **`no_break` is sent with `tablet_time` 1 ms *before* the matching `out`.**
6. **Offline start-up:** a service worker caches the app shell; the employee list (with PIN hashes) and today's
   taps are cached in IndexedDB from the last `bootstrap`, so PIN checks and "who is working" work offline.
7. **PINs never stored in plain text on the tablet.** Compare `sha256hex(salt + ':' + empId + ':' + pin)`
   (WebCrypto) with `pinHash` from bootstrap, where the salt is `policy.pinSalt` (`pinAlgo`
   `sha256-salt-v2`) or, for a 1.0.x app, the pairing key (`sha256-v1`). 3 wrong tries → that
   employee's sign-in locked for 1 minute. **The pairing key itself is never stored on a device**
   (M6-0 "Change A"): it is typed once to obtain a device token, and the admin screen asks again
   each time. Manager PINs are 6 digits, staff 4; `bootstrap` says which per employee.
8. **Heartbeat:** every 5 min (and with every sync) send `status {pending, oldest, persisted, version}`.
   Call `navigator.storage.persist()` at start-up and report the result.
9. Bump `APP_VERSION` in `app/js/version.js` on every release so tablets pick up the new version.
   `sw.js` imports that file and builds `CACHE_VERSION` from it, so nothing else is edited by hand.
10. Staff UI is simple and large: touch targets ≥ 64 px, no sync logs or debug info on staff screens.

## Backend rules
- `Logic.gs` and `Report.gs` are pure (no Apps Script services) so they run in Node tests. Keep it that way.
- After changing backend code, run the tests (below). Isanka then pastes the files into Apps Script and must
  **Deploy › Manage deployments › Edit › New version** for the web app (timers use the latest saved code).
- Do not change the API (`docs/API.md`) without updating both sides and the tests.

## Commands
- Backend logic tests: `node --test backend/test/*.test.js`  (98 tests, all must pass)
- App unit tests: `node --test tests/*.test.js`  (120 tests)
- Report formula check (optional, needs LibreOffice recalc script): `RECALC_PY=/path/recalc.py python3 backend/test/validate_report_xlsx.py`
- App end-to-end tests: `npx playwright test` (99 tests, Chromium, one worker) against the fake Apps Script in
  `tests/e2e/fake-apps-script.js`, which mimics Apps Script's 302 redirect + CORS header and runs the real
  `backend/Logic.gs`. Put new tests in `tests/`.
- Local run: `python3 -m http.server 8800 -d app` and open http://localhost:8800 (localhost is a secure context).
- Deploying by hand (Apps Script new version, Netlify drag-and-drop, emulator checks): `docs/DEPLOY.md`.

## Working with Isanka (the developer)
- Work **one milestone at a time** from `docs/PLAN.md`. Stop after each milestone, show what changed and the
  test results, and wait for confirmation before the next.
- Explain decisions plainly; short Sinhala summaries are welcome for new concepts, keep technical terms in English.
- Prefer measuring over assuming: write or run a test that proves the behaviour.
- Verify any claim about browser/Android/Apps Script behaviour (docs or a test) before relying on it.
- Ask before adding dependencies, a framework or a build step.

## Status (30 Dec 2026)
- Backend built and verified in real Google: TEST report emailed + saved to Drive with correct totals.
- POC verified: offline save → sync with no duplicates on desktop Chrome and the Android emulator (Pixel Tablet, API 36).
- M1–M4 done and pushed: data layer, screens, manager + setup, offline/PWA.
- M5a done (code only): `bootstrap` returns `openShifts`, the manager notice uses it, `docs/DEPLOY.md` written.
- M5b: the web app is deployed and answers; the app is on Netlify; the **emulator run passed** except five
  findings, all fixed in code as M5b-2 (APP_VERSION 1.0.0-rc2). The biggest: Apps Script gives an `onEdit`
  trigger **no `e.oldValue` / `e.value` for a date cell**, so the Time log now has a last column
  **Tablet time** (written by `doPost`, never edited) and that is what *Original value* reads;
  see `docs/DECISIONS.md` "The emulator run".
- M5b-3: the report calculates on **whole minutes** — every tap time is floored to the minute in
  `SM.floorMinute` (one place: `shiftCells`), so the owner can check the hours by hand from the
  times the report prints. The TEST report said 0.57 h for the week of 28 Dec; the printed times say
  0.61. The tablet uses the same rule. See `docs/DECISIONS.md` "Whole minutes".
- M5b-4: the **5-minute heartbeat never fired on its own** (emulator, rc2). `HEARTBEAT_EVERY_MS` is an
  exact multiple of `SYNC_EVERY_MS`, so every heartbeat tick shared a tick with a 30-second pass, hit the
  in-flight guard and vanished. One 30-second timer now does both jobs by elapsed time, a forced pass
  waits its turn instead of being dropped, and the service worker answers a navigation from the cache only
  for `/` and `/index.html`. `APP_VERSION 1.0.0-rc3`; the Netlify badge is now off in Netlify settings and
  reaches a tablet with this release. See `docs/DECISIONS.md` "The heartbeat that never fired".
- **M6 (31 Dec 2026): the plan is `docs/M6-PLAN.md`, approved with three changes** — the shop tablet no
  longer stores the pairing key (`PIN_SALT` salts `pinHash` instead), `setDeviceLimit` is a Sheet-only
  licensing setting, and a 48-hour offline grace replaces a pairing-key override on the trial lock screen.
  Milestones: M6-0 auth spine → M6a trial lock → M6b staff management → M6c time corrections →
  M6d devices and licensing → M6e hand-over. One at a time; stop and show the tests after each.
- **M6-0 done (code only), `APP_VERSION 1.1.0-rc1`:** every operation is now a POST with a device token
  in the body (`docs/API.md`); one shop tablet per shop, enforced by the server; manager PINs verified
  server-side with the same 3-strike lockout; `requestId` makes writes idempotent; a 1.0.x tablet keeps
  working and claims its own registration (`claimTablet`). The Sheet gained a **Devices** tab and the
  properties `PIN_SALT`, `DEVICE_PEPPER`, `MANAGER_DEVICE_LIMIT`, `LEGACY_KEY_POSTS`.
  Note: the **ShiftMate admin door now needs Wi-Fi** — a manager's own PIN still opens the panel offline.
- **M6-0 migration fix (31 Dec 2026), from the real Sheet with v6 deployed and the app still rc3:** a
  heartbeat now **adopts** the name-keyed Tablet status row a pre-M6 tablet wrote instead of appending a
  second one, deletes the stale blank-id row when both exist, and *Set up / repair* heals a Sheet that is
  already in that state. The offline alert ignores stale blank-id rows - it would have sent one false
  "tablet is offline" email per frozen row. The **Devices** tab is now rewritten on every heartbeat, so
  Last seen and App version are live rather than menu-refreshed. See `docs/DEPLOY.md` §5a.
- **M6-0 verified on the real backend (v7) and 1.1.0-rc1 on Netlify (31 Dec 2026):** the rc3 emulator
  tablet upgraded and migrated cleanly - panel shows *The shop tablet* / *ShiftMate device D1*, Devices
  holds D1 only with Pre-token empty, and a staff PIN checked offline against the new salt.
- **1.1.0-rc2:** the manager panel's "This tablet" card overflowed at 1280x800 (the App version row sat
  outside it). The card now fits its rows and scrolls inside itself if a later milestone adds more;
  `tests/e2e/panel-fit.spec.js` pins it at that size and on a phone.
- **M6a done (code only), `APP_VERSION 1.2.0-rc1`:** the trial lock. `TRIAL_END` (a shop-local date,
  set only from the Sheet menu) runs to the end of that day; `bootstrap` carries `trial`; a tap made
  before the end date is stored however late it syncs and one made after it comes back `deferred` and
  is held on the tablet. A locked tablet shows a lock screen instead of Home, with the Manager door
  still open and Sync now still working. **48-hour offline grace**: out of touch with the Sheet, the
  tablet keeps recording past the end date and warns managers - the server still decides afterwards
  whether those taps count. Two Settings rows carry the ShiftMate contact shown on a locked screen.
- **M6a verified on the real backend (v8) and 1.2.0-rc1 (1 Jan 2027):** the trial date, the confirm
  wording and the panel's Trial row all read correctly on the emulator. Four fixes followed, in
  `1.2.0-rc2`: (1) **a revoke could be silently undone** — `touchDevice_` wrote back the device row
  `route_` had read before the lock, so a *Remove a device…* in between was overwritten; it now takes
  an id, re-reads under the lock, patches three fields and never touches a revoked row, and EVERY
  read-modify-write of a script property is inside one re-entrant lock helper; (2) the manager card
  is redesigned — a few full-size rows plus a compact Details grid — and tested at 800/720/680 and a
  phone, with a gutter so a scrollbar can never cover a value; (3) the panel header says "Admin /
  ShiftMate" when the pairing key was used; (4) the ShiftMate contact phone is stored as text so a
  leading zero survives.
- **Next:** Isanka repastes `Logic.gs` + `Code.gs` (and `Report.gs` if it changed), deploys a new version,
  runs **ShiftMate › Set up / repair** (it adds the Devices tab, the two Tablet status columns, `PIN_SALT`
  and the pepper), re-drops `app/` on Netlify, then repeats `docs/DEPLOY.md` §3a/§3c and §4.8 — including
  a quiet half hour, which must produce heartbeats (Tablet status "Last seen" moving on its own). Watch
  for the tablet claiming its registration: the Devices tab should show one shop tablet with **Pre-token**
  empty. Then turn `LEGACY_KEY_POSTS` off (`docs/DEPLOY.md` §6). **M6a is not built yet — wait for the OK.**

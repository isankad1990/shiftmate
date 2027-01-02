# Decisions

Why ShiftMate behaves the way it does. Each line is a decision plus the reason it was made.
**Read this before changing behaviour** — most of these look arbitrary until you know the reason,
and several were settled after a test proved something we had assumed was wrong.

Decided by Isanka unless marked *(judgement call)* — those were made while building and are open
to being overruled.

## Reading the taps

- **The next button comes from the open shift's actions, not just the last tap.** A double tap
  or a row a manager deleted in the Sheet would otherwise offer the wrong button.
- **`in` with no break yet shows "Start break" plus "Clock out without a break".** The
  `docs/API.md` table and `S1MyDay` both say so; "Out" appears only once a break is finished or
  `no_break` is already recorded.
- **`state.js` mirrors `SM.buildShifts` from `backend/Logic.gs` rather than sharing it.** The
  backend file is not shipped to the tablet. `tests/state.test.js` feeds identical events to both
  and asserts they agree, so the tablet and the weekly report can never read a day differently.
- **Two taps at the same millisecond are ordered by action, then by `event_id`.** *(judgement call)*
  The backend breaks that tie by Sheet row order, which the tablet cannot see. It only happens
  after a manager edit — `no_break` is always 1 ms before its `out`.
- **An unfinished shift from an earlier day is hidden on the staff screens.** Nobody should be
  stuck unable to clock in. The backend still reports it as incomplete, so M3 shows the manager a
  notice to fix it in the Sheet.

## Time

- **The shop-local time zone is injected, as in `Logic.gs`, and defaults to Pacific/Auckland** —
  not the tablet's own zone. A mis-set tablet then cannot change which day a tap belongs to.
- **M3 warns if the tablet clock differs from `serverTime` by more than 2 minutes.** A wrong
  tablet clock silently writes wrong `tablet_time`, and nothing else would catch it.
- **`no_break` is stamped 1 ms before its `out`.** `CLAUDE.md` rule 5, so the pair always sorts
  into the shift it belongs to.

## Storage and sync

- **Settings live in IndexedDB, not `localStorage`.** One store to reason about, and it is what
  `navigator.storage.persist()` protects.
- **The PIN lockout is persisted in IndexedDB, keyed by `emp_id`.** In memory only, reloading the
  app or restarting the tablet would clear it.
- **`state.js` normalises the server's `time` and the outbox's `tablet_time`; the API is unchanged.**
  Changing the API would mean changing both sides and the tests.
- **`todayOnly()` is display only — sync always sends the whole outbox.** An unsent tap from an
  earlier day must still reach the Sheet.
- **The 30-second sync skips the POST when nothing is waiting; a heartbeat every 5 minutes forces
  it.** *(judgement call)* Posting every 30 seconds would burn Apps Script quota, but the Sheet still
  needs to hear from an idle tablet or it reports it offline. Since 1.0.0-rc3 one timer does both —
  see "The heartbeat that never fired".
- **A tablet sends one heartbeat the moment it starts up.** *(judgement call)* So a restarted
  tablet is not reported offline for five minutes.
- **An immediate follow-up sync runs only after a pass that succeeded and left items.**
  *(judgement call)* Fixes the POC bug where a tap made during a sync waited 30 seconds, without
  spinning when the server is unreachable.
- **Confirmed taps are copied into the cached `today` before leaving the outbox**
  (`db.js addToToday`). Found by an end-to-end test: without it a tap vanished from the screens
  the moment it synced, because the cached bootstrap could be ten minutes old.
- **`db.js setSync()` reads and writes the sync row in one IndexedDB transaction.** *(M5a.)* It used to
  read in one transaction and write in the next, and start-up fires two patches milliseconds apart —
  the heartbeat's `lastSyncAt` and the first bootstrap's `lastBootstrapAt`. Whichever landed first was
  silently dropped, so the Manager panel could say "Not synced yet" for five minutes after a restart.
  Found as a flaky end-to-end test, not by reading the code.
- **A bootstrap reply keeps any tap confirmed after its request went out** (`db.js setBootstrap`).
  Proved by `tests/e2e/race.spec.js`: the server builds its list when the request arrives, so a
  reply in flight is already stale and would otherwise erase a tap. A tap confirmed *before* the
  request is not kept — the server had it by then, so if it is missing a manager deleted it.

## PINs

- **The pairing key is the ShiftMate admin's master code**, offered on the Manager screen as "Use
  pairing key" at any time, not only before first setup. Without it, a shop with no manager-flagged
  employee could not reach the Manager screen at all. *(Since M6-0 it is checked by the server, so
  that door needs Wi-Fi — see "The auth spine".)*
- **One keypad does staff PINs, manager PINs and the 8-digit pairing key**, with the same
  3-strikes / 1-minute lockout on all three. The lockout is stored per lock key; the pairing key
  has no employee, so it uses the reserved id `__pairing__`.
- **A manager's lockout is the same counter as their staff sign-in**, because it is the same
  person and the same PIN — three wrong tries anywhere locks both.
- ~~**The pairing key is stored on the tablet, so a 4-digit PIN could be brute-forced from it.**~~
  **Half reversed in M6-0:** the key is no longer stored anywhere but the Sheet. The hashes are now
  salted with `PIN_SALT`, which *is* sent to every device, so a stolen tablet still allows an offline
  brute force — accepted, and answered by the runbook — but it no longer gives up the admin key with
  it. See "The auth spine".
- **An employee with no valid PIN does not appear on Home**, because `bootstrap` filters them out:
  4 digits for staff, 6 for a manager (4 as well until `MANAGER_PIN_STRICT` is on). Accepted; the
  owner guide explains it.

## Setup and the manager screens

- **Nothing is saved until the link and the key both work.** "Save and test" runs the health
  check and then bootstrap, and writes only if both pass — a link that answers but holds no staff
  list is not a working connection.
- **The web app link is checked before the network is touched**, so a pasted Sheet link or a
  `/dev` link gets a plain sentence instead of a confusing network error.
- **The pairing key field is masked with a Show toggle.** It is the owner's master code, and the
  tablet sits on a shop counter.
- **"Change connection" tries a sync first, then warns if anything is still waiting**, and needs
  a second confirm. Nothing waiting is ever deleted — it simply goes to whichever Sheet is
  connected next, which is what the warning says.
- **Changing the connection replaces the cached staff list wholesale**, so another shop's names
  and taps can never linger on screen.
- **No link to the Google Sheet anywhere on the tablet.** *(Isanka, M3 — this overrides
  `docs/UI-SPEC.md` §5, which has been corrected.)* Tapping a link would open Chrome and break out
  of Android app pinning. The Sheet is named in plain words instead.
- **The manager panel closes itself after 60 s idle**, and manager sign-in after 30 s like the
  staff PIN screen, so a panel left open does not sit there all afternoon.
- **Clock drift is measured against the middle of the bootstrap request**, not its reply, so a
  slow answer is not mistaken for a wrong clock. Over 2 minutes is worth a warning because a wrong
  tablet clock silently writes wrong times and nothing else would catch it.
- **The "never clocked out" notice is the Sheet's list plus the tablet's own.** *(Isanka, M5a.)*
  `bootstrap` now returns `openShifts` — every shift with no Out in the 14 shop days before today —
  so the notice is complete even for a day this tablet never saw or has long since dropped from its
  cache. The tablet still adds what it holds itself, which is the one thing the Sheet cannot know:
  a tap stuck in the outbox. Same shift from both sides is listed once.
- **Fourteen days, not the whole Time log.** *(judgement call)* Two weekly reports' worth, so
  anything still worth fixing is in it, and the list cannot grow without end on a Sheet that has
  been running for a year. Old mistakes nobody fixed are not news on a shop counter.
- **A shift the tablet can see is finished is dropped from the Sheet's list.** The server answered
  before the manager's correction, or before an Out still sitting in the outbox arrives; in both
  cases there is nothing for a manager to do. Only the server's entries are dropped that way — the
  tablet's own reading is what decided they are closed, so dropping its own would be circular.
- **`openShifts` is cached as `null`, not `[]`, when a reply does not have the field.** An empty
  list is a real answer ("the Sheet says nobody is stuck") and takes the "from this tablet's
  records" sentence off the notice; a missing field means the web app has not been redeployed yet,
  and then the tablet is back to its own records and says so. `tests/e2e/manager.spec.js` covers
  both, because a tablet in a shop will meet the old deployment during an upgrade.
- **That notice said "From this tablet's records" until the backend reported open shifts.**
  *(Isanka, M4; the words came out in M5a as planned.)* An empty notice would otherwise have read
  as "nobody is stuck", which it could not promise.
- **`toDate(null)` is not 1 January 1970.** A missing timestamp now reads as an invalid date, so
  "how long ago" and the drift check cannot silently report 56 years.

## Screens

- **System font stack, no Google Fonts — and no self-hosted webfonts either.** *(Isanka, M4 —
  this settles the question M2 left open.)* The mock-ups load Inter and Space Grotesk from a CDN;
  the tablet must open with no Wi-Fi. Self-hosting them would have meant ~200 KB more in the
  service worker cache and two more files to keep in `SHELL`, to make one shop's time clock a
  little tighter. The type is a little less tight than the mock-ups. Not revisiting this.
- **The footer says "Weekly report: Sunday 10:00 pm" with no owner email.** *(judgement call)*
  `S1Home` shows "to [OWNER EMAIL]", but `bootstrap` does not return it.
- **Offline shows the banner at once; online it waits until the oldest waiting entry is more than
  2 minutes old.** Every tap is saved locally before it syncs, so without the delay the banner
  would blink on and off all day. The footer always shows the count.
- **"Catching up. N entries are saved here and will sync in a moment."** *(judgement call)* The
  online wording is ours — `UI-SPEC` only gives the offline sentence.
- **The main button is disabled the instant it is pressed, and nothing re-renders while a tap is
  being saved.** A second press on a laggy tablet would otherwise record a second event.
- **My day always shows all four steps** (In, Break start, Break end, Out) with "Next" and "—",
  per `S1MyDay`, rather than only the taps recorded so far.

## Offline and updates (M4)

- **`sw.js` imports `js/version.js`, so `CACHE_VERSION` is never written by hand.**
  `CLAUDE.md` rule 9 says bump it on every release; a rule you have to remember is a rule that
  gets forgotten, and forgetting it means tablets quietly keep serving the old app. The cache
  name is built from `APP_VERSION` instead. This only works if the browser compares the bytes of
  *imported* scripts during an update check — `tests/e2e/sw-version.spec.js` proves on Chromium
  that it does: sw.js stayed byte-identical, only the imported constant changed, and the update
  was found (with a control pass that found nothing when nothing had changed). Nothing is
  bumped by hand; `tests/sw.test.js` fails if a version literal ever appears in sw.js.
- **The worker is registered with `updateViaCache: 'none'`.** The default, `'imports'`, lets the
  HTTP cache answer the update check for imported scripts — and `js/version.js` is the one file
  that changes in a release where nothing else did. `app/_headers` asks Netlify for `no-cache` on
  sw.js, js/version.js and index.html as well; either alone would do, and a tablet that never
  updates is expensive to diagnose from a different city.
- **The app shell is cache-first, never revalidated.** *(judgement call)* A shell file only ever
  changes with a new `CACHE_VERSION`, so there is nothing to check; and a tablet with no Wi-Fi
  must not sit waiting for a network timeout before drawing Home.
- **A navigation request is answered with the cached `index.html` whatever the path**, so an
  installed tablet opens from the home-screen icon with no Wi-Fi.
- **Nothing addressed to Apps Script is ever cached.** The fetch handler ignores every non-GET
  and every off-origin request, and names `script.google.com` / `googleusercontent.com`
  explicitly. A cached sync reply would be a wrong reply, and the sync is the one thing that must
  always be live.
- **A new version installs in the background but waits for the tablet to be idle.**
  *(judgement call)* `skipWaiting()` on install would reload the page under whoever is standing
  at the counter — mid-PIN, or with a finger over "Start break". The worker therefore sits in
  `waiting` until `app/js/update.js` sees Home, nobody signed in and no tap being saved; that is
  how the tablet idles, so in practice the update lands seconds after the last person walks away.
  A tap already made is safe either way: it is in IndexedDB before anything else and the new
  version sends it. The reload is about the screen, not the data.
- **`SMUi.goHome()` calls `SMUpdate.onIdle()`, with a 5-second poll behind it.** *(judgement
  call)* The hook makes the update land the moment the tablet goes quiet; the poll is there
  because missing the hook once would leave a tablet on the old version until someone rebooted it.
- **The update check runs every 30 minutes and on `online`, and fails silently.** A shop with no
  Wi-Fi would otherwise log an error every half hour.
- **The maskable icon is a separate file, not the 512 one re-labelled.** Android crops a maskable
  icon to the launcher's shape, so only the middle 80% is safe. The poc clock *just* fits that
  circle; `tools/make-maskable-icon.js` redraws it smaller with real margin. Placeholder artwork
  like the poc icons — M6 replaces both.
- **The manager panel has a "Works without Wi-Fi" row.** *(judgement call)* It is the one thing
  about M4 that can silently not be true on a given tablet, and M5 installs on a real device from
  a different city.

## Deploying and the pairing key (M5b)

- **The web app link is typed into the Sheet once and saved in Script Properties
  (`WEB_APP_URL`), never read from `ScriptApp.getService().getUrl()`.** *(Isanka, M5b — found in
  the real Sheet.)* `getService().getUrl()` returned a `/exec` link with a **different id** from the
  deployment's, and that link answers Google's "Sorry, unable to open the file" page. So *Show tablet
  connection details* was handing the owner a link no tablet can ever use, with nothing on screen to
  say so. Apps Script has no API for the deployed web app URL — the *Manage deployments* dialog is
  the only place it exists — so the owner pastes it in and the Sheet remembers it.
- **No fake-server test could have caught it.** `tests/e2e/fake-apps-script.js` imitates the web app,
  not the Apps Script *editor*, and `getService()` has no meaning outside real Apps Script. It took a
  real deployment to see it; the test that exists now is for the half that can be tested.
- **`Set web app link…` saves only a link that has answered.** It checks the shape with
  `SM.looksLikeWebAppUrl` (pure, in `Logic.gs`) and then makes the real health call with
  `UrlFetchApp` — `{"ok":true}` or nothing is saved. A link that is merely well-formed proves
  nothing: the broken one from `getService()` was well-formed too. The exact answer is shown, because
  a stale deployment, another Sheet's web app and an access setting of "Only myself" fail in three
  different ways and the owner has to tell them apart.
- **The URL rule lives in `Logic.gs` and is a copy of `state.js looksLikeWebAppUrl`, not a shared
  file.** Same reason as `buildShifts`: the backend file is not shipped to the tablet.
  `tests/state.test.js` runs both over the same links and asserts they agree, so the Sheet can never
  save a link the tablet would refuse.
- **`Show tablet connection details` explains how to get the link when none is saved, instead of
  guessing one.** Any guess is the bug above. The sentence names the two clicks
  (*Deploy › Manage deployments*, then *Set web app link…*).
- **`Change pairing key…` asks first, then shows the new key.** The key is the one secret in the
  system and it lives in plain text on each tablet, so it has to be replaceable without a developer.
  Rotating it locks every tablet out until it is reconnected (*Manager › Change connection*) — the
  confirm says so. Nothing is lost while it is locked out: taps wait in the outbox, and because
  `pinHash` is salted with the pairing key the tablet also takes a fresh staff list on reconnecting.
- **One rule for making a key: `SM.newPairingKey(rand)`.** *(judgement call.)* `setup()` had the
  expression inline, so rotation would have been a second copy of it. Writing the test showed the
  inline version could never produce `99999999` (`10000000 + rand()*89999999`); the shared one spans
  the whole 8-digit range.
- **The guide says the key must never go into a chat, an email or a screenshot.** *(Isanka, M5b.)*
  It is the owner's master code and it is easy to paste somewhere convenient while setting a tablet
  up. If it does leak there is now something to do about it: *Change pairing key…*.
- **`docs/DEPLOY.md` distinguishes the first deployment from an update.** *(Isanka, M5b.)* §1 said
  only "Manage deployments › Edit › New version" and warned against "New deployment" — but a Sheet
  with no web app yet has nothing to edit, and that is exactly the state the real deployment was in.

## The emulator run (M5b, 30 Dec 2026)

Everything in §4 of `docs/DEPLOY.md` passed on the Pixel Tablet emulator except these.

- **A manager's edit of a time cannot ask `e.oldValue`, so the Time log keeps a `Tablet time`
  column.** *(Isanka, M5b — found in the real Sheet.)* Changing E30 from Wed 30 Dec 3:12 PM to
  3:15 PM gave an `onEdit` trigger **no old value and no new value at all**: Original value came out
  `(empty)` and the Audit row's Old and New value were both blank. Typing a time into a new manual
  row gave a blank New value too. Text edits (Action `out`) came through correctly, and *Edited by*
  was right all along — so it is date/time cells specifically. There is nothing to configure: the
  trigger is simply not given those fields for a date cell. The fix is to stop asking. `doPost` now
  writes `tablet_time` into a second column as well, which nothing ever edits, and that is what
  *Original value* reads for a time edit.
- **`Tablet time` is the LAST column and the existing columns do not move.** The owner's Sheet, the
  report, the audit trail and every doc name Time log columns by position; inserting one in the
  middle would silently re-point all of them.
- **New value is read back off the sheet, not taken from `e.value`.** `onEdit` runs *after* the
  edit, so the cell already holds the new value; `getDisplayValues()` gives it formatted exactly as
  the column shows it, which is also what makes Old and New value comparable in the Audit tab.
- **`Original value` still falls back to `e.oldValue`, then to `(not recorded)`.** *(judgement
  call.)* A row written before this column existed, or one a manager typed by hand, has no tablet
  time. `(not recorded)` says that honestly; the old code's `(empty)` claimed the cell had been
  empty, which was false. The serial-number branch is kept because `e.oldValue` *is* a serial in
  some replies, and reading it costs three lines.
- **`Set up / repair` fills `Tablet time` in for old rows, but only ones no manager has touched.**
  *(judgement call.)* For those the Time cell still is what the tablet sent, so the column is
  useful on an existing Sheet immediately. A corrected row holds a corrected time (its original is
  already in column J) and a hand-typed row never had a tablet time — filling either would put a
  manager's typing in a column labelled "what the tablet recorded". `SM.tabletTimeBackfill` is pure
  and tested; running the repair twice changes nothing.
- **`Set up / repair` now rewrites the header row when it differs.** That is how a column reaches a
  Sheet that is already running. It only ever writes row 1, so no data moves.
- **The offline banner drops the count when nothing is waiting.** *(Isanka, M5b.)* "times are saved
  here and **0 entries** will sync when Wi-Fi is back" reads as if something is broken, when in fact
  everything is already in the Sheet. With nothing waiting there is no count worth saying.
- **`Set web app link…` shows the HTTP code and one sentence, never the reply.** *(Isanka, M5b.)*
  The first version pasted Google's "Sorry, unable to open the file" page into the alert — a dialog
  full of markup that said nothing the code and a sentence do not say better. `SM.describeHealthReply`
  is pure, so every wrong link (HTML page, `bad key`, 401/403, 404, 5xx, empty) is pinned by a test
  and each one names its own fix.

## Whole minutes (M5b, 30 Dec 2026)

- **The weekly report calculates on whole minutes: every tap time is floored to the minute —
  seconds dropped — before any calculation.** *(Isanka, M5b — client-facing payroll rule.)* The
  report prints times to the minute, so the owner has to be able to check the hours by hand from
  what is printed. With the seconds still counted, they could not. The real TEST report for the
  week of 28 Dec proved it:

  | Who | Taps | Report said | By hand from the printed times |
  |---|---|---|---|
  | Aroha | in 2:27:23, break 2:28:24–2:29:46, out 2:35:00 | 0.10 | 2:35 − 2:27 − 1 min = 7 min = **0.12** |
  | Ben | 2:32:55 – 2:33:38, no break | 0.01 | 2:33 − 2:32 = 1 min = **0.02** |
  | Tom | in 2:37:27, break 2:38:44–2:48:56, out 3:15:00 | 0.46 | 3:15 − 2:37 − 10 min = 28 min = **0.47** |
  | | | total 0.57 | total **0.61** |

  The few cents are not the point. A report the owner cannot add up is.
- **Rounding down, not to the nearest minute.** *(judgement call.)* It is what the printed time
  already says — 2:27:59 shows as 2:27 — so flooring is the only rule under which the sheet agrees
  with its own times. It also never pays for a minute nobody worked. A shift loses under a minute
  at each end at worst; on a 10-person shop that is noise, and it is the same rule every week.
- **The seconds are dropped in exactly one place: `SM.floorMinute`, called by `SM.shiftCells`.**
  Both the Daily log's time cells and `SM.paidHours` read `shiftCells`, so the spreadsheet formulas
  calculate on precisely the values they display, and nothing can drift between the cells, the
  formulas and the email. Putting it in the formulas instead would have meant the cells still held
  seconds and the sheet would look like it was lying.
- **`buildShifts` still groups on the exact times.** The 2-minute double-tap rule and the `no_break`
  stamped 1 ms before its `out` are about *which* shift a tap belongs to, not about hours; flooring
  before grouping would have changed those answers for no reason. So an `out` at 1:35:00 pm still
  pays to 1:35 even though its `no_break` partner (1:34:59.999) falls in the minute before — pinned
  by a test.
- **The Time log keeps the exact time, seconds and all.** Only the report and anything calculated
  from it round. `Tablet time` and the audit trail exist to say precisely what the tablet recorded,
  and a manager correcting a time needs the real one to compare with.
- **The tablet uses the same rule** (`SMState.floorMinute`, mirrored like `buildShifts` and
  `looksLikeWebAppUrl`, with `tests/state.test.js` asserting the two agree). "4 h 21 m so far today"
  is counted between floored taps *and* a floored clock, so it is what a person gets by subtracting
  the times on the screen, and a finished shift adds up to exactly what the report pays. The times
  themselves were already whole minutes — `fmtTime` reads the minute field and never rounds up.
- **The report says so in writing.** The Daily log's "how to read this sheet" note and the Summary
  footnote both state that times are counted to the whole minute and seconds are not counted, so
  the rule is the owner's to check rather than ours to remember.
- **`backend/test/validate_report_xlsx.py` now checks this week too** (`model_evidence.json`
  alongside `model_sample.json`). Its numbers only come out right if the cells hold floored times,
  so LibreOffice recalculating the real formulas is the spreadsheet's own answer, not ours.
  Writing it found a second bug: the test's JSON replacer used `instanceof Date`, which is false
  for a Date made inside `Logic.gs`'s vm realm — every floored time would have been written to the
  .xlsx as a *string*, and `ISNUMBER` would have made the whole week "Not calculated".

## The heartbeat that never fired (M5b, 1.0.0-rc3, 30 Dec 2026)

- **Two timers whose periods divide into each other are one timer with a bug.** *(Isanka, M5b — found
  on the emulator.)* `SMSync.start()` armed `setInterval(syncNow, 30 s)` and `setInterval(heartbeat,
  5 min)` in the same tick. 300 000 is exactly ten times 30 000, so **every** heartbeat tick landed in
  the same tick as a 30-second pass — and `setInterval` callbacks fire in the order they were armed, so
  the 30-second pass always went first, set the in-flight flag and returned a promise that could only
  clear that flag a macrotask later. The heartbeat then hit `if (running) return { skipped: 'already
  running' }` and was dropped. It never emitted, so nothing on the screen or in the Sheet showed it had
  happened. The only heartbeats that ever got through were the one at start-up and *Manager › Sync now*,
  neither of which is on the 30-second grid — which is precisely what the Sheet's *Last seen* showed:
  17:24:26 (start), 17:40:03 (Sync now), 17:42:25 (start), then nothing for two and a quarter hours.
  The 10-minute bootstrap collided too and survived only because `refreshBootstrap` has no such guard,
  which is why the staff list stayed fresh and nothing else looked wrong.
- **Proved before it was fixed.** `tests/e2e/heartbeat.spec.js` installs Playwright's fake clock,
  advances eleven minutes a minute at a time and counts the POSTs that carry no events: 0 before the
  fix, 2 after. A second probe showed the mechanism itself —  `syncNow('timer')` followed in the same
  tick by `heartbeat()` returns `{"skipped":"already running"}`, with
  `HEARTBEAT_EVERY_MS % SYNC_EVERY_MS === 0`.
- **A forced pass is never dropped; it waits its turn.** An ordinary pass arriving mid-sync can still be
  thrown away — the pass in flight is sending the same outbox — but a forced one is the tablet
  announcing itself, and there is no second chance for five minutes. It now chains onto the pass in
  flight and runs after it. This also fixes *Manager › Sync now* answering "Could not reach the Sheet"
  when all that happened was a timer pass starting in the same millisecond.
- **One 30-second timer decides both jobs, by elapsed time, not by a second timer.** *(judgement call.)*
  It asks "has the Sheet heard from us in the last 5 minutes?" and forces a post if not. Time elapsed is
  what the Sheet actually cares about, and a timer that must survive to be correct is fragile: Chrome
  freezes a page's timers while the screen sleeps, and the old design would then have waited up to a
  full period after the tablet woke. `heartbeatDue()` is true the moment it wakes, so the next tick
  posts. The tablet also asks on `visibilitychange`, so coming back from the lock screen reports in at
  once instead of up to 30 seconds later.
- **The clock is marked when a forced pass is *asked for*, not when one succeeds.** With no Wi-Fi a
  tablet would otherwise retry every 30 seconds all day. One attempt per five minutes, online or off.
- **"Last synced" in the footer means the last successful POST** — so a heartbeat moves it, and it says
  the same thing the Sheet's *Last seen* says. A bootstrap is a read and does not move it: the owner's
  Sheet learns nothing from a GET, and the footer sits beside "N waiting", where a line claiming
  "synced" while taps are stuck would be a lie.
- **A navigation is answered from the cache only for `/` and `/index.html`.** *(Isanka, M5b.)* The worker
  used to answer *every* navigation with the cached `index.html`, so opening `js/version.js` in a browser
  that had the worker showed the app — and that URL is the one way to read which release a tablet is
  running. Any other navigation now falls through to the cache-first branch, which serves the real file
  if we hold it. The home-screen icon opens `start_url` (`./`) and a reload asks for `index.html`, so
  nothing an installed tablet does is outside those two; the paths are taken from the worker's own scope
  rather than hard-coded, so the app still works served from a subfolder.

## The Netlify badge

- **Settled: option 1 worked.** *(Isanka, 30 Dec 2026.)* This Free team is old enough, so
  *Project configuration › General › Powered by Netlify badge* was simply turned off. It reaches the
  tablets with `APP_VERSION 1.0.0-rc3`, for the reason in the last bullet below. Nothing else was needed —
  no CSS hack and no CSP.
- **Hosting is not changing over a badge.** *(Isanka, M5b.)* The floating **Powered by Netlify**
  badge in the bottom-right corner is a stray tap target on a pinned kiosk tablet, and it shows
  inside the installed app as well. What the research found, in the order to try it:
  1. **Project configuration › General › Powered by Netlify badge** turns it off, and the change
     needs no redeploy. A Free team created **before 30 October 2026** can use it on any project;
     a Free team created on or after that date sees the setting locked and needs Personal or Pro.
     This is the first thing to check, because if this team is old enough it is simply done.
  2. **The badge appears only on *public* projects** — which is no help here: production has to be
     public or the tablet cannot load the app at all.
  3. **Hide it with CSS** (`#nl-badge-frame { display: none !important }` — the selector has to be
     confirmed against the live page first). It only hides it: the script still loads, and Netlify
     can rename the element whenever it likes. A fallback, not a plan.
  4. **A `Content-Security-Policy` in `app/_headers` whose `script-src` omits `'unsafe-inline'`**
     blocks the injected script outright — Netlify's own docs say so. Our `index.html` has no inline
     script, so it is plausible; it is also a security header added for a cosmetic reason, and it
     would have to be tested against the service worker on a real tablet before anyone trusts it.
  - **What it links to:** a Netlify card inviting the visitor to build a project with an agent or
    drop an existing one onto Netlify. Nothing about this shop, and nothing a staff member should
    land on mid-shift.
  - **Either way the badge is baked into the cached `index.html`**, because Netlify injects it as it
    serves the page and `sw.js` caches what it is given. Turning it off reaches a tablet only with
    the next `APP_VERSION`.

## The auth spine (M6-0, 31 Dec 2026)

The plan is `docs/M6-PLAN.md`; these are the decisions that came out of building it.

- **A device proves which device it is; a person proves who they are. Both, for every write.**
  A tap needs only the device token, because a tap must work when nobody is standing there. A
  manager write needs the token *and* the 6-digit PIN, which the server checks against the
  Employees sheet on every single request. An admin write needs the token *and* the pairing key.
  There is no session: the 5-minute unlock window on the device is a convenience, never an
  authorisation.
- **The pairing key is no longer stored on any device.** *(Isanka, M6-0 — "Change A".)* It used to
  be, because `pinHash` was salted with it and the offline PIN check needs the salt. That made the
  admin's master key hostage to the offline feature. `PIN_SALT` — a per-shop random value that is
  *not* a secret and is sent in every `bootstrap` — now does the salting, so the key is typed once
  when a tablet is connected, used to get a token, and forgotten.
- **`policy.pinAlgo` is how that happened without a flag day.** A legacy GET is answered with hashes
  salted by the pairing key and `pinAlgo: 'sha256-v1'`; a token POST with `PIN_SALT` and
  `'sha256-salt-v2'`. The app reads the field and picks the matching verifier, and refuses to check
  a PIN at all against an algorithm it does not know rather than guessing. The same field is the
  escape hatch if a slow hash is ever worth it (`docs/M6-PLAN.md` §12.5).
- **`Change pairing key…` rotates `PIN_SALT` too.** One action, so the stolen-tablet runbook stays
  short: every hash cached on the stolen device dies, and every real device reconnects and takes a
  fresh staff list — which rotating the key already required.
- **The ShiftMate admin door is online-only; a manager's own PIN still opens the panel offline.**
  *(M6-0, judgement call, and the one real loss in Change A.)* With no key stored there is nothing to
  compare typed digits with, so `adminSignIn` asks the server. That is no loss in itself — everything
  behind the admin door needs the network anyway — but it does mean a shop with no manager flagged
  **and** no Wi-Fi cannot reach the panel. `tests/e2e/devices.spec.js` pins both halves: the admin
  door says "Could not reach…", and E001's PIN opens the read-only panel with Sync now enabled.
- **A revoked device is told it was removed, not that it is unknown.** `REVOKED` and `BAD_TOKEN` need
  different sentences because they need different fixes, and a tablet that says "ShiftMate removed
  this device" is diagnosable from another city. It keeps its outbox either way: a device loses its
  access, never its records.
- **The one-shop-tablet rule lives on the server, and the refusal carries the evidence.**
  `SHOP_TABLET_EXISTS` names the tablet holding the slot, when it was last heard from and how many
  taps it still has waiting, because that is exactly what decides whether replacing it loses
  anything. An app could not be trusted with this rule: it is the licence.
- **`pending` is only updated when a status really came with the request.** Found while reviewing:
  a `bootstrap` carries no status, and zeroing the count there would have made *Replace shop tablet*
  promise that a tablet with unsent taps had nothing to lose.
- **There are two lockout counters, and they may disagree.** The tablet's keypad keeps its own (so
  it works offline) and the Sheet keeps its own (so it decides). A tablet rebooted mid-lock, or a
  second device, puts them out of step. That is deliberate: **the server's counter decides whether a
  write happens; the tablet's only decides whether the keypad takes more digits.**
  `tests/pin.test.js` feeds identical runs of attempts to both copies and asserts they agree
  step for step, the way `buildShifts` and `floorMinute` are pinned.
- **The router's rules are data, not a chain of ifs.** `SM.OPS` lists what each operation needs and
  `SM.authorise` applies it in a fixed order, so one test per row of `docs/M6-PLAN.md` §2.2 proves
  the whole matrix — including that `events` is the only write a device can make with nothing but
  its token.
- **Nothing identifying is logged.** `setup()` used to end with `Logger.log('Pairing key: …')`; an
  execution log is readable long afterwards, so that line is gone. The key is read from *Show tablet
  connection details*.
- **Tokens are hashed with a pepper and plain SHA-256, and that is correct.** A 256-bit random token
  has nothing to brute-force, so a slow hash would buy nothing; the pepper is there so a leaked copy
  of the registry alone cannot be tested against guesses. The slow-hash question is about six-digit
  PINs, and is answered in `docs/M6-PLAN.md` §12.5.
- **An rc3 tablet keeps working, and claims its own registration.** The legacy GET and the key-signed
  POST still answer; the first such POST creates the shop-tablet row with `legacy: true` and no
  token, and `claimTablet` turns that same row into a real one — same id, same history, same *Tablet
  status* line. So our own upgrade cannot trip the one-tablet rule, and a shop with no Wi-Fi on
  upgrade day loses nothing: the claim is simply retried on the next `online`.
- **The tests load `Logic.gs` in a vm context, so M6-0's assertions compare values, not identity.**
  `deepStrictEqual` rejects a structurally identical object from another realm, which is why
  `backend/test/backend.test.js` now has a one-line `plain()` helper for the functions that return
  objects. Same realm problem as the note under "Code and tests", met from the other side.

## Adopting the pre-M6 Tablet status rows (M6-0, 31 Dec 2026)

Found by Isanka with backend v6 deployed and the tablet still on `1.0.0-rc3`.

- **A heartbeat adopts the name-keyed row a pre-M6 tablet wrote; it does not append a second one.**
  *(Isanka, M6-0 — found in the real Sheet.)* `heartbeat_` matched rows by Device id, and a pre-M6
  row has no Device id, so "Emulator tablet" ended up with two rows: the old one frozen at its last
  pre-upgrade heartbeat, and a new `D1` one. The rule is now: the id row if there is one, otherwise
  the row with the same Device name and a blank id — filling in Device type and Device id. Only a
  shop tablet may adopt a blank row, because only a pre-M6 shop tablet ever wrote one.
- **If both rows exist, the id row wins and the blank one is deleted**, so a Sheet already in that
  state heals on its next heartbeat. *Set up / repair* does the same clean-up without waiting for
  one, which is what makes a broken Sheet one menu run away from being right.
- **A frozen row is not harmless: the offline alert would have fired for it.** The old
  `tabletCheck_` skipped only `Device type === 'Manager device'`; a blank-id row passed that test,
  was hours stale by definition, and had no *Alerted for* stamp — so it would have sent exactly one
  false "ShiftMate tablet is offline" email naming a tablet that was working perfectly well. The
  alert decision is now `SM.offlineAlertRows`, which skips stale rows outright, and
  `backend/test/backend.test.js` pins it both ways: stale with an id row beside it is never alerted
  for, and the same row with **no** id row beside it still is — because then it really is an rc3
  tablet that has gone quiet.
- **The row decision is pure (`SM.tabletStatusRow`), and the test applies it to an array.** The
  three things `heartbeat_` does to the sheet — write a row, append a row, delete a row — are six
  lines either way, so the test drives the real decision and simulates only the applying. That is
  the difference between this and a second guess at the rules, which would be a test that agrees
  with itself.
- **Deletions are applied after the write, highest row first.** Deleting a row above the one just
  written is safe (the data moves up with it); doing it the other way round would write into the
  wrong row. Pinned by a test with three leftover rows above the live one.
- **The Devices tab is rewritten on every heartbeat, not only from the menu.** *(Isanka, M6-0 —
  Last seen and App version stayed empty through two syncs and filled only after Show devices.)*
  It is two Sheets calls on a tab with a handful of rows, inside a request that is already reading
  the Time log, so the cost does not show; and a view that is only right after someone remembers to
  refresh it is worse than no view. The column formats are set once by *Set up / repair* instead of
  on every render, and the tab's own note now says the tab is live.


## The manager card that did not fit (M6-0, 1.1.0-rc2, 31 Dec 2026)

- **The "This tablet" card scrolls inside itself, under its heading.** *(Isanka, M6-0 — found on the
  emulator at 1280x800.)* `.screen` is absolutely positioned, so the panel is exactly one screen
  tall and nothing scrolls as a page. The card took its height from the flex row (`stretch`) and
  had no overflow rule, so once M6-0 added "This device is" and "Connected as" the App version row
  was simply drawn past the bottom of its own white background. The list is now the scroller, which
  is the part that keeps being true: M6a adds a Trial row, M6b will want more, and none of them can
  put a row outside the card.
- **The rows were also tightened, so nothing has to scroll at 1280x800.** 10 px of padding and
  `line-height: 1.3` fit all eleven rows with room for a twelfth. Scrolling is the guarantee;
  fitting is the experience, and a kiosk tablet should not ask anyone to scroll to read a status.
- **`align-content: start` on the status list, or shrinking a row changes nothing.** A grid with a
  definite height stretches its auto rows to fill it — `align-content`'s initial `normal` behaves as
  `stretch` — so every row was exactly as tall as the space available and the first attempt at
  tightening them had literally no effect. Measured, not guessed: a probe printed 49.8 px rows
  before and 44.4 px after.
- **The fit test measures the rows' own extent, not `scrollHeight`.** `scrollHeight` is defined as
  the greater of the content height and the *client* height, so on a list that fits it reports the
  box back and proves nothing. `tests/e2e/panel-fit.spec.js` compares the last row's bottom with the
  card's content box at 1280x800, asserts there is room for one more row, and — with ten rows added
  at runtime — asserts the list scrolls rather than spilling. All three fail against the old CSS,
  which is how they were checked.
- **A phone-sized manager device stacks the two columns and scrolls the panel**, with the inner
  scrolling turned off: a scroller inside a scroller on a phone is how half a list goes missing
  without anyone noticing.


## The trial lock (M6a, 1.2.0-rc1, 1 Jan 2027)

- **No `TRIAL_END` property means no limit.** That is the licensed state *and* the state of a Sheet
  where a trial was never set, so the one thing a missing property can never do is lock a shop out.
  The same rule runs through the whole feature: a `bootstrap` reply with no `trial` field at all, a
  `trial` with no `endsAt`, an unparseable date — all of them mean "no limit".
- **The trial runs to the END of its last day, in shop time.** "Ends on the 29th" has to mean the
  29th is a working day, or the owner and ShiftMate are counting different things. The instant is
  `23:59:59.999` Pacific/Auckland, which is never inside a daylight-saving gap (the clocks move at
  2 am), so it is always exact.
- **The date-to-instant arithmetic lives in ONE place, `SM.shopInstant`, and the tablet is sent the
  answer.** `localParts` maps an instant to shop-local parts; this is the inverse, which it cannot do
  directly, so the function assumes the wall clock is UTC and shifts by the difference — twice,
  because one shift can land the other side of a daylight-saving change. Writing it found the bug it
  exists to avoid: `localParts` reports no seconds, so comparing it against an instant that has them
  put 59.999 s straight into the offset and made the end of the trial 11:00:59.997Z instead of
  10:59:59.999Z. Both sides are truncated to the minute now, and four dates are pinned by a test,
  including both 2027 transition days. The tablet does **not** have a mirror of this: it reads
  `trial.endsAt` and compares, so there is nothing to drift.
- **A tap is judged by its own time, not by the clock when it arrives.** A tap made before the end
  date is stored however late it syncs — it is payroll, and payroll is the client's whether or not
  they have paid. A tap made after it comes back in `deferred`: not stored, and deliberately **not**
  accepted either, because `accepted` means "the Sheet has it" and the tablet deletes on that word.
- **`deferred` is held, not retried.** Refusing the tap outright would have the tablet re-sending it
  every 30 seconds for as long as the trial stayed over; listing it in `accepted` would delete a
  record the Sheet never kept. So it sits in the outbox with `held: true`, out of the sync's reach,
  until a `bootstrap` says the shop is unlocked. `CLAUDE.md` rule 2 says so now.
- **Releasing held taps sends them at once.** Found by the end-to-end test: extending the trial freed
  them but nothing posted, so a shop that had just paid watched them sit there until the next
  30-second tick. `releaseHeld()` returns how many it freed and `applyBootstrap` starts a pass when
  that is more than none.
- **`pending` counts held taps; the sync does not.** The Sheet is told the true number, because that
  is what would be lost if the tablet were replaced, and the panel shows `Held for the licence`
  separately — a different sentence with a different thing to do about it. The follow-up sync chains
  on `sendable`, not `pending`, or it would spin.
- **The 48-hour offline grace, and why it is safe to give away.** *(Isanka, "Change C" — it replaced
  a draft in which the pairing key unlocked a locked screen, which would have meant reading the
  admin key to a shop assistant over the phone.)* If the tablet cannot reach the Sheet it keeps
  taking taps for 48 hours past the cached end date. Two things make that safe: a tablet that *is*
  in contact gets no grace at all (the Sheet has told it the truth), and the server decides
  afterwards — taps made in the window are stamped after `endsAt`, so they are stored if the trial
  really was extended and come back `deferred` if it was not. A shop that never pays gets no usable
  record out of the grace, and a shop that did pay never loses a day to a broken router.
- **The window runs from `endsAt`, not from the last contact**, so staying offline cannot stretch it.
- **"Out of touch" is ten minutes, two heartbeat periods.** *(judgement call.)* One missed heartbeat
  is a slow moment; two in a row is a tablet that is not being heard. Any shorter and a tablet would
  claim grace between two ordinary heartbeats.
- **The lock screen is shown instead of Home, not over it.** The staff tiles are not drawn at all, so
  there is nothing to press — which is a stronger promise than a disabled button. The **Manager**
  button stays, read-only with Sync now enabled, because taps from before the end date still have to
  be able to reach the Sheet, and the admin still has to be able to connect a device.
- **The tablet locks and unlocks itself with nobody touching it.** The one-second clock tick
  re-reads the trial, and a bootstrap that changes the answer swaps the screen. Both paths were
  needed: the tick alone missed the case where a bootstrap arrived while Home was on screen, which is
  exactly how the first run of the end-to-end tests failed.
- **The report path knows nothing about the trial, and a test reads the source to prove it.** Unsent
  payroll is the client's whether or not they have paid, so `tick`, `weeklyReports_`,
  `updatedReports_`, `sendReport_` and `tabletCheck_` are asserted to contain no reference to it —
  the same trick as `tests/sw.test.js` and its version literals. A rule nobody can see is a rule that
  gets broken by the next edit.
- **The ShiftMate contact is its own two Settings rows, not Report email(s).** The report goes to the
  ShiftMate admin account; the contact is what a stranded shop assistant reads off a locked screen.
  Setting a trial date with neither filled in warns about exactly that.
- **"Use pairing key" is now "ShiftMate admin", and the sign-in screen shows the shop name.**
  *(Isanka, M6a.)* The link is named for what it opens rather than for what you type into it, and
  that header subtitle was the only manager screen still saying "ShiftMate" where the others say the
  shop. The id `#use-pairing-key` is unchanged: the label moved, the door did not.
- **The service-worker wait in `tests/e2e/pwa.spec.js` is 40 seconds, not 15.** Adding M6a's tests
  made the suite long enough that installing a worker and precaching the shell sometimes took longer
  than that — surfacing as a random failure in whichever service-worker test was unlucky, a different
  one in each of three runs. Measured rather than assumed: the same suite without M6a passed, and
  with the longer wait it passes twice in a row. Nothing there waits on the app deciding something,
  only on Chromium.


## Fixes from the emulator (M6a, 1.2.0-rc2, 1 Jan 2027)

- **A revoke could be silently undone, and that is why `touchDevice_` takes an id.** *(Isanka,
  found by reading the code after M6a went out.)* `route_` reads the device row before `opEvents_`
  takes the script lock; the old `touchDevice_` was handed that row and wrote it back **whole**, so a
  *Remove a device…* landing in between was overwritten and the revoke lost — the stolen-tablet
  runbook would have failed without saying so. It now takes the device **id**, re-reads the row
  inside the lock, writes only `lastSeenAt` / `appVersion` / `pending`, and **never writes to a
  revoked row at all**. `opEvents_` re-checks first, so a revoked tablet is told `REVOKED` instead
  of having its taps quietly stored. `SM.touchDevicePatch` is pure; the test interleaves a revoke
  between the two reads and also shows the old way wiping it, so it has teeth.
- **Every read-modify-write of a script property is inside the script lock, and a test reads the
  source to check.** They are all read-change-write-the-whole-value, so two overlapping requests
  lose one of the two changes: `DEVICES` cost a revoke, `PIN_LOCKS` would lose a wrong-PIN attempt
  (weakening the 3-strike lockout), `RATE` a wrong pairing key, `REQ_SEEN` a requestId (so a retried
  write would run twice). `removeDevice`, `setDeviceLimit`, `changePairingKey` and the trial menu
  items took no lock at all before this.
- **One re-entrant lock helper, not `LockService.getScriptLock()` scattered about.**
  `getScriptLock()` hands back a new Lock object each time and the lock belongs to the execution, so
  a second `waitLock` inside one request would block on itself. `withLock_` counts its own depth, and
  `withTryLock_` keeps `tick()`'s give-up behaviour (a 15-minute timer would rather skip than queue).
  A test asserts those two are the only places that take a lock.
- **The manager card: a few rows at full size, the technical facts in a compact Details grid.**
  *(Isanka, 1 Jan 2027 — on the real emulator, not at 1280x800.)* Android's status and navigation
  bars leave a Pixel Tablet nearer 680–720 CSS px, and rc2's test had measured the one size that
  happened to fit. With M6a's Trial row the list scrolled, the overlay scrollbar was painted over the
  right-aligned values ("Connecte", "Ye") and App version was out of sight. Connection, Last sync,
  Waiting to send, Held for the licence, Oldest waiting and Trial stay full size; Staff list, Storage
  protected, Works offline, Device name, This device is, Registered as and App version became a
  two-column grid of small pairs — eleven facts in three short lines. Tested at 800, 720, 680 and a
  phone.
- **An overlay scrollbar takes no layout space, so the list reserves a 16 px gutter.** On Android the
  scrollbar is drawn over the content while scrolling; `scrollbar-gutter: stable` alone would not
  have saved the text. The test measures the gap between every value and the right edge of the
  scrolling box and requires at least 12 px, which is the thing that actually went wrong rather than
  a proxy for it.
- **"Does it fit" and "is there room to grow" are different measurements.** The list is sized to its
  content, so its own `clientHeight` equals its content height and says nothing about spare space —
  the first version of the headroom test could never have passed. Room to grow is the gap between the
  Details grid and the bottom of the card: three more rows at 800, two at 720, one at 680.
- **The panel header says who is standing there.** *(Isanka, M6a.)* Signed in with a manager's PIN it
  is "Manager / <shop name>"; opened with the pairing key it is "Admin / ShiftMate". The ShiftMate
  admin does not work for the shop, so the shop's name has no business over their head.
- **A phone number is not a number.** `0284…` typed into a plain cell becomes `284…` and the leading
  zero is gone for good, so *Set up / repair* formats that one value cell as text (like the PIN
  column) and `settings_()` reads the two contact rows as **displayed** rather than as stored. A
  number already in the cell cannot be repaired by formatting — the digit is not there any more — so
  `docs/DEPLOY.md` §4a says to retype it with a leading apostrophe.
- **`controlled()` in the end-to-end tests reloads instead of waiting longer.** A worker that has
  installed takes control at the next navigation, so a reload is what finishes the job; late in a
  99-test run the first registration can take tens of seconds, which showed up as a random failure in
  whichever service-worker test was unlucky. Waiting longer treats the symptom; reloading is also
  what a real tablet does.


## Code and tests

- **Plain scripts with a `module.exports` footer, like `Logic.gs`** — no framework, no build step,
  no `package.json` for the app. The browser loads them with `<script>`; Node tests `require()`
  them.
- **Tests `require()` these files instead of loading them in a `vm` context.** A `vm` context is a
  separate realm, so `assert.deepStrictEqual` rejects values that are structurally identical.
- **`tests/*.test.js` are Node unit tests; `tests/e2e/` is Playwright.** Chromium only,
  `@playwright/test` in a test-only `package.json` that ships nothing to the tablet.
- **The app has no test hook or dev backdoor.** The end-to-end tests write the same IndexedDB row
  the manager screen will write.
- **The fake Apps Script copies the 302 to a second origin and the CORS header on that second hop
  only.** That is what forces the tablet to send a request simple enough to need no preflight; a
  simpler fake would let a broken app pass.
- **The fake Apps Script runs the real `backend/Logic.gs` for `today` and `openShifts`.** *(M5a.)*
  A second hand-written guess at the shift rules in the fake would be a test that agrees with
  itself; loading the backend file is three lines and means the end-to-end tests see the same list
  the Sheet would send.

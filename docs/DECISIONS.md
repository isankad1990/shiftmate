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
- **The 30-second sync skips the POST when nothing is waiting; the 5-minute heartbeat forces it.**
  *(judgement call)* Posting every 30 seconds would burn Apps Script quota, but the Sheet still
  needs to hear from an idle tablet or it reports it offline.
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

- **The pairing key is the owner's master code**, offered on the Manager screen as "Use pairing
  key" at any time, not only before first setup. Without it, a shop with no manager-flagged
  employee could not reach the Manager screen at all.
- **One keypad does staff PINs, manager PINs and the 8-digit pairing key**, with the same
  3-strikes / 1-minute lockout on all three. The lockout is stored per lock key; the pairing key
  has no employee, so it uses the reserved id `__pairing__`.
- **A manager's lockout is the same counter as their staff sign-in**, because it is the same
  person and the same PIN — three wrong tries anywhere locks both.
- **The pairing key is stored on the tablet, so a 4-digit PIN could be brute-forced from it.**
  Accepted: offline PIN checks are the whole point, and this is a shop time clock, not a bank.
- **An employee with no valid 4-digit PIN does not appear on Home**, because `bootstrap` filters
  them out. Accepted; the owner guide (M6) explains it.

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

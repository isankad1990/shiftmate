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
- **A bootstrap reply keeps any tap confirmed after its request went out** (`db.js setBootstrap`).
  Proved by `tests/e2e/race.spec.js`: the server builds its list when the request arrives, so a
  reply in flight is already stale and would otherwise erase a tap. A tap confirmed *before* the
  request is not kept — the server had it by then, so if it is missing a manager deleted it.

## PINs

- **The pairing key is the owner's master code**, offered on the Manager screen as "Use pairing
  key" at any time, not only before first setup. Without it, a shop with no manager-flagged
  employee could not reach the Manager screen at all.
- **The pairing key is stored on the tablet, so a 4-digit PIN could be brute-forced from it.**
  Accepted: offline PIN checks are the whole point, and this is a shop time clock, not a bank.
- **An employee with no valid 4-digit PIN does not appear on Home**, because `bootstrap` filters
  them out. Accepted; the owner guide (M6) explains it.

## Screens

- **System font stack, no Google Fonts.** *(judgement call)* The mock-ups load Inter and Space
  Grotesk from a CDN; the tablet must open with no Wi-Fi. The type is therefore a little less
  tight than the mock-ups. Self-hosting the two fonts in M4 is still open.
- **The footer says "Weekly report: Sunday 10:00 pm" with no owner email.** *(judgement call)*
  `S1Home` shows "to [OWNER EMAIL]", but `bootstrap` does not return it.
- **Offline shows the banner at once; online it waits until the oldest waiting entry is more than
  2 minutes old.** Every tap is saved locally before it syncs, so without the delay the banner
  would blink on and off all day. The footer always shows the count.
- **"Catching up. N entries are saved here and will sync in a moment."** *(judgement call)* The
  online wording is ours — `UI-SPEC` only gives the offline sentence.
- **The main button is disabled the instant it is pressed, and nothing re-renders while a tap is
  being saved.** A second press on a laggy tablet would otherwise record a second event.
- **The Manager button opens a placeholder panel until M3** *(judgement call)*, rather than being
  a dead button on a screen staff use every day.
- **My day always shows all four steps** (In, Break start, Break end, Out) with "Next" and "—",
  per `S1MyDay`, rather than only the taps recorded so far.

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

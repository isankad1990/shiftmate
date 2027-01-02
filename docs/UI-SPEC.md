# ShiftMate tablet UI (Stage 1)

Visual reference: `docs/design/*.dc.html` (exported from the approved design canvas). Match their layout,
wording and colours; they are 1280×800 landscape mock-ups. Plain CSS, system font stack / Inter, no framework.

Palette: ground `#F5F4EF`, ink `#16181D`, muted `#5B6070`, teal (working/primary) `#0F766E`,
amber (on break / no break) `#B45309` bg `#FEF3C7`, red (offline / problems) `#B91C1C` bg `#FEE2E2`.

## 1. Home — "Tap your name" (`S1Home`)
- Header: ShiftMate · shop name · time clock; big live clock + date; **Manager** button (top right).
- Grid of employee tiles (3 columns): initials avatar, name, status line:
  `Not in yet` · `Working · in 7:58 am` · `On break · since 12:40 pm` · `Finished · out 11:30 am`.
- Summary line: "3 working now · 1 on break".
- **Offline banner** (only when offline or events waiting):
  "Wi-Fi is down. Keep using the tablet as normal — times are saved here and N entries will sync when Wi-Fi is back."
  With nothing waiting the count is left out: "… times are saved here and will sync when Wi-Fi is back." (M5b).
- Footer: "Last synced 11:42 am · N waiting" and "Weekly report: Sunday 10:00 pm".

## 2. PIN (`S1Pin`)
- Left: avatar, "Kia ora, <first name>", "Enter your 4-digit PIN to record your time.", 4 dots, "Not you? Go back".
- Right: keypad 1–9, Clear, 0, ⌫ (≥ 96 px keys). Auto-submit on the 4th digit (Sign in button optional).
- Wrong PIN: shake + "That PIN didn't match". 3 wrong → "Sign-in locked for 1 minute" for that employee.
- "Forgot your PIN? Ask your manager to reset it." (manager changes it in the Google Sheet).
- 30 s with no input → back to Home.

## 3. My day (`S1MyDay`)
- Header: avatar, name, date, clock, **Done** (back to Home).
- "You are: Working · since 8:31 am", "4 h 21 m so far today".
- **One big main button** for the next action (see `docs/API.md` table), with a one-line hint
  (e.g. "Tap when you leave for your meal break"). Secondary button only when the table says so.
- "Today" list: In / Break start / Break end / Out times recorded so far.
- Footer hint: "Pressed the wrong button? Ask your manager — they can correct it."
  and "Times are saved on this tablet straight away, even when Wi-Fi is down."
- After a tap: show a 2 s confirmation ("Break started 12:40 pm") then return to Home. 20 s idle → Home.

## 4. Clock out without a break — confirm (`S1NoBreak`)
- "Clock out without a break?", "<Name>, you haven't recorded a break today. Your weekly report will show
  "No break" for today.", "Today: In 8:31 am → Out 12:52 pm · 4 h 21 m".
- Buttons: **Go back** / **Yes, clock out** (records `no_break` then `out`).

## 4a. Trial ended (M6a, `#screen-locked`)
- Shown **instead of Home** once the shop's trial has passed its end date, so there are no staff
  tiles to press and no new taps can be recorded. The tablet decides this from the cached `trial`
  block and its own clock, so it locks with no Wi-Fi — and unlocks itself the moment a bootstrap says
  the licence is good again.
- A white card on the usual ground: **Trial ended**, "ShiftMate's trial for <shop> finished on
  <day>", then the ShiftMate contact email and phone in a red box, then one line promising that times
  already recorded are safe and saying how many are still to be sent.
- The **Manager** button stays in the top bar and opens the panel read-only, with **Sync now**
  enabled: taps from before the end date must still be able to reach the Sheet.
- During the 48-hour offline grace the tablet is **not** locked — Home is normal and staff notice
  nothing; only the manager panel says anything (`docs/M6-PLAN.md` §3.4a).

## 5. Manager (new — not in the mock-ups; keep it plain)
- The sign-in screen's header subtitle is the **shop name**, as on every other manager screen, and
  the link to the admin keypad is labelled **ShiftMate admin** (it was "Use pairing key" up to
  1.1.0-rc2; the id `#use-pairing-key` is unchanged, and so is everything behind it).
- Opened by the **Manager** button → the managers (`manager: true`) to choose from, then that manager's own
  **6-digit** PIN (4 digits for a manager whose PIN predates M6, until `MANAGER_PIN_STRICT` is turned on;
  `bootstrap` reports the length per employee so the keypad submits on the right digit). A **Use pairing
  key** link takes the ShiftMate admin's 8 digits instead, at any time — that is the way in when nobody is
  marked as a manager. Both go through the same 3-strikes / 1-minute lockout as staff. Since M6-0 the
  pairing key is checked by the **server** and is never stored on the tablet, so that door needs Wi-Fi;
  a manager's own PIN still opens the panel offline.
- **First-time setup** (no connection saved yet): the app opens straight to this screen. Fields: Web app link,
  Pairing key, Device name → **Save and test**, which connects this device as the shop's one shop tablet and
  then reads the staff list. Show ✅/❌ with the error text. The key is used once and is not saved; the field
  is cleared as soon as the reply arrives. A second shop tablet is refused by the server, naming the one that
  holds the slot and how much it still has waiting.
- The panel's status list also carries **Trial** — "12 days left · ends Friday 29 January", amber in
  the last week and red once it has ended — and **Held for the licence** when the Sheet has deferred
  taps. Above the list: the trial reminder in the last seven days, the grace warning while the tablet
  is out of touch past the end date, and the ended notice once it is locked. Staff screens show none
  of it.
- Afterwards: connection status, last sync, waiting count, oldest waiting, storage protected yes/no, app version,
  **Sync now**, **Refresh staff list**, **Change connection**, **Allow notifications**, a clock-drift warning and a
  notice for anyone who never clocked out on an earlier day. Closes itself after 60 s idle.
- **No link to the Google Sheet** — tapping one would open Chrome and break out of Android app pinning. Plain text
  instead: "Staff, PINs and times are edited in the ShiftMate Google Sheet." (see `docs/DECISIONS.md`).
- The **This tablet** card keeps the rows a manager watches (Connection, Last sync, Waiting to send,
  Held for the licence, Oldest waiting, Trial) at full size and puts the technical facts (Staff list,
  Storage protected, Works offline, Device name, This device is, Registered as, App version) into a
  compact two-column **Details** grid beneath them. It fits with no scrolling at 1280x800, 720 and
  680 — a Pixel Tablet has about 680–720 CSS px once Android's bars are taken off 800 — with room for
  one to three more rows depending on the height; beyond that the list scrolls inside the card, with
  a 16 px gutter so an overlay scrollbar can never be drawn over a value. On a phone-sized manager
  device the columns stack and the details go one per line. `tests/e2e/panel-fit.spec.js` holds it to
  all of that.
- The panel header names **who signed in**: "Manager / <shop name>" for a manager's own PIN, and
  "Admin / ShiftMate" when it was opened with the pairing key.
- Request notification permission here (helps Chrome grant persistent storage); no notifications are sent.

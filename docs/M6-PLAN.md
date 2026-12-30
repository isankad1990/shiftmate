# M6 — trial, roles, devices and licensing (plan)

Status: **approved 30 Dec 2026** (Isanka), with the answers and the three changes in §0.1 folded in.
Written against app `1.0.0-rc3` and backend v5 (M1–M5b done). Read `CLAUDE.md`,
`docs/DECISIONS.md`, `docs/API.md` and `docs/UI-SPEC.md` first — this file adds to them and says
where it overrules them (§13).

## 0. What changes, in one paragraph

ShiftMate stops being "one tablet with a pairing key" and becomes "one shop, one Sheet, one shop
tablet, several manager devices, one ShiftMate admin". The Sheet moves to a dedicated ShiftMate
Gmail account that the client never sees. Everything the client's managers used to do in the Sheet
(staff, PINs, time corrections) moves into the app, behind a 6-digit manager PIN that the **server**
checks on every write. Every device gets a server-issued, revocable token; the pairing key stops
being the password for syncing and becomes the ShiftMate admin's key. A trial end date, set only by
the admin, locks every device of the shop when it passes — without ever losing a tap made before it.

**One sentence per role:**
- **Staff** — tap name, 4-digit PIN, In / Break / Out. Nothing else. Works offline.
- **Manager** (the client and their managers) — 6-digit PIN; staff, staff PINs, time corrections,
  own PIN. Online only.
- **ShiftMate admin** (Isanka) — two doors: the Google Sheet (trial, devices, invites, settings,
  reports) and the **admin screen on the shop tablet** (pairing key: device setup, making managers,
  resetting manager PINs).

**Device kinds:** `shop_tablet` (kiosk: staff screens + Manager button + admin screen) and
`manager` (manager screens only, no staff screens, no tap outbox).

## 0.1 Decisions on review (Isanka, 30 Dec 2026)

The eight open questions of §14 are answered there. Three changes were made to the plan itself; they
are written into the sections they belong to, and summarised here so the reason is in one place.

**Change A — the shop tablet must NOT store the pairing key.** Everything else in this plan reduces
what a stolen or copied device is worth, and then the draft left the admin's master key sitting in
IndexedDB on a counter. So:

- `pinHash` is salted with a separate per-shop **`PIN_SALT`** (Script Property, random, *not* a
  secret, sent in `bootstrap`) instead of the pairing key. `policy.pinAlgo` moves from
  `'sha256-v1'` (pairing-key-salted, what rc3 computes) to **`'sha256-salt-v2'`**, so an rc3 tablet
  keeps working with the old rule until it upgrades (§2.4a).
- The **admin screen asks for the pairing key every time it is opened**, rate-limited, and never
  saves it. Connecting as the shop tablet uses the key **once** to obtain the token and then forgets
  it (§6.1).
- **Change pairing key…** also rotates `PIN_SALT`, so the stolen-tablet runbook still invalidates
  every cached hash in one action (§8.3, §12.5, §15).

**Change B — `setDeviceLimit` is not an API op.** Like the trial date it is a licensing setting, so
it is changed from the Sheet menu only. Nothing on a shop counter can raise a shop's device limit.

**Change C — the 48-hour offline grace** replaces the draft's pairing-key override on the lock
screen (§3.4a, §11.4). Reading the pairing key to a shop over the phone would hand them the admin
key, which is exactly what Change A exists to prevent.

## 1. Build order

As decided, unchanged — M6-0 auth spine → M6a trial lock → M6b staff management → M6c time
corrections → M6d devices and licensing → M6e rename and hand-over docs. One milestone at a time,
tests green and shown before the next (`CLAUDE.md`, "Working with Isanka").

The order is right: every later milestone authorises its writes with M6-0's spine, and M6a is the
only milestone with a business deadline attached (the trial starts the day the client gets the app).
The one thing I would move is cosmetic. The **rename to "ShiftMate admin"** (M6e) touches strings in
screens and docs that M6a–M6d rewrite anyway, so leaving it last means editing those strings twice.
I would do the rename **inside M6-0** — it is a find-and-replace plus docs — and leave M6e as the
hand-over milestone only: Sheet transfer, owner guide, trial-to-paid steps. That is the only change
I recommend; say the word and it stays where you put it.

---

# 2. M6-0 — the auth spine

Nothing user-visible. This is what everything else stands on, and it is where the API stops being
"the pairing key opens everything".

## 2.1 The POST envelope

Every operation — including reads — is a POST with a **plain string body** (`CLAUDE.md` rule 3: no
`Content-Type`, no custom headers; Apps Script cannot answer a preflight).

```json
{
  "op": "listStaff",
  "requestId": "f2b1…(uuid)",
  "token": "9c4e…(64 hex)",
  "device": "Front counter iPhone",
  "auth":  { "empId": "E001", "pin": "481902" },
  "key":   "12345678",
  "payload": { }
}
```

| Field | When | Notes |
|---|---|---|
| `op` | always, for new ops | a POST with **no** `op` is the legacy tap batch — see §2.7 |
| `requestId` | every write | `crypto.randomUUID()`; replaying it returns the first answer |
| `token` | every op but `connectTablet`, `connectManagerDevice`, `health` | the device's secret |
| `device` | taps and heartbeat | display name, as today |
| `auth` | every manager read and write | `{empId, pin}` — verified **server-side, every time** |
| `key` | admin ops only | the 8-digit pairing key |
| `payload` | per op | that operation's own fields |

Success:
```json
{ "ok": true, "op": "listStaff", "serverTime": "2026-12-30T…Z", "requestId": "f2b1…", "data": { } }
```
Failure:
```json
{ "ok": false, "op": "listStaff", "error": "BAD_PIN", "message": "That PIN didn’t match.", "triesLeft": 2 }
```

**No secret ever travels in a URL.** Today `GET ?key=…` carries the pairing key in a query string
that Google logs; that GET survives only as the rc3 migration path and the Sheet's own health check
(§2.7), and M6e turns it off.

## 2.2 Operations, and who may call them

| op | token | extra auth | device kinds |
|---|---|---|---|
| `health` | — | — | anyone (shape check, no data) |
| `bootstrap` | yes | — | both |
| `events` | yes | — | **shop_tablet only** |
| `connectTablet` | — | `key` | issues a shop-tablet token |
| `claimTablet` | — | `key` | rc3 migration (§2.7) |
| `replaceTablet` | — | `key` | admin |
| `connectManagerDevice` | — | invite code + that manager's PIN | issues a manager token |
| `createInvite`, `listDevices`, `revokeDevice` | yes | `key` | both |
| `adminSignIn` | yes | `key` | both |
| `managerSignIn` | yes | `auth` | both |
| `listStaff`, `addStaff`, `renameStaff`, `setActive`, `setStaffPin` | yes | `auth` | both |
| `setManager`, `resetManagerPin` | yes | `auth` + `key` | both |
| `changeMyPin` | yes | `auth` (the current PIN) | both |
| `getDay`, `addTap`, `editTap` | yes | `auth` | both |

`setTrialEnd` and `setDeviceLimit` are deliberately **not** API ops (Change B): the trial date and
the manager-device limit are licensing settings, set from the Sheet menu only, so nothing on a shop
counter can extend a trial or raise a limit.

`adminSignIn` exists because of Change A: with the pairing key no longer stored on the tablet, the
admin door can no longer be opened by comparing digits locally — the key is checked by the server,
against the same `pairing` rate counter as `connectTablet` (§6.8).

## 2.3 Error codes

One vocabulary for the whole API. `message` is a plain sentence the app may show as it stands.

`BAD_JSON` · `BAD_OP` · `BAD_TOKEN` · `REVOKED` · `WRONG_DEVICE_KIND` · `BAD_KEY` · `BAD_PIN`
(+`triesLeft`) · `PIN_LOCKED` (+`lockedForMs`) · `NOT_MANAGER` · `ADMIN_ONLY` · `TRIAL_ENDED`
(+`contact`) · `SHOP_TABLET_EXISTS` (+`existing`) · `DEVICE_LIMIT` · `BAD_INVITE` · `INVITE_EXPIRED`
· `INVITE_USED` · `FROZEN` (+`until`) · `OUT_OF_RANGE` · `LAST_MANAGER` · `SELF_CHANGE` ·
`WEAK_PIN` · `PIN_LENGTH` · `DUP_ID` · `NOT_FOUND`

The two **legacy** strings `"bad key"` and `"bad json"` stay exactly as they are for a request with
no `op`: `friendlyError()` in rc3's `app/js/sync.js` matches those two literally, and a tablet in the
field must keep getting sentences it understands until it has upgraded.

## 2.4 Device tokens

**Shape.** 64 hex characters (256 bits).

**Generation** — `SM.newDeviceToken(uuidFn, digestFn, pepper, counter)`, pure, both functions
injected. It mixes **four** `Utilities.getUuid()` values with the pepper, the time in ms and a
per-call counter, SHA-256s the lot and hexes it. Four v4 UUIDs carry 122 bits of randomness each;
the digest is there to give a fixed width and to make sure no part of a UUID is ever exposed, not to
create entropy.

**Storage.** The token is shown to the device **once**, in the reply that issues it, and is never
stored server-side in the clear. The registry keeps
`tokenHash = sha256hex(DEVICE_PEPPER + ':' + token)`. `DEVICE_PEPPER` is 32 random bytes made by
*Set up / repair* and kept in Script Properties, so a leaked copy of the registry alone cannot be
tested against guessed tokens. Plain SHA-256 is right here and PBKDF2 would be pointless: the token
has 256 bits of entropy, so there is nothing to brute-force (contrast §12.5, where the secret is six
digits).

**Registry.** Script Property `DEVICES`, JSON:

```json
[{ "id": "D1", "kind": "shop_tablet", "name": "Shop tablet", "tokenHash": "…",
   "empId": null, "createdAt": "…", "lastSeenAt": "…", "appVersion": "1.1.0",
   "revokedAt": null, "legacy": false }]
```

`empId` is set for a manager device (the manager it was enrolled for). The Sheet's **Devices** tab is
a *rendered view* of this property and never the source of truth (§6.5).

**Rules**, all pure in `Logic.gs`:
- `SM.findDevice(devices, tokenHash)` → the device or null. A revoked device answers `REVOKED`, not
  `BAD_TOKEN`, so the app can say "ShiftMate removed this device" instead of "unknown device".
- `SM.canRegisterTablet(devices)` → `{ok:true}` or
  `{error:'SHOP_TABLET_EXISTS', existing:{name, lastSeenAt, pending}}`. **Exactly one** active
  `shop_tablet` per Sheet, enforced by the server, not by the app.
- `SM.canRegisterManagerDevice(devices, limit, empId)` → `DEVICE_LIMIT` once the active manager
  devices number `limit` (default 5, Script Property `MANAGER_DEVICE_LIMIT`).

**Test:** 100 000 tokens from a seeded `uuidFn` — no repeat, all 64 hex; two tokens made in the same
millisecond with the same inputs but different counters still differ; no token contains a substring
of any input UUID.

## 2.4a `PIN_SALT`, and getting the pairing key off the tablet (Change A)

rc3 computes `pinHash = sha256hex(pairingKey + ':' + empId + ':' + pin)`. That is why the tablet
stores the pairing key: it needs it to check a PIN offline. The salt and the admin key were the same
value, which made the admin key hostage to the offline feature.

They are separated here:

- **`PIN_SALT`** — Script Property, 32 random hex characters, made by *Set up / repair*. It is a
  salt, **not a secret**: it is sent in every `bootstrap`, it goes in `DECISIONS.md`, and leaking it
  costs nothing on its own. Its only jobs are to stop one shop's hashes being usable against
  another's and to make every cached hash worthless the moment it is rotated.
- **`pinHash = sha256hex(pinSalt + ':' + empId + ':' + pin)`** under
  `policy.pinAlgo = 'sha256-salt-v2'`.
- **rc3 keeps working.** A request that identifies itself as rc3 — the legacy GET, or a POST with no
  `op` — is answered with hashes computed the old way and `pinAlgo: 'sha256-v1'`. The app reads
  `policy.pinAlgo` and picks the matching verifier, so the upgrade needs no flag day and no
  coordinated moment. `SM.pinHashFor(algo, …)` is the one place that branches, and it is pure.
- **The pairing key is never written to IndexedDB.** `connectTablet` sends it once, gets a token
  back, and the app keeps only the token. The admin screen asks for the key again every time it is
  opened and holds it in memory for that screen only — never in the 5-minute unlock window, never in
  a store.
- **`Change pairing key…` rotates `PIN_SALT` at the same time.** One action, one explanation, and
  the stolen-tablet runbook still ends with every cached hash on the stolen device being useless.
  The confirm dialog says so: every device must reconnect *and* take a fresh staff list, which is
  already what rotating the key required (`DECISIONS.md`).

**Tests:** `pinHashFor` agrees with `app/js/pin.js` for both algorithms (the existing test vector
pins `sha256-v1`; a new vector pins `sha256-salt-v2`); a salt rotation changes every hash; the app
refuses to verify a PIN when it holds a hash whose `pinAlgo` it does not know, rather than guessing.

## 2.5 Server-side PIN checks and the lockout

The Employees sheet keeps the PIN in column C, as today — that is what makes the Sheet an admin
panel, and `employees_()` already reads it. A manager write therefore verifies the typed PIN against
that column, in Apps Script, on **every single request**. There is no session cookie and no server
session; the 5-minute window (§6.6) is only a convenience on the device, never an authorisation.

- `SM.pinRules(isManager, strict)` → `{length: 6|4, accept: [6] | [6,4]}`. During migration a manager
  may still sign in with a 4-digit PIN (`strict:false`); `MANAGER_PIN_STRICT = 'true'` is the
  one-line switch that makes 6 the only length accepted (§4.4).
- `SM.verifyPin(emp, pin, strict)` → `{ok, reason}`.
- **Lockout** — `SM.registerAttempt(locks, key, now, ok)` in `Logic.gs`, a mirror of
  `SMPin.registerAttempt` in `app/js/pin.js`: same 3 strikes, same 60 seconds, same shape. Kept in
  Script Property `PIN_LOCKS`, keyed by `emp_id`, pruned the same way. `tests/state.test.js` already
  proves `buildShifts`, `floorMinute` and `looksLikeWebAppUrl` agree across the two copies; the new
  test adds the lockout to that list — feed both the same run of right and wrong attempts and assert
  the outputs are identical.
- The device-local lockout stays, for the keypad. The two counters can disagree (a tablet rebooted
  mid-lock, a second device). That is deliberate: **the server's counter decides whether a write
  happens**, the local one only decides whether the keypad takes more digits. Written into
  `DECISIONS.md` so nobody "fixes" it later.

## 2.6 Idempotent writes

`requestId` on every write. Script Property `REQ_SEEN`, a small map
`{"<requestId>": {"at": "…", "reply": { }}}`, pruned to the 50 most recent and anything over 24 h old
(`SM.rememberRequest`, `SM.pruneRequests`, both pure). A repeat returns the stored reply **without
doing the work again** — a manager tapping "Save" twice on a slow phone must not add two employees.

`LockService.getScriptLock()` wraps every write, as `doPost` does today. A Script Property is capped
near 9 KB, so a stored reply is trimmed to its summary and never holds a staff list.

## 2.7 rc3 migration — nobody is locked out on upgrade day

The tablet in the emulator has a pairing key and no token. Three things keep it working:

1. **`GET ?key=…` and `GET ?key=…&op=bootstrap` keep answering** exactly as now, including the
   `employees` / `today` / `openShifts` shape. New fields are added (§3.2, §4.3); rc3 ignores what it
   does not know.
2. **A POST with no `op` and the right `key` is still a tap batch.** The first such POST creates — or
   adopts — the single `shop_tablet` row with `legacy:true` and no `tokenHash`, named from the POST's
   `device` field. From that moment it is the shop's one shop tablet.
3. **`op:'claimTablet'`** (pairing key + device name) lets the upgraded app take over that same row:
   same id, same history, same *Tablet status* line, now with a `tokenHash`, `legacy:false`. No
   second tablet is created, so our own upgrade cannot trip the one-tablet rule.

Script Property `LEGACY_KEY_POSTS` (default `on`) turns the legacy path off in one edit once the
tablet is confirmed upgraded. M6e's checklist turns it off when the trial converts.

## 2.8 Secrets are never written down

A hard rule with teeth: no PIN, pairing key, device token or invite code in the Audit tab, in
`Logger.log`, in an email or in the report.

- `setup()` ends today with `Logger.log('Pairing key: ' + …)`. **That line goes.** It is the one
  place in the code that breaks the rule right now.
- A PIN-change Audit row records `(not shown)` in Old and New value (§4.6).
- Tests: `SM.auditRowFor` never returns anything matching `/^\d{4,8}$/` in Old/New value when the
  field is `PIN`; and a source-level test greps `Code.gs` for `Logger.log` lines mentioning
  `PAIRING_KEY`, `token`, `pin` or `invite` — the same trick as `tests/sw.test.js`, which fails if a
  version literal ever appears in `sw.js`.

## 2.9 Code layout

| Where | What |
|---|---|
| `Logic.gs` (pure) | `newDeviceToken`, `hashToken`, `newPinSalt`, `pinHashFor`, `findDevice`, `canRegisterTablet`, `canRegisterManagerDevice`, `pinRules`, `verifyPin`, `registerAttempt`, `pruneLocks`, `rememberRequest`, `pruneRequests`, `rateCheck`, `newInviteCode`, `checkInvite`, `trialStatus`, `tapAllowed`, `canEditStaff`, `weakPin`, `dayEditable`, `editRecord`, `auditRowFor`, `renderDevices` |
| `Code.gs` | the `doPost` router, helpers for the new Script Properties, the new menu items, the Devices view writer, `heartbeat_` with device kind |
| `app/js/auth.js` (new) | the device token in IndexedDB, the 5-minute unlock window, `SMAuth.post(op, payload)` |
| `app/js/people.js` (new) | M6b screens |
| `app/js/corrections.js` (new) | M6c screens |
| `app/js/admin.js` (new) | the admin screen — asks for the pairing key every time, keeps it in memory for that screen only (Change A) |
| `app/js/state.js` | `trialState`, `pinLengthOf`, `daysLeftLabel` — pure, mirrored, agreement-tested |
| `app/js/manager.js` | the panel grows a nav; sign-in moves to 6 digits |

`Logic.gs` and `Report.gs` stay pure (`CLAUDE.md` backend rules). No new dependency, no framework,
no build step.

## 2.10 Tests for M6-0

- **Backend (Node):** token uniqueness and shape; registry rules (one shop tablet, the limit, revoke,
  revoked-vs-unknown); `requestId` replay returns the same reply and does not repeat the work;
  lockout parity with `app/js/pin.js`; the rate limiter's freeze and thaw; and the router's auth
  matrix — **one test per row of §2.2**, each asserting the exact error code for a missing or wrong
  credential.
- **App (Node):** the unlock window's pure part (expiry, closing rules); `pinLengthOf`.
- **End-to-end:** `tests/e2e/fake-apps-script.js` grows the new ops — it already runs the real
  `Logic.gs`, so the rules come from the same file the Sheet runs. New specs: connect as shop tablet;
  a second tablet refused; an rc3-shaped POST adopted and then claimed by `claimTablet` with no
  second device appearing; a manager token posting `events` refused with `WRONG_DEVICE_KIND`.

---

# 3. M6a — the trial lock

## 3.1 Where the date lives

Script Property `TRIAL_END`, a shop-local date `YYYY-MM-DD`. **No property = no limit** (that is the
paid state, and also the state of your own test Sheet until you set one).

The trial ends at the **end** of that day in shop time: `endsAt = <TRIAL_END> 23:59:59.999`
Pacific/Auckland. So "set it to 29 January" means the last usable day is the 29th, which is what a
person reading it expects.

Sheet menu: **ShiftMate › Set trial end date…** — prompt, validate `YYYY-MM-DD`, confirm in words
("The trial will end at the end of Thursday 29 January 2027"), save. A second item, **Clear trial
(licensed)**, removes the property. Both are admin-only because the Sheet is admin-only.

## 3.2 What `bootstrap` returns

```json
"trial": {
  "endDate": "2027-01-29",
  "endsAt": "2027-01-29T10:59:59.999Z",
  "daysLeft": 12,
  "locked": false,
  "contact": { "name": "ShiftMate", "email": "…@gmail.com", "phone": "+64 …" }
}
```

`contact` comes from two new Settings rows — **ShiftMate contact email** and **ShiftMate contact
phone** — added by *Set up / repair* (the existing "add any default row that is missing" loop). They
are deliberately *not* the Report email(s) row: the report goes to the ShiftMate admin account, while
the contact is what a stuck shop assistant reads off a locked screen.

No `trial` field at all means "no limit" — so an older deployment can never lock a tablet by
accident.

## 3.3 Pure logic

```
SM.trialStatus(endDate, now, localParts) -> { endDate, endsAt, daysLeft, locked, lastWeek }
SM.tapAllowed(tabletTime, endsAt)        -> true | false      // the tap's own time decides
```

- `daysLeft` counts whole shop days from today to `endDate` (0 on the last day, negative after).
- `lastWeek` is `daysLeft <= 7`, which is what turns the manager reminder on.
- Mirrored in `app/js/state.js` as `SMState.trialState(trial, now, lastContactAt)`, with the usual
  agreement test — the tablet must not think it is locked a day before the Sheet does, or the other
  way round. The tablet's copy takes one extra argument the server does not need: when it last heard
  from the server, for the grace rule in §3.4a.

## 3.4 What the server does after the end date

| Request | After `endsAt` |
|---|---|
| `events` with `tablet_time` **before** `endsAt` | **stored normally** and listed in `accepted` |
| `events` with `tablet_time` **after** `endsAt` | not stored, listed in a new **`deferred`** array |
| every manager write (`addStaff`, `editTap`, `setStaffPin`, …) | `TRIAL_ENDED` + `contact` |
| `bootstrap`, `health`, heartbeat (`events: []`) | answered normally, with `trial.locked: true` |
| the weekly report, the updated report, the offline alert (`tick`) | **unchanged, keeps running** |

`deferred` is the piece that keeps payroll safe. If the server simply refused those events the
tablet would re-send them every 30 seconds forever; if it listed them in `accepted` the tablet would
delete taps the Sheet never stored. So:

```json
{ "ok": true, "accepted": ["…"], "deferred": ["…"], "inserted": 3,
  "trial": { "locked": true, "contact": { } } }
```

The tablet keeps a `deferred` event in the outbox, marks it `held:true`, and stops offering it until
a `bootstrap` says `locked:false` again. The manager panel counts them separately ("3 entries are
waiting for the licence"). An rc3 tablet that does not know about `deferred` simply keeps re-sending
— at-least-once still holds, nothing is lost, and the Sheet dedupes.

`CLAUDE.md` rule 2 gets a sentence: *delete locally only on `accepted`; hold, do not delete and do
not retry, on `deferred`.*

## 3.4a The 48-hour offline grace (Change C)

The failure this exists for: you extend the trial in the Sheet, the shop's Wi-Fi is down, and the
tablet locks itself on a date that is no longer true. The shop cannot clock anyone in, and the thing
that would fix it is on the other side of the network that is broken.

The rule:

> **If the tablet has not been able to reach the server, it keeps taking taps for up to 48 hours
> past its cached end date.** Managers see a warning; staff see nothing different.

- "Has not been able to reach the server" is `now - lastContactAt`, where `lastContactAt` is the last
  **successful** POST (the field the footer's "Last synced" already reads — `DECISIONS.md`). A tablet
  that *is* talking to the server has no grace at all: the server has told it the truth, and the
  truth is that the trial ended.
- `SMState.trialState(trial, now, lastContactAt)` returns
  `{ locked, graceUntil, inGrace, hoursOfGraceLeft }`. Locked is `now > endsAt` **and** not
  `inGrace`. The window is 48 hours from `endsAt`, not from the last contact, so it cannot be
  extended by staying offline.
- **The server stays authoritative, and that is what makes this safe.** Taps made in the grace window
  carry a `tablet_time` after `endsAt`. When the tablet reconnects:
  - if the trial *was* extended, `endsAt` has moved and `SM.tapAllowed` accepts them — they land in
    the Time log like any other tap;
  - if it was *not*, they come back in `deferred` and stay held on the tablet (§3.4), to be delivered
    the day the shop licenses ShiftMate.
  Nothing is given away — a shop that never pays gets no usable record out of the grace — and nothing
  is lost.
- After 48 hours with no contact the lock screen appears exactly as in §3.5, and the held taps are
  counted on it.

**The manager warning** (manager screens only, amber):

> **ShiftMate's trial has ended and this tablet cannot reach ShiftMate.** It will keep recording
> times until 10:30 pm on Saturday 31 January, then stop. Times recorded now are saved here and will
> be sent once ShiftMate confirms the licence. Contact ShiftMate: *email · phone*

**Tests, both cases, end to end** (required by the approval):
1. *Extended.* Offline past the end date; three taps in the grace window; the fake server's trial is
   extended; reconnect → all three are in the Sheet and the outbox is empty.
2. *Not extended.* Same, but the server's trial is unchanged → all three come back `deferred`, stay
   in the outbox, are **not** re-sent on the next tick, the manager panel counts them, and the lock
   screen appears. Then extend the trial on the server → the next bootstrap unlocks, the held taps
   are released, and they land in the Sheet with their original `tablet_time`.
3. *No grace while online.* The tablet is online, the trial ends → it locks at `endsAt`, with no
   grace at all.
4. *Grace does not stretch.* 50 hours offline past `endsAt` → locked, regardless of when the last
   contact was.

## 3.5 What the app does

**The lock screen** — a full-screen overlay, the app's existing dialog language (ground `#F5F4EF`,
red `#B91C1C`), shown instead of Home on every device of the shop:

> **Trial ended**
> ShiftMate's trial for Test shop finished on Thursday 29 January.
> Contact ShiftMate to keep using it: *name · email · phone*
> *Times already recorded are safe. 3 entries are still waiting to be sent.*
>
> `[ Manager ]`

- The tablet locks itself **offline** too, from the cached `trial.endsAt` — `SMState.trialState` is
  given the cached object and the tablet's own clock, so no network is needed, subject to the 48-hour
  grace in §3.4a. (Clock-tampering risk and its mitigation: §11.3.)
- **No new taps**: the staff tiles are not drawn at all, so there is nothing to press.
- **The Manager button still works.** It opens the panel **read-only**: the status list, the waiting
  count, the open-shift notice, and **Sync now enabled**, so anything unsent before the end date can
  still be delivered. Every manager write button is disabled with one line of explanation. Admin
  ops still work (the admin must be able to connect a device and extend from the tablet).

**Days left on the manager screens** — a line in the panel's status list, "Trial: 12 days left,
ends Thursday 29 January" (§14.2: managers see the date itself, not just a countdown), amber inside
the last 7 days. In the last 7 days the manager also gets a notice at the top of the panel:
"ShiftMate's trial ends on Thursday 29 January. Contact ShiftMate to keep using it." **The staff
screens show none of this** — Home, PIN and My day are untouched until the moment of locking.

## 3.6 Tests for M6a

- Backend: `trialStatus` across the boundary (the day before, the last day at 11:59:59 pm, one ms
  later, after a daylight-saving change); no property = never locked; `tapAllowed` on each side of
  `endsAt`; a manager write after the end answers `TRIAL_ENDED`; `tick()` still sends a report when
  locked (the thing that must *not* break).
- App: `trialState` parity; the grace window's four cases as pure tests (§3.4a); the lock screen
  renders with no network; the panel is read-only but "Sync now" is enabled.
- End-to-end: three taps made before the end date and one after, all offline; come online after the
  end date; assert the three are in the fake Sheet, the fourth is still in the outbox and is not
  re-sent on the next tick, and that it *is* sent once the fake server clears the trial. Then the
  two grace cases of §3.4a — extended and not extended — each proved end to end.

---

# 4. M6b — staff management in the app

Manager screens, **online only**. Every screen says so when there is no Wi-Fi ("Staff changes need
Wi-Fi. Times are still being recorded.") rather than queueing a write — a queued staff change would
be a second source of truth for the Employees sheet, which is exactly what this project has avoided
everywhere else.

## 4.1 Operations

| op | payload | who |
|---|---|---|
| `listStaff` | — | manager |
| `addStaff` | `{name, pin, manager:false}` | manager (manager:true is admin only) |
| `renameStaff` | `{empId, name}` | manager |
| `setActive` | `{empId, active}` | manager |
| `setManager` | `{empId, manager, pin}` | **admin** (`key`), 6-digit PIN required in the same call |
| `setStaffPin` | `{empId, pin}` | manager — **staff only** |
| `resetManagerPin` | `{empId, pin}` | **admin** (`key`) |
| `changeMyPin` | `{currentPin, newPin}` | the signed-in person, for themselves |

`listStaff` returns `[{id, name, active, manager, pinLength, pinNeedsUpgrade, hasPin}]` — **never a
PIN**, not even a hash.

Employee ids keep today's shape (`E001`…). `SM.nextEmpId(existing)` picks the next free one and is
pure; `DUP_ID` if the Sheet somehow already holds it.

## 4.2 The rules (one pure function)

`SM.canEditStaff(actor, target, change, staff, strict)` → `{ok:true}` or `{error, message}`.
`actor` is `{empId, isManager, isAdmin}` — `isAdmin` means a valid pairing key came with the request.

- Only `isAdmin` may set or clear the manager flag → otherwise `ADMIN_ONLY`.
- Only `isAdmin` may set another **manager's** PIN → otherwise `ADMIN_ONLY`.
- A manager may do everything else: add, rename, deactivate, reactivate, set any **staff** PIN.
- **Never delete.** There is no delete op at all; history stays (house rule, `DECISIONS.md`).
- The shop must keep **at least one active manager** → `LAST_MANAGER`.
- Nobody may deactivate or demote **themselves** → `SELF_CHANGE`.
- PIN length comes from `SM.pinRules` → `PIN_LENGTH` when it is wrong.
- Weak PINs are refused → `WEAK_PIN` (§4.5).

One function, one table of tests — the matrix is the interesting part, not the plumbing.

## 4.3 PIN lengths

Managers 6 digits, staff 4. **A manager clocks in and out with the same 6-digit PIN** — one secret
per person, which is also why the manager lockout and the staff lockout have always been one counter
(`DECISIONS.md`).

`bootstrap` tells the device the length per employee, so the keypad can auto-submit at the right
digit:

```json
{ "id": "E001", "name": "Aroha Ngata", "manager": true,
  "pinLength": 6, "pinNeedsUpgrade": false, "pinHash": "…" }
```

`app/js/ui.js openPin()` reads `emp.pinLength` instead of the hard-coded 4; `buildDots()` already
draws `view.pinLength` dots, so the keypad needs almost nothing. `bootstrap`'s filter changes from
`/^\d{4}$/` to `SM.pinUsable(emp, strict)`, which accepts 4 for staff and 6 — or 4 while
`strict:false` — for managers.

## 4.4 Migrating the existing 4-digit manager PINs (T01)

**Nobody is locked out on upgrade day.** `MANAGER_PIN_STRICT` defaults to `false`: a 4-digit manager
PIN still signs in and still authorises writes. What happens instead is nagging, in three places:

1. **The app** — a red banner at the top of the manager area, straight into *Change my PIN*:
   "Your manager PIN is only 4 digits. Set a 6-digit PIN now." Not dismissible, but not blocking.
2. **The staff list in the app** — a warning chip on that manager's row ("4-digit PIN").
3. **The Sheet** — a red conditional format on Employees column C for a row whose Manager checkbox is
   ticked and whose PIN is not 6 digits, added by *Set up / repair*, with a note that says why.

Flipping `MANAGER_PIN_STRICT` to `true` is the one-line switch: from then on a 4-digit manager PIN
answers `PIN_LENGTH` and that manager must have the admin reset it. Do that only when the Sheet shows
no red.

## 4.5 Change my PIN

Three steps on one screen, same keypad: **current PIN → new 6-digit PIN → again**. The server checks
the current PIN (the same 3-strike lockout; a wrong one is a `BAD_PIN` and closes the unlock window),
refuses a new PIN identical to the old one, and refuses a weak one. On success the app **refreshes
bootstrap immediately** — on the shop tablet that is what makes the new PIN work offline, and until
it happens the cached `pinHash` is the old one. If that refresh fails, the screen says so in plain
words: "Your new PIN is saved. This tablet will use it once it is back on Wi-Fi."

## 4.6 Audit

Every PIN change writes an Audit row, with no PIN value anywhere:

| Changed at | event_id | Employee ID | Field | Old value | New value | Changed by |
|---|---|---|---|---|---|---|
| 30/12/2026 14:02 | `pin-<uuid>` | E004 | `PIN (staff, set by manager)` | `(not shown)` | `(not shown)` | `Aroha Ngata (Front counter iPhone)` |

Field is one of `PIN (own)`, `PIN (staff, set by manager)`, `PIN (manager, reset by ShiftMate admin)`.
The Audit tab's existing columns carry all of this, so **no column moves** — the same rule that
governed the Tablet time column (`DECISIONS.md`, "the emulator run"). `addStaff`, `renameStaff`,
`setActive` and `setManager` each write a row the same way, with real old and new values (a name, a
tick) because those are not secrets.

## 4.7 Recommendation — rejecting weak PINs

**Yes. Reject, do not warn.** A warning gets clicked past by a busy shop owner; a refusal with a
clear reason takes four seconds to obey.

Refuse, in `SM.weakPin(pin)` (pure, tested, used by both PIN lengths):
- every digit the same (`0000`, `111111`, …);
- a straight run up or down (`1234`, `4321`, `123456`, `654321`);
- a repeated pair or triple (`1212`, `123123`, `112233`);
- the published top of the 4-digit list, which is where the real risk is — `1234`, `1111`, `0000`,
  `1212`, `7777`, `1004`, `2000`, `4444`, `2222`, `6969`, `9999`, `3333`, `5555`, `6666`, `1122`,
  `1313`, `8888`, `4321`, `2001`, `1010`.

Why: the realistic attack on a shop time clock is not cryptographic, it is the colleague standing
next to the keypad who tries the obvious ones. A published list of 20 four-digit PINs covers a large
share of what people actually choose, and blocking them costs one pure function and one sentence of
UI. The message names the problem and no more: *"That PIN is too easy to guess. Pick another."* —
never "too many repeated digits", which tells a bystander what the PIN looks like.

Keep the list in `Logic.gs` only. The tablet does not need it: a weak PIN is refused at the moment it
is set, and setting a PIN is an online operation.

## 4.8 Recommendation — staff changing their own 4-digit PIN

**No, not in M6.** Three reasons, in order of weight:

1. **Offline correctness.** A staff PIN is checked on the tablet against the cached `pinHash`. If a
   staff member changes their PIN and the next bootstrap has not landed — or the shop's Wi-Fi is down
   — the tablet still accepts the *old* PIN and refuses the new one. For a manager that is explainable
   on one screen; for ten staff on a shop counter it is a support call a week.
2. **It is the one thing on the staff screens that is not clocking in.** `UI-SPEC` §1–§4 is three
   screens and four buttons, and that simplicity is the product.
3. **It solves a problem the shop does not have.** A forgotten PIN already has an answer that works
   in seconds — the manager sets a new one in the app (§4.1), which is exactly what M6b adds.

If you want it later it is small: `changeMyPin` already exists and the rules function already takes
the actor, so it is one screen plus a staff-PIN branch in `canEditStaff`. I would do it only once
staff PIN changes can be made to work offline, or once the shop has reliable Wi-Fi.

## 4.9 Screens

Existing design language — the `panel-card` / `card` / `outline-btn` / `result` classes already in
`app/css/app.css`, touch targets ≥ 64 px, no debug text.

- **Manager home** — the current panel gains a nav: *This tablet* (today's panel), **Staff**,
  **Times**, **Change my PIN**, and on the shop tablet **ShiftMate admin**.
- **Staff list** — one row per person: avatar, name, chips (`Manager`, `Inactive`, `4-digit PIN`),
  and a row tap opens that person.
- **One person** — Rename · Set PIN · Deactivate/Reactivate · (admin only) Make a manager / Remove
  manager rights. Each action is a small dialog in the existing `dialog` style, with the result shown
  in the existing `result` box.
- **Add someone** — name, 4-digit PIN twice, Save. Manager-making is admin-only and is a separate
  step, so the common case stays two fields.

## 4.10 Tests for M6b

- Backend: the whole `canEditStaff` matrix (actor kind × change × target), `LAST_MANAGER` with one
  and two managers, `SELF_CHANGE` both ways, `weakPin` over every listed pattern plus a sample of
  good PINs, `pinRules` strict and lax, `nextEmpId` including a gap in the ids, and an Audit row for
  each op that never contains the PIN.
- App: `pinLengthOf`; the keypad auto-submits at 4 and at 6; the nag banner appears exactly when
  `pinNeedsUpgrade` is true.
- End-to-end: add a person and clock them in; rename; deactivate and watch them leave Home; a manager
  sets a staff PIN and the staff member signs in with it after a bootstrap; a manager is refused
  another manager's PIN; the admin resets it with the pairing key; change my PIN end to end,
  including the new PIN working offline after the forced bootstrap.

---

# 5. M6c — time corrections in the app

Manager screens, online only. Scope: **one employee, one day, in the current or previous week.**

## 5.1 Operations

| op | payload | reply |
|---|---|---|
| `getDay` | `{empId, date}` | `{date, employee, taps:[{event_id, action, time, edited, editedBy, note}], shift:{…}, editable:true}` |
| `addTap` | `{empId, date, action, time, note}` | the day again, as `getDay` |
| `editTap` | `{event_id, time, note}` | the day again |

`time` is an ISO instant built by the app from the chosen day plus the typed time, in shop time —
the app never sends a bare `HH:mm` and the server never guesses a day.

**No delete op.** House rule: never delete. Deleting a tap stays an admin job in the Sheet, as
decided.

## 5.2 The range check lives on the server

`SM.dayEditable(dateKey, now, localParts)` → true when `dateKey` is inside this shop week (Mon–Sun)
or the one before it. The app greys out everything else; the server answers `OUT_OF_RANGE` regardless
of what the app sent. Two weeks is the same window as the "updated report" logic in `updatedReports_`,
so a correction a manager makes can still trigger a corrected report — which is the point of allowing
last week at all.

## 5.3 One audit trail, byte for byte

Today `onEditInstalled` works out, inline: *Edited by*, *Edited at*, *Original value* (from the Tablet
time column — `DECISIONS.md`, "the emulator run"), the field name, the new value as displayed, and
the Audit row. M6c extracts all of that into one pure function:

```
SM.editRecord({
  kind: 'edit' | 'add',
  action,                 // 'in' | 'break_start' | …
  column,                 // COL.time | COL.action | COL.emp, or null for an add
  tabletTime,             // the Tablet time cell, as displayed
  oldValue,               // e.oldValue, or undefined from the API
  newValueDisplay,        // read back off the cell, or formatted by the API the same way
  by,                     // 'isanka@…' (Sheet) or 'Aroha Ngata (Front counter iPhone)' (API)
  at,
  note,
}) -> { logPatch: { by, at, original, note }, auditRow: [at, event_id, emp_id, field, old, new, by] }
```

`onEditInstalled` calls it. The API calls it. They cannot drift, because there is no second copy —
and the test asserts that the two paths produce **identical** rows for the same change, which is the
"byte for byte" requirement made executable.

A tap the API **adds** is written with `event_id = 'manual-' + uuid` — the same prefix a hand-typed
Sheet row gets — so `SM.tabletTimeBackfill` keeps ignoring it, *Original value* reads
`(added by manager)`, and the weekly report's "Edited by manager" status is reached by the same route
as before. `Received` is the server's clock, `Device` is the manager's device name, and **Tablet time
stays empty** — nothing recorded it, and the column means "what the tablet recorded".

## 5.4 Does a script's own write fire `onEditInstalled`?

**It must not double-audit, and this must be proved, not assumed** — this project has already been
caught once by an Apps Script behaviour that the docs did not spell out (`e.oldValue` on a date
cell). The plan is:

1. **The probe.** A temporary function `probeEditTrigger()` in `Code.gs`: write a known value into a
   Time cell with `setValue`, `SpreadsheetApp.flush()`, wait, then read the Audit tab and the trigger
   execution log. Run it in the real Sheet. Expected result — Apps Script's documentation says
   installable `onEdit` triggers fire for user edits in the UI, not for changes a script makes — but
   the expected result is not the point; the recorded result is.
2. **Write the answer into `DECISIONS.md`**, with the date and what was observed, exactly as the
   `e.oldValue` finding was.
3. **The guard, whichever way it goes.** Before the API's write, set Script Property
   `SUPPRESS_EDIT_AUDIT` to the row key; `onEditInstalled` returns immediately when it sees its own
   key and clears it. Cheap, and it makes the double-audit impossible even if Google changes its mind
   in a year. (It is also why the probe is worth running first: if the trigger does not fire, the
   guard is three lines of insurance; if it does, the guard is load-bearing.)
4. **The regression test.** The Node test calls the API path and asserts exactly **one** Audit row is
   produced.

## 5.5 Screens

- **Times** → pick a person → a week strip (Mon–Sun, this week and last, days outside the range
  greyed) → the day.
- **The day** shows the four steps in the same shape as *My day* (`todaySteps`), each with its time,
  plus **Add a missing tap** and a tap on any recorded time to change it.
- **Changing a time** — a dialog: the action, the current time, a time field (the shop's own format,
  as `DEPLOY.md` §4 already has to explain for the Sheet), an optional note, Save. The dialog states
  what will be recorded: *"Original value will stay in the Sheet. This change is logged against your
  name."*
- After a save the day is re-read from the server, never patched locally — the Sheet is the truth.

## 5.6 Tests for M6c

- Backend: `dayEditable` at both week boundaries and across the daylight-saving change (the same
  dates `backend/test` already uses for `weekKeyOf`); `editRecord` parity between the Sheet path and
  the API path; an added tap closes an open shift and takes it off `openShifts`; a corrected Out
  changes `paidHours` by exactly the expected whole minutes (the floored-minute rule still applies);
  exactly one Audit row per change.
- End-to-end: a manager fixes a missing Out on the fake Sheet, the shop tablet's manager notice drops
  that person on the next bootstrap, and the audit columns hold what the Sheet path would have
  written.

---

# 6. M6d — devices and licensing

Same app, same Netlify URL, on Android Chrome and iPhone Safari.

## 6.1 First open on a new device

With no connection saved, the app offers two doors instead of going straight to the setup form:

- **Connect as the shop tablet** — web app link + pairing key + device name → `connectTablet`.
- **Connect as a manager device** — web app link + invite code + the manager's 6-digit PIN + device
  name → `connectManagerDevice`.

Both save `{url, deviceKind, deviceId, token, device}` in IndexedDB. **Neither stores the pairing
key** (Change A): `connectTablet` sends it once, receives a token, and the app forgets it — the field
is cleared before the reply is even written to IndexedDB, and `SMDb.setConn` has no `key` to write.
The salt that `pinHash` needs comes from `bootstrap` as `policy.pinSalt`, which is not a secret
(§2.4a).

The **admin screen** therefore asks for the pairing key every time it is opened. It is held in a
module-scope variable for that screen only, cleared on leaving it, on `pagehide`, on any `BAD_KEY`,
and never put in the unlock window or any store. Wrong keys feed the `pairing` rate counter (§6.8),
so guessing at it on a shop counter freezes for 15 minutes and emails the admin.

## 6.2 One shop tablet per shop

`connectTablet` answers `SHOP_TABLET_EXISTS` with the existing tablet's name, when it was last seen,
and **how many entries it says are waiting** (the Tablet status tab already records that). The admin
screen shows exactly that before offering **Replace shop tablet**:

> **"Shop tablet" was last seen 4 minutes ago and has 3 entries waiting to send.**
> If you replace it now, those 3 entries are lost unless that tablet comes back online and syncs.
> Replace it anyway?

`replaceTablet` revokes the old row (`revokedAt`) and issues a new token. The old tablet's next sync
gets `REVOKED` and shows a plain screen: *"This tablet was replaced. Give it to ShiftMate — it still
holds 3 entries."* It keeps them; it does not delete them.

## 6.3 Manager devices

Several, up to `MANAGER_DEVICE_LIMIT` (default 5, changed **only** from the Sheet menu — Change B:
it is a licensing setting, like the trial date). A manager device:

- opens **straight into the manager screens** — no Home, no staff tiles, no PIN-to-clock-in screen;
- has **no outbox at all** (`SMSync.record` is never reachable), and the server refuses `events` from
  a manager token with `WRONG_DEVICE_KIND` — belt and braces, because an app bug must not invent taps;
- still sends the heartbeat, so the admin can see it in Tablet status;
- holds no `pinHash` for anyone, because it never checks a PIN offline. That is a security property
  worth keeping on purpose (§12.2).

## 6.4 Invites

`createInvite {empId}` → `{code, expiresAt}`. Made from the Sheet menu (**ShiftMate › Invite a
manager device…**) or from the admin screen on the shop tablet.

- **Short and unambiguous**: 8 characters from `23456789ABCDEFGHJKMNPQRSTVWXYZ` (no 0/O, 1/I/L, U/V
  confusion), shown as `ABCD-2345`. About 39 bits — far more than enough for something that lives 15
  minutes, is single-use and is rate-limited.
- **15 minutes, single use, bound to one manager.** `checkInvite(invites, code, now)` is pure and
  returns `BAD_INVITE` / `INVITE_EXPIRED` / `INVITE_USED` distinctly, because the fixes differ.
- Stored **hashed** (same pepper as tokens) and shown **once**. If the admin loses it they make
  another; that is cheaper than a readable code sitting in a Script Property.
- Using it also requires that manager's **6-digit PIN**, so a code overheard on the phone is not
  enough by itself.

## 6.5 Listing and revoking

- `listDevices` (token + key) → the registry without the hashes. The limit is shown but not editable
  from the app (Change B); the screen says where it is changed.
- `revokeDevice {deviceId}` → sets `revokedAt`. **Revoking a manager device never touches the shop
  tablet** — they are separate rows and the one-tablet rule only counts `kind:'shop_tablet'`.
- The Sheet gets a **Devices** tab, written by `SM.renderDevices(devices, now)` (pure → rows) and
  re-rendered on *Set up / repair*, on every `listDevices`, and by a menu item **Refresh devices**.
  A header note says in one line: *this tab is a view; edit nothing here.* The registry stays the
  source of truth because a Sheet tab cannot be made safe against a stray paste.

## 6.6 The unlock window

The typed manager PIN is held **in memory only** (`app/js/auth.js`, a module-scope variable — never
IndexedDB, never `localStorage`) for **5 minutes**, and sent with every manager request, which the
server verifies every time.

The window closes on: the 5 minutes expiring · leaving the manager area · `pagehide` ·
`visibilitychange` to hidden · **any `BAD_PIN` or `PIN_LOCKED` reply** · a `REVOKED` or `BAD_TOKEN`
reply. Closing means the variable is overwritten and the next write asks for the PIN again.

One conflict to settle: the manager panel closes itself after **60 s idle** today
(`MANAGER_IDLE_MS`, `DECISIONS.md`) — right for a tablet on a shop counter, wrong for a manager
sitting on their phone fixing a week of times. Proposal: keep 60 s on the **shop tablet** and use
**5 minutes on a manager device**, so the idle timeout and the unlock window expire together.
Decided: yes (§14.4).

## 6.7 Tablet status and the offline alert

Append two columns — **Device type** and **Device id** — to the Tablet status tab. Existing columns
do not move (same rule as Tablet time). `heartbeat_` matches on Device id for a token device and
still on the name for a legacy rc3 row.

`tabletCheck_` only alerts for `kind:'shop_tablet'`. A manager's phone being off at 9 pm is not an
incident; the shop tablet being off is. Manager devices are listed in the tab below a blank row, so
the admin can still see them.

## 6.8 Rate limits

Script Property `RATE`, `SM.rateCheck(state, kind, now)` (pure), with its own counter per kind:

| Counter | Trips at | Freeze | On trip |
|---|---|---|---|
| `pairing` (wrong pairing key) | 5 in 15 min | 15 min | email the ShiftMate admin |
| `invite` (wrong/expired code) | 5 in 15 min | 15 min | email the ShiftMate admin |
| `pin` (per employee) | 3 | 60 s | the existing lockout, no email |

Frozen answers `FROZEN` with `until`. The email names the shop, the counter and the time, and never
the value that was tried.

## 6.9 Tests for M6d

- Backend: the one-tablet rule including replace-then-reconnect; the manager-device limit at
  limit-1, limit and limit+1; revoke a manager device and prove the shop tablet still syncs; invite
  expiry, reuse, wrong code, wrong PIN; `renderDevices` rows; rate-limit freeze and thaw.
- End-to-end: connect a manager device against the fake server with an invite; it shows no staff
  screens; its `events` POST is refused; revoke it mid-session and the next write says so; replace
  the shop tablet and watch the old one report `REVOKED` while keeping its outbox.
- By hand, on real devices (the emulator plus one real iPhone): §11.6.

---

# 7. M6e — the rename, the hand-over, and the docs

- **"Owner" becomes "ShiftMate admin" everywhere** — app strings (`Owner access` on the pairing-key
  screen, the setup help text), `docs/API.md`, `docs/UI-SPEC.md`, `docs/DECISIONS.md` (as a note, not
  a rewrite of history), `docs/DEPLOY.md`, and the Sheet's menu and alerts. The Settings row "Report
  email(s)" keeps its name but its help text changes: *where the weekly report is sent — the
  ShiftMate admin account, plus the shop owner if agreed.*
- **The Sheet-transfer checklist** → §15, to be copied into `docs/DEPLOY.md` as a new section.
- **The owner guide** (one page, for the client's manager): the four taps, what the trial banner
  means, adding a person, fixing a forgotten time, who to call. No pairing key, no Sheet, no jargon.

---

# 8. How device tokens and manager auth work on the wire

## 8.1 The three credentials

| Credential | Lives | Travels | Proves |
|---|---|---|---|
| **Device token** (256-bit) | IndexedDB on that device; hashed with a pepper server-side | POST body | *which device* this is |
| **Manager PIN** (6 digits) | the manager's head; plain in Employees column C; in device memory for ≤ 5 min | POST body | *which person* is asking |
| **Pairing key** (8 digits) | the Sheet, and nowhere else — typed when needed, never stored on any device (Change A) | POST body | *the ShiftMate admin* is present |

`PIN_SALT` is a fourth value on the wire but is **not** a credential: it is sent to every device in
`bootstrap`, proves nothing, and exists so that cached PIN hashes can be invalidated in one action
(§2.4a).

A tap needs the token. A manager write needs the token **and** the PIN. An admin write needs the
token **and** the pairing key. Nothing is ever authorised by something stored on the device alone
except taps — and taps are the one thing that must work when nobody is standing there.

## 8.2 One manager write, end to end

1. The manager types their 6 digits. The app holds them in memory and starts the 5-minute window.
2. The app POSTs `{op, token, auth:{empId, pin}, requestId, payload}` over HTTPS to the Apps Script
   web app, as a plain string body (no preflight).
3. Apps Script hashes the token with the pepper, finds the device, checks it is not revoked, and
   checks the op is allowed for that device kind.
4. It checks the rate counters and the trial.
5. It reads the Employees sheet and checks the PIN — length rules, value, and the 3-strike lockout.
6. It checks `requestId`: already seen → return the stored reply and stop.
7. It takes the script lock, applies the change, writes the Audit row, stores the reply, releases.
8. The reply carries no secret of any kind.

Every step is server-side. The app's checks exist to make the screen pleasant, never to decide.

## 8.3 Why this is enough for a small shop

**A manager loses their phone.** The finder has a device token. They cannot clock anyone in or out
(the server refuses `events` from a manager token) and they cannot change anything without the
6-digit PIN, which is in the manager's head and is wrong three times before it locks for a minute.
The phone holds no `pinHash`, so there is nothing to attack offline. The admin revokes that one
device from the Sheet or the shop tablet; the shop tablet and the other managers are untouched.
*Residual risk:* a finder who also knows the PIN (a partner, a colleague) has manager rights until the
device is revoked. The audit trail names the device, which is exactly how you find out.

**Someone copies the shop tablet's setup.** First they have to find the pairing key, and after
Change A it is not on the tablet to find: the app never stores it, the setup screen masks it while it
is typed, and the admin screen asks for it fresh each time. Suppose they watch it being typed anyway.
They still get `SHOP_TABLET_EXISTS` — the server allows exactly one active shop tablet and the real
one holds it. The key alone syncs nothing, which is the substantive change from rc3, where the key
*was* the whole credential. To take over they would need `replaceTablet`, an admin op whose effect is
immediately obvious: the real tablet starts answering `REVOKED` on a shop counter.

**The shop tablet is stolen.** This is the worst case and it is worth being honest about. The thief
has: the device token (can post taps — a nuisance, visible in the Time log, revocable in one click);
the cached `pinHash` of every employee, including managers (§12.5); and `PIN_SALT`, which is not a
secret but is the salt those hashes use. After Change A the thief does **not** have the pairing key,
so no admin op is open to them. The response is a runbook, not a hope: **Replace shop tablet**
(revokes the token), **Change pairing key…** (which also rotates `PIN_SALT`, so every cached hash on
the stolen device becomes useless and every real device reconnects and takes a fresh staff list),
**reset the manager PINs** (the thief may have cracked them offline before you rotated). All three
already exist or are added by M6-0 and M6d, and they take about two minutes. Payroll data is not at
risk: the Sheet is in the ShiftMate account, which the tablet has no credentials for.

**Brute force over the internet.** The web app URL is unguessable (a long Google deployment id) and
is not published anywhere. With the URL, an attacker still faces: tokens of 256 bits; a pairing key
that freezes for 15 minutes after 5 wrong tries, with an email to the admin; invite codes of ~39 bits
that live 15 minutes, are single-use and are rate-limited the same way; and PINs that lock after 3
wrong tries per employee. Apps Script's own quota is a backstop behind all of it. There is no
enumeration oracle worth having either — `BAD_TOKEN` says nothing about whether a device exists.

**What this is not.** It is not a defence against the ShiftMate admin account being compromised —
that account *is* the system. Protect it with a strong password and 2-step verification; that is one
line in the hand-over checklist and it matters more than everything above.

---

# 9. API summary (for `docs/API.md`)

`docs/API.md` gains a POST-ops section; the existing GET section is marked **legacy, removed in
M6e**. Shapes:

```
POST  { op:'health' }                                  -> { ok, serverTime }
POST  { op:'bootstrap', token }                        -> { ok, data:{ shopName, employees[], today[],
                                                             openShifts[], trial{}, device{}, policy{} } }
POST  { op:'events', token, device, events[], status{} }
                                                       -> { ok, accepted[], deferred[], inserted, trial{} }
POST  { op:'connectTablet', key, payload:{ deviceName } }
                                                       -> { ok, data:{ token, deviceId } }
POST  { op:'claimTablet', key, payload:{ deviceName } } -> { ok, data:{ token, deviceId } }
POST  { op:'replaceTablet', token, key, payload:{ confirm:true } }
                                                       -> { ok, data:{ token, deviceId, lostPending } }
POST  { op:'createInvite', token, key, payload:{ empId } }
                                                       -> { ok, data:{ code, expiresAt } }
POST  { op:'connectManagerDevice', payload:{ code, empId, pin, deviceName } }
                                                       -> { ok, data:{ token, deviceId } }
POST  { op:'adminSignIn', token, key }                   -> { ok, data:{ admin:true } }
POST  { op:'listDevices'|'revokeDevice', token, key, payload }
POST  { op:'managerSignIn'|'listStaff'|'addStaff'|'renameStaff'|'setActive'|'setStaffPin'
            |'changeMyPin'|'getDay'|'addTap'|'editTap', token, auth:{empId,pin}, requestId, payload }
POST  { op:'setManager'|'resetManagerPin', token, auth, key, requestId, payload }
```

`policy` in `bootstrap`: `{ pinAlgo:'sha256-salt-v2', pinSalt:'…32 hex…', managerPinStrict:false,
staffPinLength:4, managerPinLength:6, managerDeviceLimit:5 }`. `pinAlgo` carries two jobs: it is how
Change A moves the salt off the pairing key without a flag day (rc3 is answered `'sha256-v1'` with no
`pinSalt`), and it is how a later release could move to a slow hash the same way (§12.5).

---

# 10. Testing, overall

| Suite | Command | Now | After M6 (estimate) |
|---|---|---|---|
| Backend logic | `node --test backend/test/*.test.js` | 41 | ~110 |
| App unit | `node --test tests/*.test.js` | 94 | ~130 |
| End-to-end | `npx playwright test` | 63 | ~95 |

Rules that do not change: `Logic.gs` and `Report.gs` stay pure; the fake Apps Script keeps running
the real `Logic.gs` so the tests cannot agree with a second guess at the rules; the app keeps **no
test hook and no dev backdoor** — the end-to-end tests write the same IndexedDB rows the real screens
write (`DECISIONS.md`, "Code and tests"). Two mirrored-function agreement tests are added (the PIN
lockout, the trial status) to the ones that already exist.

Not automatable, and therefore on the by-hand list (§11.6): the `onEditInstalled` probe, Apps Script
quota behaviour, iPhone Safari storage, and anything involving a real tablet's clock.

---

# 11. Risks

**11.1 Script Properties are small and shared.** `DEVICES`, `INVITES`, `REQ_SEEN`, `PIN_LOCKS` and
`RATE` all live there (≈9 KB per property, 500 KB total). Ten staff and six devices is nowhere near
it, but `REQ_SEEN` and `PIN_LOCKS` must be pruned or they grow without end. Mitigation: pruning is a
pure function with its own test; a size check in *Set up / repair* reports each property's size.

**11.2 More write ops means more lock contention.** `doPost` already takes a 20-second script lock,
and `tick()` runs every 15 minutes. A manager correcting times while the tablet syncs will queue.
Mitigation: keep reads (`listStaff`, `getDay`) outside the lock; keep every write small; and watch
for `Could not obtain lock` in the by-hand run. Risk is low at ten staff, real at a hundred — worth
knowing before ShiftMate is sold to a second shop.

**11.3 The offline trial lock trusts the tablet's clock.** Someone who sets the tablet's date back
keeps using an expired trial. Accepted: the clock-drift warning already exists, the shop tablet is
pinned, and the first successful bootstrap re-locks it. The reverse is the real risk — see 11.4.

**11.4 A paid shop locked out by bad Wi-Fi.** You extend the trial in the Sheet; the shop's Wi-Fi is
down; the tablet locks on its cached date and the shop cannot clock anyone in. This is the one
failure of M6a that hurts the client rather than us. **Settled by Change C: the 48-hour offline
grace** (§3.4a). The draft's answer — the pairing key as a local override — was rejected for a good
reason: it would mean reading the admin key to a shop assistant over the phone, which undoes Change
A. The grace needs no secret, no phone call and no trust in the shop: the tablet keeps recording,
and the *server* decides afterwards whether those taps count. The residual risk is a 48-hour window
in which an unpaid shop keeps clocking — and gets nothing out of it, because those taps stay
`deferred` until the licence is real.

**11.5 Replace shop tablet can lose taps.** By design it is the only destructive operation in M6. It
is guarded by the waiting count and an explicit confirm (§6.2), and the old tablet keeps its outbox,
so the taps are only lost if that tablet never comes back online. Documented in the hand-over guide.

**11.6 Things that can only be learnt on real hardware.** In the order they should be done:
1. Does a script's own `setValue` fire `onEditInstalled`? (§5.4 — a probe in the real Sheet.)
2. iPhone Safari, installed from the home screen: does IndexedDB survive a week of non-use, and does
   `navigator.storage.persist()` do anything? **Do not design around an answer to this that has not
   been measured.** The design already limits the damage: a manager device holds no outbox and no
   PIN hashes, so losing its storage costs a reconnect, not data. Test by hand: install, enrol, leave
   the phone a week, open it again.
3. 100 000 WebCrypto digests on the real Galaxy Tab — the measurement that decides §12.5.
4. A quiet half hour with heartbeats, as in `DEPLOY.md` §4.8, with a manager device also connected.

**11.7 The one-shop-tablet rule and a factory reset.** Resetting the tablet, or clearing Chrome's
site data, loses the token; the server still holds the registration and refuses a fresh
`connectTablet`. That is correct behaviour, and the fix is **Replace shop tablet** — but it must be
in the hand-over guide or it reads as a bug at the worst moment.

**11.8 The report must keep running after the trial ends.** It is the one thing the lock must not
touch (unsent payroll is the client's, not ours). There is a test for it (§3.6), and it is worth
re-checking by hand after M6a.

---

# 12. Recommendations

## 12.1 Weak PINs — **yes, reject them**
§4.7. One pure function, one clear message, no warning dialog.

## 12.2 Staff changing their own PIN — **no, not in M6**
§4.8. Revisit when staff PIN changes can be made to work offline.

## 12.3 Manager devices hold no PIN hashes — **keep it that way**
It falls out of "manager screens are online only", and it means a lost phone leaks nothing
offline-crackable. Worth writing into `DECISIONS.md` as a decision rather than an accident.

## 12.4 Idle timeout on a manager device — **5 minutes, matching the unlock window**
§6.6. Approved (§14.4).

## 12.5 PBKDF2 for the offline PIN check — **no for M6; leave the door open**

**The problem is real, and Change A does not solve it.** The shop tablet caches every employee's
`pinHash`, and after Change A that hash is `SHA-256(PIN_SALT : empId : pin)` with `PIN_SALT` sent in
every `bootstrap` — a salt, not a secret, so a thief with the tablet still has everything needed to
test candidates. Six digits is 10⁶ candidates; one SHA-256 is nanoseconds. Cracking every manager PIN
is still seconds of work. What Change A buys is a *clean rotation*: `Change pairing key…` changes the
salt, so every cached hash dies at once, and the pairing key itself is no longer on the device to be
read at all.

**What PBKDF2 would cost, concretely.**
- *On the tablet:* 100 000 iterations via `crypto.subtle.deriveBits` is a single native call and
  would likely take well under a second on a Galaxy Tab A11+ — but "likely" is not a measurement, and
  this is a PIN screen a staff member uses thirty times a day. It must be timed on the real device
  before anyone relies on it (§11.6.3).
- *In Apps Script:* there is **no PBKDF2 primitive**. The only route is a loop over
  `Utilities.computeHmacSha256Signature`, and Apps Script's per-execution limit is 6 minutes.
  100 000 iterations per employee is implausible inside a `bootstrap` that runs every 10 minutes —
  so the hash can only be computed **once, when the PIN is set, and cached** in a Script Property,
  exactly as the requirement anticipates. That part is feasible, if slow (one PIN change spends tens
  of seconds; it must be timed too).
- *The hidden cost, and the reason I say no:* the PIN would stop being readable from the Employees
  sheet in any useful form, because the Sheet's column C is what a slow hash is derived **from**. The
  server still needs the plain PIN to verify a manager write (§2.5), so column C stays — meaning the
  slow hash protects only the *cached offline copy*, while the plain PIN still sits in the Sheet —
  which is in the ShiftMate account, so that is the right place for it to sit. The attack a slow hash
  stops is "thief cracks the hashes on the stolen tablet, then signs in as a manager on another
  device". Change A has already closed the thief's other route (no pairing key on the device), and
  the runbook (§8.3) closes this one in about two minutes by rotating `PIN_SALT` and resetting the
  manager PINs. A slow hash would buy the hours between the theft and the runbook being run — real,
  but paid for with a measurable delay on every PIN entry, thirty times a day, forever.

**So: no, not in M6.** Instead:
1. Ship `policy.pinAlgo` in `bootstrap` now (§9) — Change A already makes it earn its keep by moving
   rc3 from `'sha256-v1'` to `'sha256-salt-v2'`, which proves the mechanism works on a live tablet.
   A later release sends `'pbkdf2-100k-v3'` with per-employee parameters the same way and the tablet
   picks the matching verifier. No flag day, no migration, one `if`.
2. Put the **stolen-tablet runbook** in `DEPLOY.md` and the owner guide: Replace shop tablet → Change
   pairing key → reset manager PINs, in that order, and why.
3. Take the measurements in §11.6.3 during the M6d hardware run. If the tablet turns out to be fast
   (say under 300 ms) and the Apps Script side is tolerable, this becomes a small, well-understood
   M7 — and by then the field data exists to decide it properly instead of guessing.

That is the honest answer: the exposure is real but it starts with stealing a bolted-down kiosk, the
mitigation costs one measurement that has not been taken, and the trial deadline is the thing with a
date on it.

## 12.6 iPhone and Safari, for an installed web app

Treat all of this as **to be measured** (`CLAUDE.md`: verify before relying on it), and note how the
design already limits the damage:

- **Storage eviction.** Safari is far more aggressive about clearing site data for sites with no
  recent engagement than Chrome is. *Mitigation already in the design:* a manager device has **no
  outbox**, so eviction costs a reconnect, never a tap. Measure with the week-long test (§11.6.2).
- **`navigator.storage.persist()`** may simply not grant on iOS. The manager panel already shows
  "Storage protected: yes/no" — on a manager device that row should read "not needed on this device"
  rather than a scary "No".
- **Install behaviour.** Add to Home Screen is manual on iOS, with no install prompt. The connect
  screen on a manager device should say so in one sentence, with the Share → Add to Home Screen steps.
- **Service worker and PWA scope** behave differently enough that the manager device should be
  treated as an ordinary web page that happens to be installable — it needs no offline shell, because
  it is online-only by design.
- **What we must not do** is make the shop tablet depend on any of this. The shop tablet stays
  Android Chrome, pinned, as decided.

---

# 13. Conflicts with `docs/DECISIONS.md`

Each of these needs a line in `DECISIONS.md` when the milestone lands — amending, not erasing, the
original.

1. **"The pairing key is the owner's master code"** — still true, but its job narrows: it no longer
   authorises syncing (a token does) and it now authorises *admin* ops. The "Use pairing key" door on
   the manager screen becomes the **ShiftMate admin** door.
2. **"One keypad does staff PINs, manager PINs and the 8-digit pairing key"** — unchanged in spirit,
   but it now has three lengths (4, 6, 8) driven by `bootstrap`, not one hard-coded 4.
3. **"A manager's lockout is the same counter as their staff sign-in"** — still true per person, but
   there are now **two** counters, device-local and server-side, and they may disagree (§2.5).
4. **"An employee with no valid 4-digit PIN does not appear on Home"** — becomes "no valid PIN of
   the right length for their role".
5. **`UI-SPEC` §5: "that manager's own 4-digit PIN"** — superseded: 6 digits.
6. **"The manager panel closes itself after 60 s idle"** — kept on the shop tablet, proposed 5
   minutes on a manager device (§6.6, §14.4).
7. **"No link to the Google Sheet anywhere on the tablet"** — unchanged, and now much easier to
   honour: there is no longer anything a manager needs the Sheet for.
8. **"The pairing key is stored on the tablet, so a 4-digit PIN could be brute-forced from it.
   Accepted"** — **half of this is reversed by Change A.** The pairing key is no longer stored on any
   device; the hashes are salted with `PIN_SALT`, which is sent in `bootstrap` and is not a secret.
   So the brute-force exposure stands (and rises with 6-digit manager PINs), but it no longer drags
   the admin key down with it, and rotating the salt now kills every cached hash in one action
   (§2.4a, §12.5).
12. **"The pairing key field is masked with a Show toggle"** — kept, and now it matters more: that
    field is the only place the key is ever typed on a device, and nothing keeps it afterwards.
9. **"Nothing is saved until the link and the key both work"** — extended: nothing is saved until the
   server has **issued a token**.
10. **`setup()` logs the pairing key** — removed outright (§2.8).
11. **"the owner"** in dozens of lines — becomes "the ShiftMate admin", and in a few places (the
    report's recipient, the shop name) it genuinely means **the client**, so each occurrence must be
    read, not replaced blindly.

---

# 14. Questions and answers (Isanka, 30 Dec 2026)

1. **Does the client get the weekly report by email?** **Yes.** During the trial the weekly report
   goes to the shop owner **and** the ShiftMate Gmail — Settings › Report email(s) holds both,
   comma-separated, which `settings_()` already supports.
2. **Trial length, and what managers see.** **Managers see the end date and the days left**, not only
   a countdown (§3.5). Extending is still the admin's, from the Sheet.
3. **The offline override.** **No pairing-key override** — reading the admin key to a shop over the
   phone is exactly what Change A prevents. Replaced by the **48-hour offline grace** (§3.4a): if the
   tablet cannot reach the server it keeps taking taps for up to 48 hours past the cached end date
   and warns managers; the server stays authoritative, so those taps are accepted if the trial really
   was extended and come back `deferred` and stay held if it was not. Nothing is given away, nothing
   is lost. Both cases are tested.
4. **Manager-device idle timeout.** **5 minutes** on a manager device; the shop tablet's manager
   panel stays at **60 s** (§6.6).
5. **Who may create invites?** **Admin only.** Manager devices are enrolled through admin invites and
   no other way.
6. **The admin screen.** **The pairing key alone** — the admin is not a shop employee, so there is no
   manager PIN of theirs to ask for — typed every time, never stored, behind the `pairing` rate
   counter (§2.4a, §6.1, §6.8).
7. **Shop name and logo.** "Test shop" for the trial; the **logo slot is not built in M6**.
8. **`LEGACY_KEY_POSTS`.** Keep it **on** only until the emulator tablet is confirmed migrated and
   has claimed its registration, then turn it off — one constant, with the step written into
   `docs/DEPLOY.md` (§2.7).

Approved as recommended: reject weak PINs (§4.7) · no staff self-PIN in M6 (§4.8) · no PBKDF2 in M6,
keeping `policy.pinAlgo` and the stolen-tablet runbook (§12.5) · the "ShiftMate admin" rename happens
in M6-0, not M6e (§1).

---

# 15. Checklist: moving the Sheet to the ShiftMate Gmail account

To be copied into `docs/DEPLOY.md` as a new section. **Do it on a quiet day, not a Sunday** (the
report fires at 10 pm Sunday), and read the whole list before starting.

**Why it is not just "share the file":** triggers run as the person who created them, and a web app
deployed with *Execute as: Me* runs as the person who deployed it. Both of those are the old account
until you redo them, and the new deployment gets a **new URL**, which means every device must
reconnect.

### Before
1. In the old Sheet, note: the **pairing key**, the **web app URL**, the **trial end date**, every
   **Settings** row, and the **Devices** list.
2. On the shop tablet: Manager → **Sync now**, and check **Waiting to send: 0**. Anything still
   waiting after the move goes to the new Sheet only if the tablet is reconnected — it is not lost,
   but it is simpler to arrive at zero.
3. Confirm the new ShiftMate Gmail account exists, has a strong password and **2-step verification
   on**, and can sign in on the machine you are working at.

### The move
4. Share the Sheet with the ShiftMate account as **Editor** first, and check it can open
   *Extensions › Apps Script* and see the code.
5. **Transfer ownership** (Drive → the file → Share → the new account → Transfer ownership → accept
   in the new account). Transfer, not copy: it keeps the Time log, the Reports ledger, the Audit tab
   and the **Script Properties** — the pairing key, `PIN_SALT`, `DEVICE_PEPPER`, `FIRST_WEEK`,
   `TRIAL_END`, `DEVICES`, `MANAGER_DEVICE_LIMIT`. *(Verify in a scratch copy first that Script
   Properties survive; if they do not, §15 note A applies.)*
6. **In the OLD account, delete its triggers.** Apps Script → Triggers → delete `tick` and
   `onEditInstalled`. Each account sees only its own triggers, so if you skip this the old account
   keeps sending weekly reports **from the old address** and you will not see them listed anywhere.
7. In the **new** account: open the Sheet → *Extensions › Apps Script* → run **ShiftMate › Set up /
   repair sheets and timers**, and accept the authorisation prompts. This creates `tick` and
   `onEditInstalled` **as the new owner** and adds anything M6 introduced (the Devices tab, the new
   Settings rows).
8. **Deploy › New deployment › Web app**, *Execute as: Me*, *Who has access: Anyone*. This gives a
   **new /exec URL** — the old one stops being the one to use.
9. **ShiftMate › Set web app link…** and paste the new URL. It is saved only if it answers
   (`SM.describeHealthReply`), so a wrong paste fails here, not on the shop counter.
10. **ShiftMate › Show tablet connection details** — check the pairing key came across. If it did not
    (note A), one will have been made by *Set up / repair*; use the new one everywhere below.

### Reconnect the devices
11. **Shop tablet:** Manager → *Change connection* → the new link + the pairing key. The key is used
    once to get a token and is **not saved on the tablet** (Change A), so you will be asked for it
    again next time the admin screen is opened. It will meet the one-tablet rule against its own old
    registration — use **Replace shop tablet** on the admin screen, after checking the waiting count,
    and confirm.
12. **Each manager device:** create a fresh invite (**ShiftMate › Invite a manager device…**) and
    reconnect. Revoke the old rows from the Devices tab so the limit is not eaten by ghosts.
13. On each device, check the panel: Connection *Connected*, *Last sync* moving, *Trial* showing the
    right number of days.

### Settings, Drive and email
14. **Settings → Report email(s)** → the ShiftMate account (plus the shop owner, if that is the
    answer to §14.1).
15. **Settings → ShiftMate contact email / phone** → the new Gmail and your number. These are what a
    locked screen shows a stranded shop assistant, so get them right.
16. **Drive folder.** `DriveApp` now runs as the new account, so "ShiftMate weekly reports" is created
    **in the new account's Drive** on the first report. The old folder stays behind: move or copy the
    old reports across if you want one history, then check the new folder exists after step 18.
17. **Emails now come from the new account.** `MailApp` sends as the effective user. Warn the client
    that the sender changes, and ask them to mark it "not spam" once. The daily send quota is also
    per account — fine at one report a week.

### Prove it
18. **ShiftMate › Send a TEST report for this week now.** It must arrive **from the new address**,
    with a Drive link that opens **in the new account**, and the numbers must match what the Sheet
    shows.
19. Make one tap on the shop tablet and watch it reach the Time log; check **Tablet status** shows
    the tablet and each manager device with the right **Device type**.
20. Make one manager correction from a manager device and check the Audit row says
    `<manager name> (<device name>)`.
21. Wait a **quiet half hour** and confirm *Last seen* moves on its own (the rc3 heartbeat fix).

### Afterwards
22. In the **old** account: confirm Apps Script → Triggers is empty, then remove its access to the
    Sheet entirely.
23. **Change the pairing key** (`ShiftMate › Change pairing key…`) and reconnect the devices — the old
    key was known to the old setup. This also rotates **`PIN_SALT`** (Change A), so every device takes
    a fresh staff list on reconnecting and any hash cached from before the move is dead. Do it last,
    when everything else is proved working.
24. Turn `LEGACY_KEY_POSTS` off (§2.7) once every device reports the new app version.
25. Write the date of the move, the new URL and the new pairing key where you keep them — **never in
    a chat, an email or a screenshot** (`DECISIONS.md`).

**Note A — if Script Properties do not survive the transfer.** Then the pairing key, `PIN_SALT`,
`DEVICE_PEPPER`, `FIRST_WEEK`, `TRIAL_END` and `DEVICES` are gone and *Set up / repair* will make
fresh ones. Consequences: a new pairing key **and a new `PIN_SALT`** (every device reconnects and
takes a fresh staff list — steps 11–12 cover it), a new pepper (every token is void, which is the
same thing), `FIRST_WEEK` resets (so no report is sent for weeks before the move — check the Reports
tab before relying on that), the trial date must be re-entered, and every device re-enrols from
scratch. All recoverable, all tedious: which is why
step 1 says write them down and step 5 says test it on a scratch copy first.

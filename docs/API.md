# ShiftMate API (devices ↔ Google Apps Script web app)

Base URL: the web app URL from **ShiftMate › Show tablet connection details** (`https://script.google.com/macros/s/…/exec`).
The same menu shows the **pairing key** (8 digits). Both are typed into the tablet once, when it is connected —
the key is used to obtain a device token and is **never saved on the device** (`docs/M6-PLAN.md` "Change A").

Apps Script answers every request with a **302 redirect** to `script.googleusercontent.com`, whose response carries
`Access-Control-Allow-Origin: *`. Use `fetch(..., { redirect: 'follow' })` (the default). Never send custom headers.

Since **M6-0** every operation is a POST whose body is a plain JSON string, with every secret in the body and none
in a URL. The GET calls below still answer, for an app from 1.0.x that has not upgraded yet, and are turned off
with the `LEGACY_KEY_POSTS` script property.

## POST envelope (body = JSON string, sent as text/plain)
```json
{
  "op": "bootstrap",
  "requestId": "uuid",
  "token": "9c4e… (64 hex, issued by the server)",
  "device": "Shop tablet",
  "auth": { "empId": "E001", "pin": "481902" },
  "key": "12345678",
  "payload": { }
}
```
Success is `{ "ok": true, "op", "serverTime", "requestId", "data": { … } }`; failure is
`{ "ok": false, "op", "error": "<CODE>", "message": "<one plain sentence>", … }`.

| op | token | extra | device kinds | what it does |
|---|---|---|---|---|
| `health` | — | — | any | `{ok:true}` plus the shop name |
| `bootstrap` | yes | — | both | the staff list, today's taps, open shifts, the PIN policy |
| `events` | yes | — | **shop tablet only** | store taps (deduplicated) + heartbeat |
| `connectTablet` | — | `key`, `requestId` | — | issues this shop's one shop-tablet token |
| `claimTablet` | — | `key`, `requestId` | — | an upgraded 1.0.x tablet takes over its registration |
| `adminSignIn` | yes | `key` | both | the ShiftMate admin door, checked by the server |
| `managerSignIn` | yes | `auth` | both | verify a manager's PIN (3 strikes, 1 minute) |

Error codes: `BAD_JSON` · `BAD_OP` · `BAD_TOKEN` · `REVOKED` · `WRONG_DEVICE_KIND` · `BAD_KEY` · `BAD_PIN`
(+`triesLeft`) · `PIN_LOCKED` (+`lockedForMs`) · `PIN_LENGTH` · `NOT_MANAGER` · `NOT_FOUND` ·
`SHOP_TABLET_EXISTS` (+`existing`) · `DEVICE_LIMIT` · `FROZEN` (+`until`) · `BAD_REQUEST_ID` ·
`TRIAL_ENDED` (+`contact`, +`trial`).
A request with **no** `op` is the legacy tap batch and keeps the old strings `"bad key"` / `"bad json"`, which is
what 1.0.x's `friendlyError()` understands.

**Device tokens.** 64 hex characters, issued by `connectTablet`/`claimTablet`, shown to the device **once** and
stored server-side only as `sha256(DEVICE_PEPPER + ':' + token)`. One active **shop tablet** per shop, enforced by
the server; several **manager devices**, up to a limit set from the Sheet menu. Revoking one answers `REVOKED`,
never `BAD_TOKEN`, so the app can say what happened.

## POST `{op:'bootstrap', token}`
`data` is the same shape as the legacy GET below, plus:
```json
{
  "device": { "id": "D1", "kind": "shop_tablet", "name": "Shop tablet" },
  "policy": { "pinAlgo": "sha256-salt-v2", "pinSalt": "…32 hex…", "staffPinLength": 4,
              "managerPinLength": 6, "managerPinStrict": false, "managerDeviceLimit": 5 }
}
```
and each employee also carries `pinLength` (4 or 6 — what the keypad submits on) and `pinNeedsUpgrade`
(a manager still on a PIN from before M6).

## POST `{op:'events', token, device, events[], status{}}`
Exactly the legacy body without the `key`. The reply is
`data: { accepted, deferred, inserted, trial }`.

- `accepted` — ids the Sheet now holds, new **or already stored**. Delete exactly those locally.
- **`deferred`** — ids the Sheet refused because the tap was made after the trial ended. **Keep them,
  stop sending them**: do not delete (a deferred tap becomes payroll the day the shop licenses
  ShiftMate) and do not retry (re-sending every 30 seconds achieves nothing). They are released by a
  `bootstrap` that reports the shop unlocked. A tap made *before* the end date is accepted however
  late it syncs, because payroll belongs to the client whether or not they have paid.
- `status` may also carry `held`, how many of `pending` are waiting on the licence rather than Wi-Fi.

## The trial (M6a)
`bootstrap` carries a `trial` block; **no `trial` field at all means no limit**, so an older
deployment can never lock a device by accident:
```json
"trial": {
  "endDate": "2027-01-29",
  "endsAt": "2027-01-29T10:59:59.999Z",
  "daysLeft": 12,
  "locked": false,
  "lastWeek": false,
  "contact": { "name": "ShiftMate", "email": "…", "phone": "…" }
}
```
- The trial runs to the **end of `endDate` in shop time** — "ends on the 29th" means the 29th is a
  working day. The instant is computed once, in `SM.shopInstant`, which is why the tablet is sent
  `endsAt` rather than being asked to work it out.
- `contact` comes from the **ShiftMate contact email / phone** rows on the Settings tab, not from
  Report email(s): the report goes to the ShiftMate admin, the contact is what a stuck shop reads off
  a locked screen.
- A **manager write** after `endsAt` answers `TRIAL_ENDED` with `contact`. Reads, the heartbeat and
  every ShiftMate-admin operation still work, so a locked shop can still press Sync now and the
  admin can still connect a device or extend the trial.
- The weekly report, the updated report and the offline alert are **unaffected** by the trial.
- The tablet locks itself from the cached `endsAt`, with one exception: if it has not reached the
  Sheet for more than ten minutes it keeps taking taps for **48 hours** past the end date and warns
  managers (`docs/M6-PLAN.md` §3.4a). Those taps are stamped after `endsAt`, so the Sheet decides
  afterwards whether they count.

## GET `?key=<pairingKey>` — health check  *(legacy; also what Set web app link… calls)*
```json
{ "ok": true, "serverTime": "2026-12-24T01:00:00.000Z" }
```

## GET `?key=<pairingKey>&op=bootstrap` — *legacy, for an app from 1.0.x*
Call at start-up, every 10 minutes, and on the `online` event. Cache the result in IndexedDB.
Its `pinHash` is salted with the **pairing key** and `policy.pinAlgo` says `"sha256-v1"`; the POST above salts
with `PIN_SALT` and says `"sha256-salt-v2"`. The app reads `pinAlgo` and picks the matching verifier, which is
how the salt moved off the pairing key with no flag day.
```json
{
  "ok": true,
  "serverTime": "2026-12-24T01:00:00.000Z",
  "shopName": "Sunrise Café",
  "employees": [
    { "id": "E001", "name": "Aroha Ngata", "manager": true,  "pinHash": "9f2c…(64 hex)" },
    { "id": "E002", "name": "Ben Carter",  "manager": false, "pinHash": "…" }
  ],
  "today": [
    { "event_id": "uuid", "emp_id": "E001", "action": "in", "time": "2026-12-23T19:58:00.000Z" }
  ],
  "openShifts": [
    { "emp_id": "E005", "date": "2026-12-22" }
  ]
}
```
- Only **active** employees whose PIN the rules accept are returned: 4 digits for staff, 6 for a manager —
  and 4 for a manager too until `MANAGER_PIN_STRICT` is turned on, so upgrade day locks nobody out.
- `pinHash = lowercase hex SHA-256 of  salt + ":" + id + ":" + pin`, where the salt is `PIN_SALT`
  (`sha256-salt-v2`) or, for the legacy GET, the pairing key (`sha256-v1`). `PIN_SALT` is **not a secret** — it is
  sent to every device; rotating it (which `Change pairing key…` does) kills every cached hash at once.
- Test vector: key `12345678`, id `E001`, PIN `0420` → `e24ecf01b1efecdc2409ac58e97aaa0636e93a2303c082559af5f39b67dcd769`.
- `manager` is a boolean (Employees sheet "Manager" checkbox).
- `today` = taps already on the server for today (shop time). Merge with local unsynced events to show who is working.
- `openShifts` = shifts with no `out` on the **14 shop days before today**, oldest first — someone who forgot
  to clock out. Built from the Time log with the same `SM.buildShifts` the weekly report uses, so a time a
  manager adds or corrects in the Sheet closes the shift and it leaves the list by itself. Today is never in it.
  The tablet shows these to the manager only (it adds anything still in its own outbox). A reply with no
  `openShifts` field at all is an older deployment: the tablet then falls back to its own records and says so.

## POST with no `op` — *legacy tap batch, for an app from 1.0.x*
```json
{
  "key": "12345678",
  "device": "Shop tablet",
  "events": [
    { "event_id": "uuid", "emp_id": "E001", "action": "in", "tablet_time": "2026-12-23T19:58:00.000Z" }
  ],
  "status": { "pending": 0, "oldest": null, "persisted": true, "version": "1.0.0" }
}
```
Response:
```json
{ "ok": true, "accepted": ["uuid", "…"], "inserted": 1 }
```
- `action` ∈ `in`, `break_start`, `break_end`, `no_break`, `out`.
- `accepted` lists every event_id the server now holds (new **or already stored**). Delete exactly those locally.
- An event with an unknown `action` is listed in `accepted` but not stored (so it cannot block the outbox).
- `tablet_time` is written to the Time log **twice**: column E *Time* (what the report reads, and what a
  manager may correct) and the last column *Tablet time*, which nothing ever edits. A manager's correction
  takes its "Original value" from that second copy, because Apps Script gives the `onEdit` trigger no old
  value for a date cell (`docs/DECISIONS.md`). The API itself is unchanged.
- `device` and `status` update the **Tablet status** tab (used for the "tablet offline" email alert, 7 am–7 pm).
- `events: []` with `status` is a valid heartbeat.
- Errors: `{ "ok": false, "error": "bad key" | "bad json" }` → keep events, show "Connection problem" to the manager only.

## Next-action rules (tablet)
From the employee's events today (server `today` + local outbox, sorted by time), the last action decides:

| Last action today | Main button | Secondary |
|---|---|---|
| none, or `out` | **In** | — |
| `in` | **Start break** | **Clock out without a break** (→ confirm → `no_break` + `out`) |
| `break_start` | **End break** | — |
| `break_end` | **Out** | — |

A second shift on the same day after `out` is allowed (button shows **In** again).

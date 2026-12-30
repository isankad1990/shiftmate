# ShiftMate API (tablet ↔ Google Apps Script web app)

Base URL: the web app URL from **ShiftMate › Show tablet connection details** (`https://script.google.com/macros/s/…/exec`).
The same menu shows the **pairing key** (8 digits). Both are entered once on the tablet (manager screen).

Apps Script answers every request with a **302 redirect** to `script.googleusercontent.com`, whose response carries
`Access-Control-Allow-Origin: *`. Use `fetch(..., { redirect: 'follow' })` (the default). Never send custom headers.

## GET `?key=<pairingKey>` — health check
```json
{ "ok": true, "serverTime": "2026-12-24T01:00:00.000Z" }
```

## GET `?key=<pairingKey>&op=bootstrap`
Call at start-up, every 10 minutes, and on the `online` event. Cache the result in IndexedDB.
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
- Only **active** employees with a valid 4-digit PIN are returned.
- `pinHash = lowercase hex SHA-256 of  pairingKey + ":" + id + ":" + pin`.
- Test vector: key `12345678`, id `E001`, PIN `0420` → `e24ecf01b1efecdc2409ac58e97aaa0636e93a2303c082559af5f39b67dcd769`.
- `manager` is a boolean (Employees sheet "Manager" checkbox).
- `today` = taps already on the server for today (shop time). Merge with local unsynced events to show who is working.
- `openShifts` = shifts with no `out` on the **14 shop days before today**, oldest first — someone who forgot
  to clock out. Built from the Time log with the same `SM.buildShifts` the weekly report uses, so a time a
  manager adds or corrects in the Sheet closes the shift and it leaves the list by itself. Today is never in it.
  The tablet shows these to the manager only (it adds anything still in its own outbox). A reply with no
  `openShifts` field at all is an older deployment: the tablet then falls back to its own records and says so.

## POST (body = JSON string, sent as text/plain)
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

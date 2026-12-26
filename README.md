# ShiftMate

Simple offline-first tablet time clock for a small NZ shop, with a weekly Excel report emailed every Sunday 10 pm.

- `app/` — tablet PWA (built; see `docs/PLAN.md`, and `docs/DEPLOY.md` to put it on a tablet)
- `backend/` — Google Apps Script (bound to the owner's Google Sheet) + Node tests
- `poc/` — proof-of-concept of the offline outbox and sync (reference)
- `docs/` — API contract, UI spec, design mock-ups, build plan, deploy checklist, approved sample report

Start with `CLAUDE.md`.

# Deploying ShiftMate (M5a → M5b)

A step-by-step checklist for Isanka. Nothing here is automated: the backend is pasted into Apps Script
by hand and the app is dropped onto Netlify by hand, on purpose — one shop, one tablet, no build step.

Work top to bottom. Each step says **what to check** before moving on.
Never put a real pairing key in a file, a commit or a screenshot: it is the owner's master code.

---

## 1. Backend — paste into Apps Script, then deploy a NEW VERSION

The Apps Script project is **bound to the Google Sheet** (the "ShiftMate" test Sheet):
open the Sheet → **Extensions › Apps Script**.

**Files to paste** (replace the whole file contents; do not merge by hand):

| Repo file | Apps Script file | Changed in M5a? |
|---|---|---|
| `backend/Logic.gs` | `Logic.gs` | **yes** — new `SM.openShiftsBefore()` |
| `backend/Code.gs` | `Code.gs` | **yes** — `bootstrap` now returns `openShifts` |
| `backend/Report.gs` | `Report.gs` | no |
| `backend/TestData.gs` | `TestData.gs` | no (this file is deleted at hand-over, M6) |

Then **Save** (Ctrl+S). Saving is what the 15-minute `tick()` timer picks up.

**The web app does not follow a save.** It serves whichever *version* is deployed, so:

> **Deploy › Manage deployments › (the existing web app) › ✏️ Edit › Version: `New version` › Deploy**

Do **not** use "New deployment": that creates a second web app with a different `/exec` link, while the
tablet still talks to the old one.

**Check:** the dialog shows a higher version number and the web app link is **unchanged**
(the same `/macros/s/…/exec`). If the link changed, you made a new deployment — delete it and edit the
original one instead.

While the old version is still live the tablet keeps working: with no `openShifts` in the reply it falls
back to its own records and says so on the notice.

---

## 2. Backend — check `bootstrap` in a browser

Get the two values from the Sheet: **ShiftMate › Show tablet connection details** (web app link and the
8-digit pairing key).

Open this in a browser tab, with your own values in place of the placeholders:

```
https://script.google.com/macros/s/<DEPLOYMENT-ID>/exec?key=<PAIRING-KEY>&op=bootstrap
```

- `<DEPLOYMENT-ID>` — the long id from the web app link (everything between `/s/` and `/exec`).
- `<PAIRING-KEY>` — the 8 digits from the same dialog. **Do not save this URL anywhere.**

You will end up on `script.googleusercontent.com` (Apps Script always redirects) showing JSON like:

```json
{"ok":true,"serverTime":"…","shopName":"…","employees":[…],"today":[…],"openShifts":[]}
```

**Check, in order:**

1. `"ok":true` — if it reads `{"ok":false,"error":"bad key"}` the key is wrong, or this is the wrong Sheet.
2. **`openShifts` is there**, even as `[]`. If the field is missing, step 1's *New version* did not happen.
3. `employees` lists your staff, each with a 64-character `pinHash` and no PIN in plain text.
4. `today` holds today's taps only.

To watch `openShifts` do something, add an `in` row for **yesterday** with no Out (§4 step 8) and reload
the URL: that employee and date appear in the list.

---

## 3. App — drag and drop onto the EXISTING Netlify site

The app is plain files, with no build step. **Publish the `app/` folder itself** — not the repo root, not
a zip of the repo.

1. Make sure `app/js/version.js` holds the version you mean to ship (`APP_VERSION = '1.0.0-rc1'`).
   Bumping it *is* the release: the service worker builds its cache name from it (CLAUDE.md rule 9).
2. Netlify → log in → open the **existing** ShiftMate site. Do **not** use "Add new site": the tablet's
   home-screen icon points at the current address.
3. Open the site's **Deploys** tab. There is a drop zone for a folder near the deploy list (Netlify words it
   differently from one UI version to the next — it is the box that asks you to drag and drop your site
   folder).
4. Drag the **`app` folder** from Windows Explorer onto that drop zone and wait for the deploy to go green.

**Check:** open `https://<your-site>.netlify.app/` — the app appears (Home, or "Connect this tablet" in a
fresh browser). On a connected tablet the Manager panel's **App version** row reads **1.0.0-rc1**.

### 3b. Did `_headers` take effect?

`app/_headers` asks Netlify to keep three files out of a stale HTTP cache: `sw.js`, `js/version.js` and
`index.html`. If it is ignored, a tablet can keep running an old release for a long time.

Check the **`sw.js`** URL and look at the **`cache-control`** response header:

```
https://<your-site>.netlify.app/sw.js      →   cache-control: no-cache
```

Two ways to see it:

- **Browser:** open that URL, F12 → **Network** → reload → click the `sw.js` row → *Response headers*.
- **PowerShell:**
  ```powershell
  (Invoke-WebRequest -Uri "https://<your-site>.netlify.app/sw.js" -Method Head).Headers["Cache-Control"]
  ```

**Check:** `no-cache` is in there (Netlify may add `public` or an `etag` too — that is fine; what matters is
that it is not something like `max-age=31536000`). Then do the same for `/js/version.js`.
If it is missing, `_headers` did not reach the publish root — you dropped the wrong folder. The file must
sit beside `index.html` in whatever you published.

### 3c. Turn off the Netlify site toolbar

Netlify adds a floating badge/drawer to sites on some plans, and on a pinned shop tablet that is a stray
tap target. In the site's settings look for **Netlify drawer** (older UI: *Site toolbar*) and switch it
off — if you cannot find it, type "drawer" into the settings search.

**Check:** reload the app on the tablet; no Netlify badge in the corner.

---

## 4. Android emulator test script (Pixel Tablet, API 36)

Use **two test employees** from the Employees tab — called **A** and **B** below. Write their real ids,
names and PINs in here before you start:

| | Employee ID | Name | PIN |
|---|---|---|---|
| A | | | |
| B | | | |

(With `TestData.gs` loaded: A = `T01` "Test Aroha" PIN `1111`, B = `T02` "Test Ben" PIN `2222`.)

Start the AVD (Pixel Tablet, API 36), rotate to **landscape**, and keep the Sheet open on the desktop.

**1. Install**
1. Chrome on the emulator → `https://<your-site>.netlify.app/`.
2. Chrome **⋮ › Add to Home screen / Install app** → confirm.
3. Open ShiftMate from the **home-screen icon**, not from Chrome.
   *Check:* no address bar, landscape, the app fills the screen.

**2. First setup**
1. The app opens on **Connect this tablet**.
2. Paste the web app link, type the 8-digit pairing key (use **Show** to check it), device name
   `Emulator tablet`, then **Save and test**.
   *Check:* a green "Connected to <shop> · N people on the staff list", then Home with the staff tiles.
3. Open **Manager › Use pairing key** and enter the 8 digits.
   *Check:* Connection **Connected**, Last sync a moment ago, Waiting to send **0**,
   **Works without Wi-Fi: Yes**, App version **1.0.0-rc1**, and **no clock warning**.
   *Check in the Sheet:* the **Tablet status** tab has a row `Emulator tablet`, Last seen just now.

**3. A full shift (employee A)**
1. Tap A's tile → PIN → **In** → the confirmation shows the time → back to Home.
   *Check:* A's tile reads **Working · in <time>**.
2. Tap A → PIN → **Start break**. Again → **End break**. Again → **Out**.
   *Check:* the four steps on My day fill in as you go; after Out the tile reads **Finished · out <time>**.

**4. A no-break shift (employee B)**
1. Tap B → PIN → **In**.
2. Tap B → PIN → **Clock out without a break** → confirm.
   *Check:* B reads **Finished**, and in the Sheet B's `no_break` sits **1 ms before** the `out`.

**5. Airplane mode (the important one)**
1. Turn **airplane mode on** (quick settings, or `adb shell cmd connectivity airplane-mode enable` if that
   command exists on this image).
2. Within a few seconds the app shows the **offline banner**, and the footer shows the waiting count.
3. Record a whole shift for A with no Wi-Fi: In → Start break → End break → Out.
   *Check:* every tap is accepted instantly and shows on My day; the footer count grows.
4. **Close the app completely** (recents → swipe away, or Settings › Apps › ShiftMate › Force stop) and
   open it again from the home-screen icon, still in airplane mode.
   *Check:* it opens, Home draws, the staff list and today's taps are still there, and the waiting count is
   unchanged. This is what proves the tablet survives a restart with no Wi-Fi.
5. Turn **airplane mode off**.
   *Check:* within about 30 seconds the banner goes and the waiting count is back to **0**; the Manager
   panel's Last sync updates.

**6. The Time log in the Sheet**
*Check on the Time log tab:*
- one row per tap, in order, `Device` = `Emulator tablet`;
- the times are the **shop times you tapped** — not UTC, not an hour out;
- **no duplicate `event_id`** (sort by column A if you want to be sure) — that is what the outbox is for;
- A's offline shift arrived complete, timed when it was *tapped*, not when it synced.

**7. Tablet status**
*Check:* Waiting to send `0`, Oldest waiting empty, Storage protected, App version `1.0.0-rc1`.

**8. "Someone never clocked out" (new in M5a)**
1. In the Sheet, add a row by hand on the **Time log**: `Employee ID` = A's id, `Action` = `in`,
   `Time` = **yesterday** 09:00. Leave `event_id` empty — the script fills it in, along with the employee
   name, "Manual entry" and the audit trail.
   *Check:* the Time cell lines up right and reads like the other times in that column. If it stays
   left-aligned plain text, the Sheet did not understand it as a date — retype it in the same format the
   rows above use, or the report and `openShifts` will both ignore the row.
2. On the tablet: **Manager › Refresh staff list**.
   *Check:* the yellow notice names A and **yesterday's date**, and does **not** say "From this tablet's
   records" — that sentence only appears while the web app has not been redeployed.
3. Now type the missing `out` row for A at yesterday 17:00 and press **Refresh staff list** again.
   *Check:* the notice is gone.
4. *Check the staff screens:* A can still clock in normally today. An old open shift never blocks anyone.

**9. A TEST report**
1. Sheet → **ShiftMate › Send a TEST report for this week now**.
2. *Check* the email (the subject starts `[TEST]`) and the **Drive copy** in the folder named on Settings.
3. *Check inside the .xlsx:*
   - **Summary**: each employee's total hours matches the shifts you recorded;
   - the no-break shift shows **No break** in both break columns;
   - a shift with a missing time shows **No entry** and **Incomplete – No entry**, and is counted under
     "Need checking" in the email;
   - the row you corrected by hand in step 8 shows as **Edited by manager**, with the original value kept.

**10. Clean up**
- Delete the rows you added by hand in step 8 (a TEST report does not touch the Reports ledger, so nothing
  else needs undoing).
- If you loaded `TestData.gs`, run **`removeTestData`** from the Apps Script editor when you are finished.

---

## If something is wrong

| What you see | Where to look |
|---|---|
| `{"ok":false,"error":"bad key"}` | Wrong pairing key, or the web app link of a different Sheet. |
| `openShifts` missing from `bootstrap` | Step 1: *Manage deployments › Edit › New version* was skipped. |
| The tablet keeps the old version after a deploy | §3b: `cache-control: no-cache` on `sw.js` and `js/version.js` — and did `APP_VERSION` change? |
| "Could not reach that link" during setup | The link must start `https://script.google.com/macros/s/` and end `/exec` — not `/dev`, not the Sheet URL. |
| A clock warning on the Manager panel | The emulator's date/time is wrong. Fix it in Android settings, or taps are recorded at the wrong time. |
| A tap is on the tablet but not in the Sheet | Manager panel → Waiting to send / Oldest waiting, then **Sync now**. Nothing is lost: it waits in the outbox. |

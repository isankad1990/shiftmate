# Deploying ShiftMate (M5b)

A step-by-step checklist for Isanka. Nothing here is automated: the backend is pasted into Apps Script
by hand and the app is dropped onto Netlify by hand, on purpose — one shop, one tablet, no build step.

Work top to bottom. Each step says **what to check** before moving on.

> **The pairing key is the owner's master code.** Never type it into a chat, an email, a text message, a
> commit or a screenshot — with it, anyone can read the staff list and write taps into the Sheet. Read it
> off **ShiftMate › Show tablet connection details** and type it straight into the tablet.
> If it has been seen by someone who should not have it, replace it: **ShiftMate › Change pairing key…**
> (then reconnect each tablet, §5).

---

## 1. Backend — paste into Apps Script, then deploy a NEW VERSION

The Apps Script project is **bound to the Google Sheet** (the "ShiftMate" test Sheet):
open the Sheet → **Extensions › Apps Script**.

**Files to paste** (replace the whole file contents; do not merge by hand):

| Repo file | Apps Script file | Changed since the last paste? |
|---|---|---|
| `backend/Logic.gs` | `Logic.gs` | **yes** — `SM.originalValue()`, `SM.tabletTimeBackfill()`, `SM.describeHealthReply()` (M5b-2) |
| `backend/Code.gs` | `Code.gs` | **yes** — the **Tablet time** column, the rewritten `onEditInstalled`, a short *Set web app link…* error (M5b-2) |
| `backend/Report.gs` | `Report.gs` | no |
| `backend/TestData.gs` | `TestData.gs` | no (this file is deleted at hand-over, M6) |

**Copy each file with PowerShell, not by opening it in an editor** — and always with `-Encoding UTF8`:

```powershell
Get-Content backend\Logic.gs -Raw -Encoding UTF8 | Set-Clipboard
# paste into Logic.gs in the Apps Script editor (Ctrl+A, Ctrl+V), then the next file
Get-Content backend\Code.gs  -Raw -Encoding UTF8 | Set-Clipboard
```

> **`-Encoding UTF8` on every `Get-Content` in this file.** Windows PowerShell 5.1 defaults to the
> Windows-1252 code page, so a UTF-8 file comes back mis-decoded: `…` arrives as `â€¦` and `›` as `â€º`.
> These files are full of both, in the very alert text the owner reads. If you see `â€` anywhere in the
> Apps Script editor, the paste is wrong — redo it with `-Encoding UTF8`.

After pasting, reload the Sheet once (or run `onOpen` from the editor) so the ShiftMate menu is current.

Then **Save** (Ctrl+S). Saving is what the 15-minute `tick()` timer picks up.

**The web app does not follow a save.** It serves whichever *version* is deployed, so deploy one.

**The first time (this Sheet has never had a web app):**

> **Deploy › New deployment › ⚙️ (select type) › Web app**
> · Execute as: **Me** · Who has access: **Anyone** › **Deploy**

**Every time after that (a web app already exists — this is the M5a update):**

> **Deploy › Manage deployments › (the existing web app) › ✏️ Edit › Version: `New version` › Deploy**

Once a web app exists, do **not** use "New deployment" again: that makes a *second* web app with a
different `/exec` link, while the tablet still talks to the old one.

**Check:** the dialog shows a higher version number and the web app link is **unchanged**
(the same `/macros/s/…/exec`). If the link changed on an update, you made a new deployment — delete it and
edit the original one instead.

**Copy the Web app URL out of that dialog before you close it.** Step 1b needs it, and that dialog is the
only place Google shows it.

While the old version is still live the tablet keeps working: with no `openShifts` in the reply it falls
back to its own records and says so on the notice.

### 1a. Run *Set up / repair* — it adds the Tablet time column

The Time log has a new **last** column, **Tablet time** (column L): what the tablet recorded, written by
ShiftMate and never edited. It is what goes into *Original value* when a manager corrects a time, because
Google tells the script nothing about what a date cell held before an edit (§4.8).

> **ShiftMate › Set up / repair sheets and timers**

It only writes the header row and formats — **no row of data moves and no column shifts**. It also fills in
Tablet time for rows the tablet wrote that no manager has touched, so the column is useful on this Sheet's
existing history straight away. Rows a manager corrected, and rows typed in by hand, stay empty on purpose:
their Time cell is no longer what a tablet said.

**Check:** the Time log's column **L** reads *Tablet time*, with a note on the header cell saying not to
edit it; the rows the tablet sent now show a time there that matches column E.

### 1b. Tell the Sheet its own web app link

The Sheet cannot work this link out for itself. `ScriptApp.getService().getUrl()` — what *Show tablet
connection details* used to show — returns a **different `/exec` id** that answers
**"Sorry, unable to open the file"**: exactly the wrong link to hand a tablet. So the real one is pasted in
once and checked:

> **ShiftMate › Set web app link…** → paste the Web app URL from step 1 → **OK**

It is checked before it is saved: the link must look like `https://script.google.com/macros/s/…/exec`
(the same rule the tablet uses — no `/dev`, not the Sheet's own link) **and** answer `{"ok":true}` to a
health call carrying this Sheet's pairing key. Anything else is refused, with the exact answer that came
back, and **nothing is saved** — so the saved link is always one that works.

**Check:** **ShiftMate › Show tablet connection details** now shows that link together with the 8-digit
pairing key — the two values the tablet asks for in §4. If it instead tells you how to get the link, the
save did not happen; read the message it gave you and paste the link again.

Do this again after any deployment change that alters the link (a new deployment, or a deployment you
deleted and remade).

---

## 2. Backend — check `bootstrap` in a browser

Get the two values from the Sheet: **ShiftMate › Show tablet connection details** (the link you saved in
step 1b, and the 8-digit pairing key).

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
   If instead you get a Google error page ("Sorry, unable to open the file"), the link is not the live
   deployment's — go back to step 1b. (*Set web app link…* makes this same call for you, which is why it
   refuses a link like that.)
2. **`openShifts` is there**, even as `[]`. If the field is missing, step 1's *New version* did not happen.
3. `employees` lists your staff, each with a 64-character `pinHash` and no PIN in plain text.
4. `today` holds today's taps only.

To watch `openShifts` do something, add an `in` row for **yesterday** with no Out (§4 step 8) and reload
the URL: that employee and date appear in the list.

---

## 3. App — drag and drop onto the EXISTING Netlify site

The app is plain files, with no build step. **Publish the `app/` folder itself** — not the repo root, not
a zip of the repo.

1. Make sure `app/js/version.js` holds the version you mean to ship (`APP_VERSION = '1.0.0-rc2'`).
   Bumping it *is* the release: the service worker builds its cache name from it (CLAUDE.md rule 9).
2. Netlify → log in → **check the ShiftMate site is still in the account** and note its address. A site
   nobody has touched for a while may have been deleted, or sit under a different team than you remember.
   If it is gone you will have to add a new site, and its address changes — which means re-installing on
   the tablet (§4 step 1) and setting the link again on each tablet (Manager › Change connection).
3. **If the POC app is installed on the emulator, uninstall it first.** The POC was served from this same
   Netlify origin, so Chrome treats it as the same app: its old service worker, IndexedDB and home-screen
   icon are all still there, and you would be testing a mix of the two.
   Long-press the old icon → *Uninstall* (or Settings › Apps), then clear Chrome's data for that site
   (Chrome ⋮ › Settings › Site settings › All sites → the site → *Clear & reset*).
4. Open the **existing** ShiftMate site. Do **not** use "Add new site": the tablet's home-screen icon
   points at the current address.
5. Open the project's **Deploys** tab. In the current Netlify UI the drop zone is headed
   **"Drop files to deploy"** (older wording: "Drag and drop your site output folder here"). It sits under
   the deploy list; on a narrow window you may have to scroll past *Deploy settings* to reach it.
6. Drag the **`app` folder itself** from Windows Explorer onto that box — the folder, not the files inside
   it and not the repo root — and wait for the deploy to go green.

> **Never upload a zip made with PowerShell 5.1's `Compress-Archive`.** It writes the entry names with
> **backslashes** (`js\app.js`), which is not a legal zip path; Netlify then publishes one flat file called
> `js\app.js` and the browser's request for `/js/app.js` is a **404** — `index.html` loads and nothing
> works. Dropping the folder avoids the question entirely. (If a zip is ever unavoidable, make it with
> Explorer's *Send to › Compressed (zipped) folder*, and zip the **contents** of `app`, not `app` itself.)

**Check:** open `https://<your-site>.netlify.app/` — the app appears (Home, or "Connect this tablet" in a
fresh browser). On a connected tablet the Manager panel's **App version** row reads **1.0.0-rc2**.
Open `https://<your-site>.netlify.app/js/app.js` too: it must show JavaScript, not a 404 page.

### 3a. Make the project visible to the tablet (and only the previews private)

Netlify creates new projects **private** now, and a private project asks every visitor to log in — which a
shop tablet cannot do. Production therefore has to be public. The deploy previews do not, and they are the
copies nobody should stumble on.

> **Project configuration → (the project's) Manage → Who can see it → Customize**
> · set **Private**, then **Applies to: Previews only**

That leaves **production public and previews private**, which is what this app needs: the tablet loads the
live site with no login, and a preview URL asks for one.

**Check:** open the production address in an **incognito window** (Ctrl+Shift+N — no Netlify session there).
The app must appear with no login screen. If you are asked to log in, *Applies to* is still set to
everything; change it to *Previews only*.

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
  (Invoke-WebRequest -Uri "https://<your-site>.netlify.app/sw.js" -Method Head -UseBasicParsing).Headers["Cache-Control"]
  ```
  `-UseBasicParsing` matters on Windows PowerShell 5.1: without it the command can fail on a machine where
  Internet Explorer has never been set up.

**Check:** `no-cache` is in there (Netlify may add `public` or an `etag` too — that is fine; what matters is
that it is not something like `max-age=31536000`). Then do the same for `/js/version.js`.
If it is missing, `_headers` did not reach the publish root — you dropped the wrong folder. The file must
sit beside `index.html` in whatever you published.

### 3c. The "Powered by Netlify" badge in the corner

Netlify injects a floating **Powered by Netlify** badge into the bottom-right corner of every page of a
**public** project on a Free plan. Tapping it opens a Netlify card ("build your own project", "drop an
existing project onto Netlify") — on a pinned kiosk tablet that is a stray tap target over the app, and it
shows up inside the installed app too. Try to switch it off:

> **Project configuration → General → Powered by Netlify badge** → turn it off → **Save**
> (it takes effect on the next request; no redeploy needed)

**Done on this project (30 Dec 2026):** the setting was there and the badge is off. It reaches the tablet
with `APP_VERSION 1.0.0-rc3`, because the cached `index.html` still holds the old one — see below.

- **If the setting is there, that is the end of it.** Free teams created **before 30 October 2026** can turn
  it off on any project.
- **If it is locked**, this team was created on or after that date and the toggle needs a paid plan. The
  badge appears only on *public* projects — but production has to be public for the tablet (§3a), so that is
  not a way out. Read the options in `docs/DECISIONS.md` ("The Netlify badge") before changing anything.
- It is **not** the *Netlify Drawer*, which is a different thing (deploy previews only, free to disable
  under *Build & deploy → Deploy Previews*). Turning the drawer off does not remove this badge.

**One thing to know either way:** Netlify injects the badge into `index.html` as it serves it, and our
service worker caches `index.html`. A tablet that already cached a page **with** the badge keeps showing it
until the next `APP_VERSION` makes a fresh cache. So: switch the badge off *before* the deploy you want the
tablet to pick up, or bump `APP_VERSION` again afterwards.

**Check:** reload the app on the tablet after the next version lands — no badge in the corner.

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

*First:* if an older ShiftMate or POC icon is on the home screen, uninstall it and clear the site's data
(§3 step 3) — same origin, so Chrome treats the POC as this app.

1. Chrome on the emulator → `https://<your-site>.netlify.app/`.
2. Chrome **⋮ › Add to Home screen / Install app** → confirm.
3. Open ShiftMate from the **home-screen icon**, not from Chrome.
   *Check:* no address bar, landscape, the app fills the screen.

**2. First setup**
1. The app opens on **Connect this tablet**.
2. Paste the web app link and type the 8-digit pairing key — both from **ShiftMate › Show tablet
   connection details** (use **Show** to check the key) — device name `Emulator tablet`, then
   **Save and test**.
   *Check:* a green "Connected to <shop> · N people on the staff list", then Home with the staff tiles.
3. Open **Manager › Use pairing key** and enter the 8 digits.
   *Check:* Connection **Connected**, Last sync a moment ago, Waiting to send **0**,
   **Works without Wi-Fi: Yes**, App version **1.0.0-rc2**, and **no clock warning**.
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
- A's offline shift arrived complete, timed when it was *tapped*, not when it synced;
- **Tablet time** (column L) holds the same time as column E on every one of these rows — it is the copy
  that survives a manager's correction (§4.8 step 5).

**7. Tablet status**
*Check:* Waiting to send `0`, Oldest waiting empty, Storage protected, App version `1.0.0-rc2`.

**8. "Someone never clocked out", and the audit trail of a manager edit**

> **How to type a time into this Sheet.** The Sheet's locale wants **`m/d/yyyy h:mm`** —
> `12/29/2026 9:00` for 9 am on 29 December, **month first**, 24-hour clock. The column then *displays*
> it as `Mon 29 Dec 2026 9:00 AM`, which is not the format you type.
> A time typed the New Zealand way (`29/12/2026 9:00`) is stored as **text**, stays left-aligned, and both
> the weekly report and `openShifts` ignore the row. If that happens, retype it month-first — do not try
> to reformat the cell.

1. In the Sheet, add a row by hand on the **Time log**: `Employee ID` = A's id, `Action` = `in`,
   `Time` = **yesterday** 9:00 (typed `m/d/yyyy h:mm`, as above). Leave `event_id` empty — the script fills
   it in, along with the employee name, "Manual entry" and the audit trail.
   *Check:* the Time cell is **right-aligned** and reads like the other times in that column.
   *Check:* `Original value` reads **(added by manager)**, `Tablet time` (column L) stays **empty** — no
   tablet recorded this — and the **Audit** tab has a row whose `New value` shows the time you typed, not a
   blank.
2. On the tablet: **Manager › Refresh staff list**.
   *Check:* the yellow notice names A and **yesterday's date**, and does **not** say "From this tablet's
   records" — that sentence only appears while the web app has not been redeployed.
3. Now type the missing `out` row for A at yesterday 17:00 and press **Refresh staff list** again.
   *Check:* the notice is gone.
4. *Check the staff screens:* A can still clock in normally today. An old open shift never blocks anyone.
5. **Correct a real tap** (this is the M5b-2 fix). On a row the **tablet** sent in step 3 or 5, change the
   `Time` by a few minutes — say 3:12 PM to 3:15 PM.
   *Check on the Time log:* `Original value` shows the **old time in words** (`Wed 30 Dec 2026 3:12 PM`),
   not `(empty)`, and `Tablet time` still shows that same old time — it is where the original came from.
   *Check on the Audit tab:* the new row's `Field` reads e.g. *Out time*, `Old value` is that old time and
   `New value` is the **new** time. Neither may be blank. `Changed by` is the owner's email.
   *Check:* change the same cell a second time — `Original value` does **not** change (it keeps the first,
   genuine original), while the Audit tab gets a second row with the second change.

**9. A TEST report**
1. Sheet → **ShiftMate › Send a TEST report for this week now**.
2. *Check* the email (the subject starts `[TEST]`) and the **Drive copy** in the folder named on Settings.
3. *Check inside the .xlsx:*
   - **Summary**: each employee's total hours matches the shifts you recorded;
   - the no-break shift shows **No break** in both break columns;
   - a shift with a missing time shows **No entry** and **Incomplete – No entry**, and is counted under
     "Need checking" in the email;
   - the rows from step 8 show as **Edited by manager**, with the original value kept — including the real
     time correction from step 8.5, which used to come out blank.

**10. Clean up**
- Delete the rows you added by hand in step 8 (a TEST report does not touch the Reports ledger, so nothing
  else needs undoing).
- If you loaded `TestData.gs`, run **`removeTestData`** from the Apps Script editor when you are finished.

---

## 4a. Settings: the ShiftMate contact rows (M6a)

**ShiftMate contact email** and **ShiftMate contact phone** are what a device shows the shop when the
trial has ended. Fill both in before setting a trial date — *Set trial end date…* warns if they are
empty, but a warning does not help a stranded shop assistant.

**The phone number must be text, not a number.** Typed into a plain cell, `0284 555 010` is read as a
number and the leading zero is dropped — the cell then holds `284555010`, and that is what a locked
tablet would show. *Set up / repair* formats that one value cell as text, so anything typed from then
on keeps its zero.

> **If the cell already holds a number**, formatting it afterwards will not bring the zero back: the
> digit is gone. Retype the number with a **leading apostrophe** — `'0284 555 010` — which tells
> Sheets to store it as text. The apostrophe is not part of the value and is not shown in the cell.
> Check it on the Settings tab: the number should sit on the **left** of the cell (text) rather than
> the right (number).

---

## 5. If the pairing key has to be changed

Only when it has leaked (typed into a chat, emailed, photographed) or a tablet has been lost.

1. Sheet → **ShiftMate › Change pairing key…** → confirm. The new 8-digit key is shown straight away; read
   it off the screen (it is also on *Show tablet connection details* whenever you need it again).
2. On **every** tablet: **Manager › Change connection** → the same web app link → the new key →
   **Save and test**.

Between the two steps a tablet cannot reach the Sheet. Nothing is lost: staff keep tapping, the taps wait
in the tablet's outbox and are sent the moment it is reconnected. The Tablet status tab will report the
tablet offline until then (and may email an offline alert), and the staff PIN hashes change with the key,
so the tablet picks up a fresh staff list on reconnecting.

Since M6-0 this also rotates **`PIN_SALT`**, so every PIN hash cached on a device becomes useless — which
is the point if a tablet is missing. The full runbook for a stolen shop tablet is, in order:
**ShiftMate › Devices › Remove a device…** (its token stops working at once) → **Change pairing key…**
(the salt goes with it) → reset the manager PINs in the Employees tab.

**Check:** on each tablet, Manager shows Connection **Connected** and Waiting to send back at **0**, and
the Sheet's Tablet status row for it has a fresh *Last seen*.

---

## 5a. The Devices and Tablet status tabs after the M6-0 upgrade

**Both tabs keep themselves up to date.** ShiftMate rewrites the **Devices** tab every time a device
reports in — about every five minutes from an idle tablet — so *Last seen* and *App version* there are
live. **ShiftMate › Devices › Show devices** is only for looking now; you never have to run it to make
the tab correct. (Up to and including the first v6 deployment it *was* menu-refreshed, which is how the
tab came to sit there with two empty columns.)

**Tablet status heals itself.** A tablet that heartbeat before M6-0 wrote a row keyed by its Device
name, with no Device type and no Device id. The first M6 heartbeat **adopts that row** and fills the
two columns in. If your Sheet already has *two* rows for the same tablet — one frozen with blank
Device type/Device id, one live with `D1` — then:

- the next heartbeat deletes the stale one by itself, and
- **ShiftMate › Set up / repair sheets and timers** does it immediately, without waiting for one.

Run the repair after pasting this version, and check Tablet status has **one** row per device with
Device type and Device id filled in.

> A stale row is not cosmetic: before this fix it was hours old by definition, so the 7 am–7 pm offline
> check read it as a tablet that had gone missing and would have emailed you once about a tablet that
> was working perfectly well. Rows with no Device id are now ignored by that check whenever another row
> carries an id for the same name.

---

## 6. After the tablet has upgraded to 1.1.x: turn the legacy path off

Up to and including `1.0.0-rc3` the tablet signed its POSTs with the pairing key in the body and read the
staff list with `GET ?key=…`. The Sheet still answers both, so an upgrade can never lock a shop out — but
they are a way in that no current app needs, so they get turned off once they are no longer used.

1. Watch the **Devices** tab after the tablet has run `1.1.x` with Wi-Fi: there should be exactly one row,
   `D1`, type **Shop tablet**, with **Pre-token** *empty*. "Pre-token: yes" means it has not claimed its
   registration yet — give it a minute with Wi-Fi, or open *Manager* and press **Sync now**.
2. Check the Manager panel on the tablet: **Connected as** should read *ShiftMate device D1*, not
   "Older setup — will register itself".
3. Then, in the Apps Script editor: **Project Settings › Script Properties** → set **`LEGACY_KEY_POSTS`**
   to `off`. One constant, no redeploy needed (the web app reads it per request).
4. Check that the tablet still syncs — press **Sync now** and watch *Last seen* move. If it does not, set
   the property back to `on` and find out why before trying again.

With it off, a `GET ?key=…&op=bootstrap` and a key-signed POST both answer `{"ok":false,"error":"bad key"}`.
The plain health check (`GET ?key=…`) keeps working either way, because *Set web app link…* uses it.

---

## If something is wrong

| What you see | Where to look |
|---|---|
| `{"ok":false,"error":"bad key"}` | Wrong pairing key, or the web app link of a different Sheet. |
| "Sorry, unable to open the file" on the link | Not the live deployment's link. Take it from Deploy › Manage deployments and redo step 1b. |
| *Show tablet connection details* explains how to get the link instead of showing one | Nothing is saved yet: step 1b. It never guesses the link. |
| *Set web app link…* refuses the link | The message is one sentence starting with the HTTP code. `HTTP 200 — a Google web page came back` = not the live deployment; `bad key` = another Sheet's web app; `HTTP 403` = access is not "Anyone"; `HTTP 404` = nothing is deployed there. |
| `Original value` reads `(not recorded)` after a time edit | That row has no **Tablet time**: it was written before §1a ran, or a manager typed it by hand. Rows the tablet has sent since §1a all have one. |
| The Audit tab's `Old value` / `New value` are blank | The pasted `Code.gs` is older than M5b-2, or *Set up / repair* (§1a) has not run, so there is no Tablet time column to read. |
| `/js/app.js` is a 404 but `index.html` loads | A zip made with `Compress-Archive` was uploaded. Drop the **`app` folder** instead (§3). |
| Netlify asks the tablet to log in | The project is private for production as well as previews: §3a, *Applies to: Previews only*. |
| A "Powered by Netlify" badge in the corner | §3c — turn it off if this Free team can, and remember the cached `index.html` keeps it until the next `APP_VERSION`. |
| `openShifts` missing from `bootstrap` | Step 1: *Manage deployments › Edit › New version* was skipped. |
| Two Tablet status rows for one tablet, one frozen with blank Device type/Device id | A Sheet that heartbeat between the first v6 deployment and this version. The next heartbeat heals it; **Set up / repair** heals it now (§5a). |
| Devices shows a device but Last seen / App version are empty | It has not reported in since it was registered. From the first v6 deployment the tab was only refreshed by the menu; since this version it is rewritten on every heartbeat (§5a). |
| An offline-alert email about a tablet that is plainly working | A stale blank-id Tablet status row (§5a). Run **Set up / repair**; the check now ignores such rows. |
| The tablet keeps the old version after a deploy | §3b: `cache-control: no-cache` on `sw.js` and `js/version.js` — and did `APP_VERSION` change? |
| "Could not reach that link" during setup | The link must start `https://script.google.com/macros/s/` and end `/exec` — not `/dev`, not the Sheet URL. |
| A clock warning on the Manager panel | The emulator's date/time is wrong. Fix it in Android settings, or taps are recorded at the wrong time. |
| A locked tablet shows a phone number with no leading zero | §4a — the cell held a number. Retype it with a leading apostrophe and run *Set up / repair* so it stays text. |
| A tap is on the tablet but not in the Sheet | Manager panel → Waiting to send / Oldest waiting, then **Sync now**. Nothing is lost: it waits in the outbox. |
| "This shop already has a shop tablet" when connecting | The licence is one shop tablet per Sheet. The message names the one holding the slot and what it still has waiting; remove it with **ShiftMate › Devices › Remove a device…** only once you are sure those taps are either synced or lost on purpose. |
| "ShiftMate removed this device" on the tablet | Its token was revoked in **Devices**. Connect it again (Manager › Change connection). It kept every tap it was holding. |
| "This device is not connected to ShiftMate" | The tablet's token is not in the registry — usually the Sheet was replaced or its properties were cleared. Connect it again with the pairing key. |
| The ShiftMate admin door says "Could not reach…" | Since M6-0 the pairing key is checked by the Sheet, so that door needs Wi-Fi. Use a manager's own PIN to open the panel offline. |
| A manager cannot sign in after the upgrade | Their PIN is still 4 digits, which is fine (the app nags but allows it) **unless** `MANAGER_PIN_STRICT` is `true`. Either set a 6-digit PIN in the Employees tab, or remove that property. |
| "Too many wrong tries" on the pairing key | Five wrong keys in fifteen minutes freezes it for fifteen, and emails the report address. Wait it out. |

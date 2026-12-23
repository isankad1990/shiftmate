"""End-to-end test of the proof-of-concept in headless Chromium.

Servers:
  :8800  the PWA (localhost = secure context, so the service worker and IndexedDB behave as on HTTPS)
  :8801  fake Apps Script /exec: POST and GET reply 302 -> :8802 (like script.google.com)
  :8802  fake googleusercontent echo: returns the JSON with Access-Control-Allow-Origin: *

Scenario:
  1 connect      2 tap online          3 go offline + reload the app (must still open)
  4 tap twice offline (nothing reaches the server)   5 back online -> auto sync
  6 server writes the row but the reply is lost -> tablet re-sends -> no duplicate row
"""
import functools
import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

APP_DIR = "/home/claude/shiftmate/poc/app"
KEY = "12345678"
SHEET = []                 # rows: event_id, employee, action, tablet_time
REPLIES = {}               # token -> json body
STATE = {"lose_next_reply": False, "posts": 0}


class FakeExec(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def _redirect(self, body):
        token = uuid.uuid4().hex
        REPLIES[token] = body
        self.send_response(302)
        self.send_header("Location", f"http://127.0.0.1:8802/echo?t={token}")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

    def do_GET(self):
        q = parse_qs(urlparse(self.path).query)
        ok = q.get("key", [""])[0] == KEY
        self._redirect({"ok": ok, "rows": len(SHEET)} if ok else {"ok": False, "error": "bad key"})

    def do_POST(self):
        STATE["posts"] += 1
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode())
        if body.get("key") != KEY:
            return self._redirect({"ok": False, "error": "bad key"})
        have = {r[0] for r in SHEET}
        accepted, inserted = [], 0
        for ev in body["events"]:
            accepted.append(ev["event_id"])
            if ev["event_id"] in have:
                continue
            have.add(ev["event_id"])
            SHEET.append((ev["event_id"], ev["employee"], ev["action"], ev["tablet_time"]))
            inserted += 1
        if STATE["lose_next_reply"]:          # row is written, but the tablet never hears back
            STATE["lose_next_reply"] = False
            self.send_response(500)
            self.end_headers()
            return
        self._redirect({"ok": True, "accepted": accepted, "inserted": inserted})


class FakeEcho(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self):
        t = parse_qs(urlparse(self.path).query)["t"][0]
        data = json.dumps(REPLIES.pop(t)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def serve(port, handler):
    s = ThreadingHTTPServer(("127.0.0.1" if port != 8800 else "localhost", port), handler)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s


def main():
    serve(8800, functools.partial(Quiet, directory=APP_DIR))
    serve(8801, FakeExec)
    serve(8802, FakeEcho)
    results = []

    def check(name, cond, detail=""):
        results.append((name, cond))
        print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""))

    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        console = []
        page.on("console", lambda m: console.append(m.text))
        page.goto("http://localhost:8800/")

        # 1 connect
        page.fill("#url", "http://127.0.0.1:8801/exec")
        page.fill("#key", KEY)
        page.click("#save")
        page.wait_for_selector("#app:not(.hidden)")
        check("1 connects to the (fake) Apps Script across origins", True)
        page.wait_for_function("navigator.serviceWorker.controller !== null || (location.reload(), false)", timeout=10000)
        page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=10000)

        # 2 tap online
        page.click("[data-action=in]")
        page.wait_for_function("document.getElementById('pending').textContent === '0'")
        page.wait_for_timeout(300)
        check("2 online tap reaches the sheet", len(SHEET) == 1, f"rows={len(SHEET)}")

        # 3 offline + reload: the app must still open from the service worker cache
        ctx.set_offline(True)
        page.reload()
        page.wait_for_selector("#app:not(.hidden)", timeout=10000)
        check("3 app opens with no network (service worker)", page.inner_text("#net").startswith("Offline"),
              page.inner_text("#net"))

        # 4 two taps offline: saved on the tablet, nothing on the server
        page.select_option("#who", "Test Person B")
        page.click("[data-action=in]")
        page.click("[data-action=break_start]")
        page.wait_for_function("document.getElementById('pending').textContent === '2'")
        check("4 offline taps wait in the outbox", len(SHEET) == 1, f"pending=2, rows={len(SHEET)}")

        # 4b reload again while offline: the outbox survives
        page.reload()
        page.wait_for_function("document.getElementById('pending').textContent === '2'", timeout=10000)
        check("4b outbox survives an app restart while offline", True)

        # 5 back online: syncs by itself
        ctx.set_offline(False)
        page.wait_for_function("document.getElementById('pending').textContent === '0'", timeout=15000)
        page.wait_for_timeout(300)
        check("5 back online -> outbox sent automatically", len(SHEET) == 3, f"rows={len(SHEET)}")

        # 6 lost reply: server stores the row, tablet doesn't get the answer and re-sends
        STATE["lose_next_reply"] = True
        page.click("[data-action=break_end]")
        page.wait_for_timeout(1500)
        pending_after_lost = page.inner_text("#pending")
        page.click("#sync")
        page.wait_for_function("document.getElementById('pending').textContent === '0'", timeout=10000)
        page.wait_for_timeout(300)
        ids = [r[0] for r in SHEET]
        check("6 lost reply -> tablet keeps the event and re-sends", pending_after_lost == "1",
              f"pending after lost reply={pending_after_lost}")
        check("6 re-send does not create a duplicate row", len(ids) == len(set(ids)) == 4,
              f"rows={len(ids)}, unique={len(set(ids))}, posts={STATE['posts']}")

        print("INFO 7 storage persistence (only granted once the app is installed): " + page.inner_text("#persist"))
        page.screenshot(path="/home/claude/shiftmate/poc/test/poc_screen.png")
        browser.close()

    print("\nSheet rows:")
    for r in SHEET:
        print("  ", r[0][:8], r[1], r[2])
    print(f"\n{sum(c for _, c in results)}/{len(results)} checks passed")


if __name__ == "__main__":
    main()

"""Write the JS report models to .xlsx (as the Apps Script export would), recalculate, and
check every paid-hours cell and the Summary totals against the JS calculation.

Two weeks are checked, both written by `node --test backend/test/`:
  model_sample.json    — the sample week, whole-minute taps
  model_evidence.json  — the TEST report week of 28 Dec 2026, taps with seconds. Its numbers
                         (0.12 / 0.02 / 0.47, total 0.61) only come out of the real formulas if
                         the Daily log cells hold times floored to the minute, so this is the
                         spreadsheet's own answer to docs/DECISIONS.md "Whole minutes".
"""
import json
import subprocess
import sys
from datetime import date, datetime
from zoneinfo import ZoneInfo

from openpyxl import Workbook, load_workbook
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font, PatternFill

HERE = __import__("os").path.dirname(__import__("os").path.abspath(__file__))
import os
RECALC = os.environ.get("RECALC_PY", "")  # path to a LibreOffice recalc script; see docs/TESTING.md
NZ = ZoneInfo("Pacific/Auckland")
FMT = {"h:mm am/pm": "h:mm AM/PM", "ddd d mmm yyyy": "ddd d mmm yyyy",
       "ddd d mmm yyyy h:mm am/pm": "ddd d mmm yyyy h:mm AM/PM", "0.00": "0.00"}
MODELS = ["model_sample.json", "model_evidence.json"]


def write_xlsx(model, out):
    wb = Workbook()
    wb.remove(wb.active)
    for m in model["sheets"]:
        ws = wb.create_sheet(m["name"])
        for r, row in enumerate(m["rows"], 1):
            for c, x in enumerate(row, 1):
                if not x:
                    continue
                v = x.get("v")
                if isinstance(v, dict) and "$t" in v:
                    v = datetime.fromisoformat(v["$t"].replace("Z", "+00:00")).astimezone(NZ).replace(tzinfo=None)
                elif isinstance(v, dict) and "$day" in v:
                    v = date.fromisoformat(v["$day"])
                cell = ws.cell(row=r, column=c, value=v)
                cell.font = Font(name="Arial", size=x.get("size", 10), bold=x.get("bold", False),
                                 italic=x.get("italic", False), color=(x.get("fc") or "#000000").lstrip("#"))
                if x.get("bg"):
                    cell.fill = PatternFill("solid", fgColor=x["bg"].lstrip("#"))
                if x.get("fmt"):
                    cell.number_format = FMT.get(x["fmt"], x["fmt"])
                if x.get("note"):
                    cell.comment = Comment(x["note"], "ShiftMate")
                cell.alignment = Alignment(horizontal=x.get("align", "left"), vertical="center", wrap_text=x.get("wrap", False))
        for g in m.get("merges", []):
            ws.merge_cells(start_row=g[0], start_column=g[1], end_row=g[0] + g[2] - 1, end_column=g[1] + g[3] - 1)
        for i, w in enumerate(m["widths"], 1):
            ws.column_dimensions[chr(64 + i)].width = w
    wb.save(out)


def check(model, expected, out):
    """Recalculate `out` and compare every paid-hours cell and the Summary totals with the JS."""
    res = json.loads(subprocess.run([sys.executable, RECALC, out, "60"], capture_output=True, text=True).stdout)
    print("recalc:", res["status"], "formulas:", res["total_formulas"], "errors:", res["total_errors"])

    wb = load_workbook(out, data_only=True)
    dl, sm = wb["Daily log"], wb["Summary"]
    first, last = model["dailyLogRange"]
    ok = True
    for i, e in enumerate(expected):
        r = first + i
        got = dl.cell(r, 9).value
        want = e["paid"] if e["paid"] is not None else "Not calculated"
        match = (abs(got - want) < 0.005) if isinstance(want, float) else got == want
        status_ok = dl.cell(r, 10).value == e["status"]
        ok &= match and status_ok
        shown = " ".join(str(dl.cell(r, c).value) for c in (4, 5, 6, 7))
        print(("OK  " if match and status_ok else "BAD ") +
              f"{e['date']} {e['emp']}: paid={got!r} want={want!r} status={dl.cell(r, 10).value} · shows {shown}")

    tot_paid = sum(e["paid"] for e in expected if e["paid"] is not None)
    inc = sum(1 for e in expected if e["status"].startswith("Incomplete"))
    r = 6
    while sm.cell(r, 1).value != "Total":
        r += 1
    got_paid, got_inc, got_days = sm.cell(r, 9).value, sm.cell(r, 5).value, sm.cell(r, 3).value
    print(f"Summary total paid={got_paid} want={round(tot_paid, 2)} · incomplete={got_inc} want={inc} · days={got_days} want={len(expected)}")
    ok &= abs(got_paid - tot_paid) < 0.005 and got_inc == inc and got_days == len(expected) and res["total_errors"] == 0
    return bool(ok)


all_ok = True
for name in MODELS:
    # encoding spelt out: the model carries −, · and – and Windows would otherwise read it as cp1252
    data = json.load(open(f"{HERE}/{name}", encoding="utf-8"))
    model, expected = data["model"], data["expected"]
    out = f"{HERE}/report_from_{name.replace('model_', '').replace('.json', '')}.xlsx"
    write_xlsx(model, out)
    print(f"\n=== {name} -> {os.path.basename(out)} ===")
    if not RECALC or not os.path.exists(RECALC):
        print("RECALC_PY not set: formulas written but not recalculated (skipping value checks).")
        continue
    all_ok &= check(model, expected, out)

if not RECALC or not os.path.exists(RECALC):
    sys.exit(0)
print("\nALL CHECKS PASSED" if all_ok else "\nSOME CHECKS FAILED")
sys.exit(0 if all_ok else 1)

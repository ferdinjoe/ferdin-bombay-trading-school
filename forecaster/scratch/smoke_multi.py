# Executes every code cell of the notebook source in one shared namespace, no Jupyter needed.
# Magics are stripped with the same depth-aware rule as check_cells.py, plots go to Agg, and
# display() just prints the shape so a table bug still surfaces. Run from a scratch cwd so the
# artifacts cell cannot overwrite the real artifacts with a cheap 2-epoch model.
import os
import sys
import traceback

SRC = os.path.abspath(sys.argv[1])
os.environ.setdefault("MPLBACKEND", "Agg")

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd


def split(text):
    chunks, is_md, cur = [], None, []
    for line in text.splitlines():
        if line.startswith("# %%"):
            if cur:
                chunks.append((is_md, "\n".join(cur)))
            is_md = "[markdown]" in line
            cur = []
        else:
            cur.append(line)
    if cur:
        chunks.append((is_md, "\n".join(cur)))
    return chunks


def strip_magics(text):
    lines, depth = [], 0
    for raw in text.split("\n"):
        if depth == 0 and raw.lstrip().startswith("%"):
            lines.append("")
        else:
            lines.append(raw)
        j = 0
        while j < len(raw):
            c = raw[j]
            if c in "\"'":
                quote = c
                if raw[j:j + 3] == quote * 3:
                    j += 3
                    end = raw.find(quote * 3, j)
                    j = len(raw) if end < 0 else end + 3
                    continue
                j += 1
                while j < len(raw) and raw[j] != quote:
                    j += 2 if raw[j] == "\\" else 1
                j += 1
                continue
            if c == "#" and depth == 0:
                break
            depth += 1 if c in "([{" else (-1 if c in ")]}" else 0)
            j += 1
    return "\n".join(lines)


def display(obj):
    if isinstance(obj, pd.DataFrame):
        print("[display] DataFrame", obj.shape, "|", ", ".join(map(str, list(obj.index)[:6])))
        print(obj.head(3).to_string())
    else:
        print("[display]", type(obj).__name__)


ns = {"__name__": "__cellmain__", "display": display}
fails = 0
for k, (md, body) in enumerate(split(open(SRC, encoding="utf-8").read())):
    if md or not body.strip():
        continue
    try:
        exec(compile(strip_magics(body), "cell%d" % k, "exec"), ns)
    except SystemExit:
        raise
    except BaseException:
        fails += 1
        print("\n### CELL %d FAILED ###" % k)
        traceback.print_exc()
        break
print("\nsmoke done | cells run:", k + 1, "| failures:", fails)
print("TICKERS ->", [r["ticker"] for r in ns.get("RESULTS", [])])
print("FAILED  ->", ns.get("FAILED", {}))
if "summary" in ns:
    print(ns["summary"].to_string())
sys.exit(1 if fails else 0)

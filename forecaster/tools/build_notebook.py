# Builds stock_lstm_forecaster.ipynb from a single cell source file.
# Cells are separated by lines starting with "# %%"; "# %% [markdown]" marks prose.
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "notebook_cells.py.txt")
OUT = os.path.join(HERE, "..", "stock_lstm_forecaster.ipynb")

with open(SRC, "r", encoding="utf-8") as fh:
    blob = fh.read()

parts = re.split(r"^# %%( \[markdown\])?\n", blob, flags=re.M)
# re.split with a group yields: [pre, marker, body, marker, body, ...]
head = parts[0]
cells_src = list(zip([None] + parts[1::2], parts[2::2])) if False else None

cells = []
chunks = []
current_is_md = None
current_lines = []
for line in blob.splitlines():
    if line.startswith("# %%"):
        if current_lines:
            chunks.append((current_is_md, "\n".join(current_lines).strip("\n")))
        current_is_md = "[markdown]" in line
        current_lines = []
    else:
        current_lines.append(line)
if current_lines:
    chunks.append((current_is_md, "\n".join(current_lines).strip("\n")))

for is_md, text in chunks:
    text = text.replace("\r\n", "\n")
    if is_md:
        cells.append({
            "cell_type": "markdown",
            "metadata": {},
            "source": text.splitlines(keepends=True),
        })
    else:
        cells.append({
            "cell_type": "code",
            "execution_count": None,
            "metadata": {},
            "outputs": [],
            "source": text.splitlines(keepends=True),
        })

nb = {
    "cells": cells,
    "metadata": {
        "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        "language_info": {"name": "python", "version": "3.12"},
    },
    "nbformat": 4,
    "nbformat_minor": 5,
}

# strip the trailing newline artifact on the last line of each source
for cell in cells:
    src = cell["source"]
    if src and not src[-1].endswith("\n"):
        src[-1] = src[-1] + "\n" if len(src) > 1 else src[-1]

with open(OUT, "w", encoding="utf-8") as fh:
    json.dump(nb, fh, indent=1, ensure_ascii=False)
    fh.write("\n")

print("cells:", len(cells))
print("markdown:", sum(1 for c in cells if c["cell_type"] == "markdown"))
print("wrote:", os.path.normpath(OUT))

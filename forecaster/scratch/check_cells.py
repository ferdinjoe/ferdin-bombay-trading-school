# Splits the cell source exactly like build_notebook.py, then per code cell:
#   1. ast.parse  -> syntax
#   2. every "<str literal>" % args  -> specifier count vs argument count
# The second check is the one that matters here: a mismatched format string is legal Python
# and only raises halfway through a ten-minute notebook run.
import ast
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "notebook_cells.py.txt")

blob = open(SRC, "r", encoding="utf-8").read()
chunks, is_md, cur = [], None, []
for line in blob.splitlines():
    if line.startswith("# %%"):
        if cur:
            chunks.append((is_md, "\n".join(cur)))
        is_md = "[markdown]" in line
        cur = []
    else:
        cur.append(line)
if cur:
    chunks.append((is_md, "\n".join(cur)))

SPEC = re.compile(r"%[-+ #0]*(?:\*|\d+)?(?:\.(?:\*|\d+))?[hlL]?([diouxXeEfgGn%scra])")


def n_specs(s):
    return len([m for m in SPEC.findall(s) if m != "%"])


def strip_magics(text):
    # Blank IPython magics for the parser only. A line whose lstrip() starts with "%" is a
    # magic ONLY at paren-depth zero - the same shape also closes a "% (a, b)" format call, so
    # counting brackets outside strings is what keeps this from eating real code.
    lines, depth = [], 0
    for raw in text.split("\n"):
        head = raw.lstrip()
        if depth == 0 and head.startswith("%"):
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


bad = 0
for i, (md, text) in enumerate(chunks):
    if md:
        continue
    try:
        tree = ast.parse(strip_magics(text))
    except SyntaxError as exc:
        bad += 1
        print("SYNTAX  cell %d line %s: %s" % (i, exc.lineno, exc.msg))
        print("         >", (exc.text or "").strip()[:130])
        continue
    for node in ast.walk(tree):
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod) \
                and isinstance(node.left, ast.Constant) and isinstance(node.left.value, str):
            fmt = node.left.value
            if isinstance(node.right, ast.Tuple):
                nargs = len(node.right.elts)
            elif isinstance(node.right, ast.Constant) and isinstance(node.right.value, (int, float, str)):
                nargs = 1
            else:
                nargs = -1          # variable/lambda arg list, cannot count statically
            have = n_specs(fmt)
            if nargs >= 0 and have != nargs:
                bad += 1
                print("FORMAT  cell %d line %d: %d specifiers, %d args -> %s"
                      % (i, node.lineno, have, nargs, fmt[:110]))
    # a "%%" inside a string that is never % -formatted shows up on screen as two signs
    fmt_left = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod) \
                and isinstance(node.left, ast.Constant):
            fmt_left.add(id(node.left))
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and "%%" in node.value \
                and id(node) not in fmt_left:
            print("LITERAL cell %d line %d: '%%%%' in an unformatted string -> %s"
                  % (i, node.lineno, node.value[:90]))

print("cells:", len(chunks), "| code cells:", sum(1 for m, _ in chunks if not m), "| problems:", bad)

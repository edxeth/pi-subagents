#!/usr/bin/env python3
"""Summarizes the final-matrix evidence: one line per run directory and per scenario.

Usage: collect.py [root]  (default: the folder of this file)
For each run.txt: exit code, seconds, PASS/FAIL line counts. For each summary.json:
outcome, checks passed/total, pair classifications, and recorded (not asserted) entries.
"""
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).parent)

for run in sorted(root.rglob("run.txt")):
    text = run.read_text(errors="replace")
    rel = run.parent.relative_to(root)
    ex = re.search(r"^exit (\d+) seconds (\d+)", text, re.M)
    passes = len(re.findall(r"^\s*PASS ", text, re.M))
    fails = len(re.findall(r"^\s*FAIL \[?", text, re.M))
    summary = re.search(r"^(\d+)/(\d+) checks passed", text, re.M)
    counts = f"{summary.group(1)}/{summary.group(2)}" if summary else f"pass-lines {passes}, fail-lines {fails}"
    print(f"RUN {rel}: exit {ex.group(1) if ex else '?'}, {ex.group(2) if ex else '?'} s, {counts}")

    for s in sorted(run.parent.glob("evidence/**/summary.json")):
        d = json.loads(s.read_text())
        checks = d.get("checks", [])
        asserted = [c for c in checks if "ok" in c and not c.get("recorded")]
        ok = sum(1 for c in asserted if c["ok"])
        cls = d.get("classification") or d.get("classifications") or {}
        kinds = ", ".join(f"{k}={v.get('kind') if isinstance(v, dict) else v}" for k, v in cls.items())
        label = s.parent.relative_to(run.parent / "evidence")
        print(f"  {label}: {d.get('outcome')} {ok}/{len(asserted)} checks, {d.get('seconds', '?')} s; {kinds}")
        for c in checks:
            if "recorded" in c:
                value = c["recorded"]
                print(f"    recorded: {c.get('name')} = {json.dumps(value)[:220]}")
        for c in asserted:
            if not c["ok"]:
                print(f"    FAILED: {c['name']} ({str(c.get('detail', ''))[:200]})")

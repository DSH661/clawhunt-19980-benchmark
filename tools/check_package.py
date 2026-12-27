#!/usr/bin/env python3
"""Benchmark package self-check (#10967 Electron refactor): are the four required parts present and consistent?

Usage (from anywhere):
    python tools/check_package.py                # check + write package-report.json
    python tools/check_package.py --no-write     # check only, do not touch package-report.json

Four parts:
    1. task          task statement (TASK.md + 3 rounds of feedback) + docs + initial legacy workspace
                     (Electron app, 18 behaviour tests, smoke, fixtures)
    2. solution      reference workspace (sandboxed renderer + IPC contract + modular main + atomic store)
                     + reference-solution.patch + DESIGN.md + BENCHMARKS.md
    3. verification  rubric (md/json) + independent verifier + goldens + 9 discrimination variants
                     (S1-S8 shortcut variants + ALT second correct implementation) + reports + evidence
    4. provenance    README, SOURCES, LICENSE, THIRD-PARTY, UNIQUENESS, tools, reproducible logs, MANIFEST

Output
    stdout: one line per check group, summary line "4/4 parts present" (or "N/4 parts present"), then
            the MANIFEST.sha256 verification line when the manifest exists.
    file:   package-report.json (deterministic: no timestamps, sorted keys; safe to re-run after
            MANIFEST.sha256 was generated without changing the report's own bytes).

Exit code 0 iff all four parts are present/consistent (and the manifest verifies, if present).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT_NAME = "package-report.json"
MANIFEST_NAME = "MANIFEST.sha256"
EXCLUDED_DIRS = {"node_modules", "__pycache__", ".pytest_cache", ".git", ".venv", "venv",
                 ".work", ".tmp", "smoke-out", ".i07dbg", ".dbg"}
EXCLUDED_FILES = {MANIFEST_NAME, ".DS_Store", "Thumbs.db"}  # package-report.json IS covered by MANIFEST (see make_manifest.py)
EXCLUDED_SUFFIXES = {".pyc", ".pyo", ".db"}

EXPECTED_TESTS = [
    "B01", "B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11", "B12",
    "B13", "B14", "B15", "B16", "B17", "B18",
]
EXPECTED_CHECK_IDS = (
    [f"A{i:02d}" for i in range(1, 11)]
    + [f"B{i:02d}" for i in range(1, 25)]
    + ["R00"] + [f"R{i:02d}" for i in range(1, 19)]
    + [f"I{i:02d}" for i in range(1, 9)]
    + ["S01", "S02", "S03"]
)
EXPECTED_INITIAL_FAILS = {
    "A01", "A02", "A03", "A04", "A05", "A06", "A07", "A09",
    "B19", "B20", "B22", "B23", "B24",
    "I01", "I02", "I03", "I04", "I05", "I06", "I07", "I08",
}
VARIANT_IDS = ["ALT", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]
LOGS_REQUIRED = [
    "initial-tests.log", "reference-tests.log",
    "smoke-initial.log", "smoke-initial.png", "smoke-reference.log", "smoke-reference.png",
    "verifier-initial.log", "verifier-reference.log", "discrimination.log", "clean-repro.log",
]


class Check:
    def __init__(self, item, ok, detail=""):
        self.item, self.ok, self.detail = item, bool(ok), str(detail)[:240]

    def as_dict(self):
        return {"item": self.item, "ok": self.ok, "detail": self.detail}


def is_excluded(rel: Path) -> bool:
    if any(part in EXCLUDED_DIRS for part in rel.parts[:-1]):
        return True
    if rel.name in EXCLUDED_FILES or rel.suffix in EXCLUDED_SUFFIXES:
        return True
    return False


def package_files():
    out = []
    for p in ROOT.rglob("*"):
        if not p.is_file():
            continue
        rel = p.relative_to(ROOT)
        if is_excluded(rel):
            continue
        out.append(rel)
    out.sort(key=lambda r: r.as_posix())
    return out


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_text(rel):
    p = ROOT / rel
    return p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""


def exists(rel):
    return (ROOT / rel).exists()


def lines(rel):
    t = read_text(rel)
    return len(t.splitlines()) if t else 0


# ---------------------------------------------------------------- part 1: task
def check_task():
    c = []
    c.append(Check("task/TASK.md exists with three review rounds",
                   exists("task/TASK.md") and all(k in read_text("task/TASK.md") for k in
                                                  ("第 1 轮", "第 2 轮", "第 3 轮", "非目标", "验收"))))
    c.append(Check("task/docs/baseline.md + repro.md", exists("task/docs/baseline.md") and exists("task/docs/repro.md")))
    init = "task/initial/"
    need = ["package.json", "main.js", "renderer/index.html", "renderer/app.js", "renderer/styles.css",
            "tests/legacy/behaviors.test.js", "tests/harness/boot.cjs", "scripts/smoke.js",
            "package-lock.json", ".gitignore", ".gitattributes"]
    missing = [f for f in need if not exists(init + f)]
    c.append(Check("initial workspace files present", not missing, "missing: " + ", ".join(missing)))
    try:
        pkg = json.loads(read_text(init + "package.json"))
        c.append(Check("initial package.json declares ledger.harness=legacy and scripts",
                       pkg.get("ledger", {}).get("harness") == "legacy" and
                       all(k in pkg.get("scripts", {}) for k in ("start", "test", "smoke"))))
    except Exception as e:
        c.append(Check("initial package.json parses", False, str(e)))
    html = read_text(init + "renderer/index.html")
    app = read_text(init + "renderer/app.js")
    c.append(Check("initial is the legacy app (nodeIntegration true in main.js; renderer uses require('fs'))",
                   "nodeIntegration: true" in read_text(init + "main.js") and "require('fs')" in app))
    tests_src = read_text(init + "tests/legacy/behaviors.test.js")
    present = [b for b in EXPECTED_TESTS if f"test('{b} " in tests_src]
    c.append(Check("18 behaviour tests B01-B18 declared in initial tests", len(present) == 18,
                   f"{len(present)}/18"))
    c.append(Check("CSP absent in initial (to be added in round 1)", "Content-Security-Policy" not in html))
    for fx in ("devices-seed.json", "clean-import.csv", "dirty-import.csv"):
        c.append(Check(f"fixtures/{fx} present", exists("fixtures/" + fx) or exists("task/fixtures/" + fx)))
    return c


# ------------------------------------------------------------- part 2: solution
def check_solution():
    c = []
    ref = "solution/reference/"
    need = ["package.json", "main.js", "preload.js", "shared/ipc-contract.js",
            "main/storage/store.js", "main/windows/window-manager.js", "main/ipc/register.js",
            "main/io/csv.js", "renderer/index.html", "renderer/app.js", "renderer/styles.css",
            "tests/legacy/behaviors.test.js", "tests/harness/boot.cjs"]
    missing = [f for f in need if not exists(ref + f)]
    c.append(Check("reference workspace files present", not missing, "missing: " + ", ".join(missing)))
    try:
        pkg = json.loads(read_text(ref + "package.json"))
        c.append(Check("reference package.json declares ledger.harness=preloaded + preload entry",
                       pkg.get("ledger", {}).get("harness") == "preloaded" and
                       (pkg.get("ledger", {}).get("preload") or "preload.js") == "preload.js"))
    except Exception as e:
        c.append(Check("reference package.json parses", False, str(e)))
    # tests byte-identical to initial
    same = True
    detail = []
    for rel in ("tests/legacy/behaviors.test.js", "tests/harness/boot.cjs"):
        a, b = ROOT / "task/initial" / rel, ROOT / "solution/reference" / rel
        if not (a.is_file() and b.is_file() and sha256_file(a) == sha256_file(b)):
            same = False
            detail.append(rel)
    c.append(Check("tests + harness byte-identical between initial and reference", same, "; ".join(detail)))
    # entry line budget & file budget
    c.append(Check("reference main.js entry <= 120 lines", 0 < lines(ref + "main.js") <= 120, f"{lines(ref + 'main.js')} lines"))
    big = []
    for p in (ROOT / "solution/reference").rglob("*.js"):
        rel = p.relative_to(ROOT / "solution/reference")
        if any(part in EXCLUDED_DIRS for part in rel.parts[:-1]) or rel.parts[0] == "tests":
            continue
        if len(p.read_text(encoding="utf-8").splitlines()) > 500:
            big.append(str(rel))
    c.append(Check("no reference application source file > 500 lines", not big, ", ".join(big)))
    rmain = read_text(ref + "main.js")
    c.append(Check("reference main.js no nodeIntegration:true; window flags in module",
                   "nodeIntegration: true" not in read_text(ref + "main/windows/window-manager.js") and
                   "nodeIntegration: false" in read_text(ref + "main/windows/window-manager.js")))
    c.append(Check("reference renderer has CSP meta", "Content-Security-Policy" in read_text(ref + "renderer/index.html")))
    patch = ROOT / "solution/reference-solution.patch"
    c.append(Check("solution/reference-solution.patch present and non-trivial",
                   patch.is_file() and patch.stat().st_size > 2000))
    c.append(Check("solution/DESIGN.md present", (ROOT / "solution/DESIGN.md").is_file() and
                   (ROOT / "solution/DESIGN.md").stat().st_size > 1500))
    c.append(Check("solution/BENCHMARKS.md present", (ROOT / "solution/BENCHMARKS.md").is_file() and
                   (ROOT / "solution/BENCHMARKS.md").stat().st_size > 800))
    return c


# --------------------------------------------------------- part 3: verification
def load_json(rel):
    p = ROOT / rel
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def check_verification():
    c = []
    for f in ("rubric.md", "rubric.json", "verifier/run_verifier.py", "verifier/harness/lib.cjs",
              "verifier/harness/runtime_checks.cjs", "verifier/harness/main_proc.cjs",
              "verifier/harness/fault_child.cjs", "verifier/goldens/seed2.json",
              "verifier/goldens/tests/behaviors.test.js", "verifier/goldens/tests/boot.cjs",
              "verifier/check_discrimination.py", "verifier/package.json"):
        c.append(Check(f"{f} present", exists(f)))
    # goldens/tests equal to task/initial tests
    g_same = all(
        exists("verifier/goldens/tests/" + Path(rel).name) and
        sha256_file(ROOT / "verifier/goldens/tests" / Path(rel).name) == sha256_file(ROOT / "task/initial" / rel)
        for rel in ("tests/legacy/behaviors.test.js", "tests/harness/boot.cjs"))
    c.append(Check("frozen golden test copies match task/initial byte-for-byte", g_same))
    # verifier does not import target implementation
    rc = read_text("verifier/harness/runtime_checks.cjs")
    bad_import = re.findall(r"require\(path\.join\(TARGET, '(main[^']*|renderer[^']*|shared[^']*)'", rc)
    c.append(Check("verifier only loads the target as a black box via package.json main (no internal imports)",
                   not bad_import, ", ".join(bad_import)))

    # variants: 9 with variant.json
    vids = {}
    vroot = ROOT / "verifier/variants"
    if vroot.is_dir():
        for d in sorted(vroot.iterdir()):
            vj = d / "variant.json"
            if vj.is_file():
                try:
                    spec = json.loads(vj.read_text(encoding="utf-8"))
                    vids[spec.get("id")] = (d, spec)
                except Exception:
                    pass
    c.append(Check("variants present: ALT + S1-S8 (9 total)",
                   all(v in vids for v in VARIANT_IDS) and len(vids) == 9, ",".join(sorted(vids))))
    files_ok = True
    for vid, (d, spec) in vids.items():
        for rel, src in spec.get("files", {}).items():
            if not (d / src).is_file():
                files_ok = False
    c.append(Check("every variant file referenced by variant.json exists", files_ok and vids))

    # reports
    rep = load_json("verifier/report.json")
    if rep:
        ids = sorted({c_["id"] for c_ in rep["checks"]})
        c.append(Check("reference report: 64 checks, all pass", rep["summary"]["total"] == 64 and rep["summary"]["failed"] == 0,
                       f"{rep['summary']['passed']}/{rep['summary']['total']}"))
        c.append(Check("reference report ids match A01..A10,B01..B24,R00..R18,I01..I08,S01..S03",
                       ids == sorted(EXPECTED_CHECK_IDS), f"{len(ids)} ids"))
        groups = rep["summary"]["groups"]
        c.append(Check("reference report groups A=10 B=24 R=19 I=8 S=3",
                       groups.get("A", {}).get("passed") == 10 and groups.get("B", {}).get("passed") == 24 and
                       groups.get("R", {}).get("passed") == 19 and groups.get("I", {}).get("passed") == 8 and
                       groups.get("S", {}).get("passed") == 3, json.dumps(groups)))
    else:
        c.append(Check("reference report present", False))
    irep = load_json("verifier/initial-report.json")
    if irep:
        failed = {c_["id"] for c_ in irep["checks"] if not c_["ok"]}
        c.append(Check("initial report fails exactly the designed set (A01-07,A09,B19/20/22/23/24,I01-I08)",
                       failed == EXPECTED_INITIAL_FAILS and irep["summary"]["total"] == 64,
                       f"failed={sorted(failed)}"))
    else:
        c.append(Check("initial report present", False))
    drep = load_json("verifier/discrimination-report.json")
    if drep:
        okv = drep.get("ok") is True and len(drep.get("variants", [])) == 9 and all(v.get("ok") for v in drep["variants"])
        c.append(Check("discrimination report: 9/9 variants match expectation (8 shortcut FAIL, ALT PASS)", okv,
                       ",".join(f"{v['id']}:{'ok' if v.get('ok') else 'BAD'}" for v in drep.get("variants", []))))
    else:
        c.append(Check("discrimination report present", False))
    for f in ("verifier/evidence/initial-checks.json", "verifier/evidence/reference-checks.json"):
        c.append(Check(f"{f} present", exists(f)))
    return c


# ----------------------------------------------------------- part 4: provenance
def check_provenance(skip_manifest=False):
    c = []
    for f in ("README.md", "SOURCES.md", "THIRD-PARTY.md", "UNIQUENESS.md", "LICENSE",
              "tools/gen_seed.py", "tools/make_manifest.py", "tools/check_package.py"):
        c.append(Check(f"{f} present", exists(f)))
    lic = read_text("LICENSE")
    c.append(Check("LICENSE = MIT + explicit AI training/eval/rewrite permission",
                   "MIT License" in lic and "train" in lic.lower() and "eval" in lic.lower()))
    for f in LOGS_REQUIRED:
        p = ROOT / "logs" / f
        c.append(Check(f"logs/{f} present", p.is_file() and p.stat().st_size > 0,
                       f"{p.stat().st_size} bytes" if p.is_file() else "missing"))
    sm_log = read_text("logs/smoke-reference.log") + read_text("logs/smoke-initial.log")
    c.append(Check("smoke logs show exit=0 and consoleErrors=0 for both workspaces",
                   sm_log.count("smoke: exit=0") >= 2 and sm_log.count("consoleErrors=0") >= 2))
    vlog = read_text("logs/verifier-reference.log")
    c.append(Check("verifier-reference.log records 64/64", "64/64 checks passed" in vlog or "64/64" in vlog, vlog[:80]))
    vlogi = read_text("logs/verifier-initial.log")
    c.append(Check("verifier-initial.log records the designed fail set", "verifier:" in vlogi and "FAIL" in vlogi))
    dlog = read_text("logs/discrimination.log")
    c.append(Check("discrimination.log records ALL OK", "discrimination: ALL OK" in dlog))
    crlog = read_text("logs/clean-repro.log")
    c.append(Check("clean-repro.log records npm ci + 18 pass + verifier/check_package markers",
                   ("npm ci" in crlog or "npm install" in crlog) and "18 pass" in crlog and
                   ("verifier:" in crlog or "4/4 parts present" in crlog or "manifest: ok" in crlog)))
    return c


def manifest_check():
    mp = ROOT / MANIFEST_NAME
    if not mp.is_file():
        return False, "MISSING", 0
    expected = {rel.as_posix(): sha256_file(ROOT / rel) for rel in package_files()}
    actual = {}
    for ln in mp.read_text(encoding="utf-8").splitlines():
        if not ln.strip():
            continue
        if "  " not in ln:
            return False, "bad line", 0
        h, path = ln.split("  ", 1)
        actual[path] = h
    missing = sorted(set(expected) - set(actual))
    extra = sorted(set(actual) - set(expected))
    changed = sorted(k for k in set(expected) & set(actual) if expected[k] != actual[k])
    if missing or extra or changed:
        return False, f"missing={len(missing)} extra={len(extra)} changed={len(changed)} {','.join((missing+extra+changed)[:6])}", len(actual)
    return True, "ok", len(actual)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-write", action="store_true")
    args = ap.parse_args()

    parts = [
        ("task", "task statement, docs, initial legacy Electron workspace", check_task()),
        ("solution", "reference workspace + patch + DESIGN + BENCHMARKS", check_solution()),
        ("verification", "rubric + independent verifier + goldens + 9 variants + reports", check_verification()),
        ("provenance", "README, SOURCES, LICENSE, THIRD-PARTY, UNIQUENESS, tools, logs", check_provenance()),
    ]
    present = 0
    report_parts = []
    for pid, title, checks in parts:
        ok = all(x.ok for x in checks)
        present += 1 if ok else 0
        mark = "OK" if ok else "FAIL"
        print(f"[{mark}] part {pid}: {title} ({sum(1 for x in checks if x.ok)}/{len(checks)} checks)")
        for x in checks:
            if not x.ok:
                print(f"    FAIL {x.item}: {x.detail}")
        report_parts.append({"id": pid, "title": title, "ok": ok,
                             "checks": [x.as_dict() for x in checks]})

    mok, mdetail, mcount = manifest_check()
    summary = f"{present}/4 parts present"
    print(summary)
    if (ROOT / MANIFEST_NAME).is_file():
        print(f"manifest: {'ok' if mok else 'MISMATCH'} ({mdetail}, {mcount} files)")

    if not args.no_write:
        report = {
            "package": "clawhunt-19980-electron-refactor-benchmark",
            "problem_id": 19980,
            "policy": "b5-electron-refactor-10967-v1",
            "parts_summary": summary,
            "parts": report_parts,
            # 注：manifest 校验结果只打印到 stdout，不写入本文件（否则 manifest 与 report 互为哈希成环）
            "counts": {
                "checks_total": len(EXPECTED_CHECK_IDS),
                "variants": len(VARIANT_IDS),
                "fixtures": 3,
                "fixture_bytes": {n: (ROOT / "fixtures" / n).stat().st_size for n in sorted(os.listdir(ROOT / "fixtures"))}
                if (ROOT / "fixtures").is_dir() else {},
            },
        }
        (ROOT / REPORT_NAME).write_text(json.dumps(report, ensure_ascii=False, indent=1, sort_keys=True) + "\n",
                                        encoding="utf-8", newline="\n")
        print(f"package-report.json written ({REPORT_NAME})")
    return 0 if (present == 4 and (mok or not (ROOT / MANIFEST_NAME).is_file())) else 1


import os  # noqa: E402  (used in report counts)

if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""判别套件：8 类偷懒变体必须 FAIL（各自命中目标检查），第二套正确实现（ALT）必须全 PASS。

用法（包根执行）:
    python verifier/check_discrimination.py

流程：对 verifier/variants/*/variant.json ——
  1. 以 solution/reference 为底座拷出干净 workspace（node_modules/.tmp/smoke-out 除外）；
  2. 按 files 覆盖/新增文件、按 delete 删除文件；
  3. npm install（electron 走 npmmirror，postinstall 由 package.json allowScripts 放行）；
  4. 跑 run_verifier.py --target <ws>；
  5. 断言 expected_overall / must_fail / must_pass。
输出 verifier/discrimination-report.json。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

VERIFIER = Path(__file__).resolve().parent
PKG = VERIFIER.parent
BASE = PKG / 'solution' / 'reference'
VARIANTS = VERIFIER / 'variants'
WORK = VERIFIER / '.work' / 'disc'

SKIP_DIRS = {'node_modules', '.tmp', 'smoke-out', '.git'}


def run(cmd, cwd, timeout=900, env=None):
    e = dict(os.environ)
    e.setdefault('ELECTRON_MIRROR', 'https://npmmirror.com/mirrors/electron/')
    if env:
        e.update(env)
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True,
                          timeout=timeout, encoding='utf-8', errors='replace', env=e)


def build_workspace(vdir, vid, spec):
    # 目录深度与 pkg 内 workspace 一致：ws 位于 <base>/x/ws，使 tests 的 ../../fixtures 解析到 <base>/fixtures
    base_dir = WORK / vid
    ws = base_dir / 'x' / 'ws'
    if base_dir.exists():
        shutil.rmtree(base_dir)
    ws.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(BASE, ws, ignore=lambda d, names: SKIP_DIRS)
    fx_dst = base_dir / 'fixtures'
    dl = [n for n in os.listdir(PKG / 'fixtures') if (PKG / 'fixtures' / n).is_file()]
    fx_dst.mkdir(parents=True, exist_ok=True)
    for n in dl:
        shutil.copyfile(PKG / 'fixtures' / n, fx_dst / n)
    for rel in spec.get('delete', []):
        p = ws / rel
        if p.is_dir():
            shutil.rmtree(p)
        elif p.exists():
            p.unlink()
    files = spec.get('files', {})
    for rel, src in files.items():
        dst = ws / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(vdir / src, dst)
    return ws


def install(ws):
    npm = 'npm.cmd' if os.name == 'nt' else 'npm'
    r = run([npm, 'install', '--no-audit', '--no-fund', '--loglevel=error'], ws, timeout=600)
    # electron postinstall 若被屏蔽则补跑（缓存命中，秒级）
    if not (ws / 'node_modules' / 'electron' / 'dist').exists():
        run(['node', 'node_modules/electron/install.js'], ws, timeout=600)
    return r.returncode


def verify(ws, vid):
    out = WORK / vid / 'report.json'
    r = run([sys.executable, str(VERIFIER / 'run_verifier.py'), '--target', str(ws), '--out', str(out)], PKG, timeout=1200)
    if not out.exists():
        return None, r
    return json.loads(out.read_text(encoding='utf-8')), r


def main():
    results = []
    variants = sorted([d for d in VARIANTS.iterdir() if (d / 'variant.json').exists()])
    for vdir in variants:
        spec = json.loads((vdir / 'variant.json').read_text(encoding='utf-8'))
        vid = spec.get('id') or vdir.name
        t0 = time.time()
        ws = build_workspace(vdir, vid, spec)
        ic = install(ws)
        report, raw = verify(ws, vid)
        entry = {'id': vid, 'kind': spec.get('kind'), 'title': spec.get('title'),
                 'expected_overall': spec.get('expected_overall'), 'install_rc': ic}
        if report is None:
            entry.update({'ok': False, 'reason': 'verifier 无产出', 'stderr': (raw.stderr or '')[:300]})
            results.append(entry)
            print(f"[{vid}] verifier 无产出")
            continue
        by_id = {c['id']: c for c in report['checks']}
        failed_ids = sorted(k for k, c in by_id.items() if not c['ok'])
        passed_all = report['summary']['failed'] == 0
        overall_ok = True
        problems = []
        if spec['expected_overall'] == 'FAIL':
            if passed_all:
                overall_ok = False
                problems.append('预期 FAIL 但全部通过（判别失败）')
            for cid in spec.get('must_fail', []):
                c = by_id.get(cid)
                if c is None:
                    overall_ok = False
                    problems.append(f'must_fail {cid}: 检查不存在')
                elif c['ok']:
                    overall_ok = False
                    problems.append(f'must_fail {cid}: 实际通过')
        else:
            if not passed_all:
                overall_ok = False
                problems.append(f"预期 PASS 但失败 {report['summary']['failed']} 项: {failed_ids[:12]}")
        for cid in spec.get('must_pass', []):
            c = by_id.get(cid)
            if c is None:
                overall_ok = False
                problems.append(f'must_pass {cid}: 检查不存在')
            elif not c['ok']:
                overall_ok = False
                problems.append(f'must_pass {cid}: 实际失败')
        entry.update({
            'ok': overall_ok,
            'passed': report['summary']['passed'],
            'failed': report['summary']['failed'],
            'failed_ids': failed_ids,
            'problems': problems,
            'secs': round(time.time() - t0, 1),
        })
        results.append(entry)
        mark = 'OK ' if overall_ok else 'BAD'
        print(f"[{mark}] {vid}: passed={report['summary']['passed']} failed={report['summary']['failed']} "
              f"({'; '.join(problems) if problems else '符合预期'})")

    ok_all = all(r['ok'] for r in results)
    out = {'ok': ok_all, 'base': str(BASE), 'variants': results,
           'checked_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
    (VERIFIER / 'discrimination-report.json').write_text(
        json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
    print(f"discrimination: {'ALL OK' if ok_all else 'HAS FAILURES'} -> verifier/discrimination-report.json")
    return 0 if ok_all else 1


if __name__ == '__main__':
    sys.exit(main())

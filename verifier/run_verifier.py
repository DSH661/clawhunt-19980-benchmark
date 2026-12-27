#!/usr/bin/env python3
"""#10967 独立判分器：A(架构安全) B(行为金标准) R(回归) I(IPC/存储) S(冒烟/复现)。

用法:
    python verifier/run_verifier.py --target task/initial --out verifier/initial-report.json
    python verifier/run_verifier.py --target solution/reference --out verifier/report.json
    可选: --with-smoke（现场重跑真实 Electron 冒烟） --skip-npm-test

只依赖 Python 标准库 + Node（与被测 workspace 同版本）。不 import 被测实现的任何符号；
期望值由 verifier/harness 独立计算。输出 report.json（逐检查 id/ok/evidence）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

VERIFIER = Path(__file__).resolve().parent
PKG = VERIFIER.parent
GOLDENS_TESTS = {
    'tests/legacy/behaviors.test.js': None,
    'tests/harness/boot.cjs': None,
}


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def run_cmd(cmd, cwd=None, timeout=600, env=None):
    e = dict(os.environ)
    if env:
        e.update(env)
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True,
                          timeout=timeout, encoding='utf-8', errors='replace', env=e)


def node_runtime_checks(target: Path, out):
    """A/B/I 组：node runtime_checks.cjs"""
    r = run_cmd(['node', str(VERIFIER / 'harness' / 'runtime_checks.cjs'), str(target)], timeout=900)
    line = None
    for ln in reversed((r.stdout or '').splitlines()):
        if ln.strip().startswith('{'):
            line = ln
            break
    if not line:
        out.append({'id': 'FATAL', 'group': 'X', 'title': 'runtime_checks 无输出',
                    'ok': False, 'evidence': f'rc={r.returncode}', 'detail': (r.stderr or r.stdout or '')[:500]})
        return []
    data = json.loads(line)
    for c in data.get('checks', []):
        out.append(c)
    if data.get('fatal'):
        out.append({'id': 'FATAL', 'group': 'X', 'title': 'runtime_checks 异常',
                    'ok': False, 'evidence': '-', 'detail': str(data['fatal'])[:400]})
    return data.get('checks', [])


def regression_checks(target: Path, out, skip_npm_test=False):
    """R 组：R00 测试文件字节一致 + R01-R18 逐项通过"""
    # R00
    all_same = True
    details = []
    for rel in list(GOLDENS_TESTS):
        golden = VERIFIER / 'goldens' / 'tests' / Path(rel).name
        tfile = target / rel
        if not golden.exists() or not tfile.exists():
            all_same = False
            details.append(f'{rel}: missing')
        elif sha256(golden) != sha256(tfile):
            all_same = False
            details.append(f'{rel}: sha256 不一致')
    out.append({'id': 'R00', 'group': 'R', 'title': '18 项测试与 harness 与包内冻结副本逐字节一致',
                'ok': all_same, 'evidence': f'files={len(GOLDENS_TESTS)}', 'detail': '; '.join(details)})

    # R01-R18
    tap_names = {}
    if not skip_npm_test:
        r = run_cmd(['npm.cmd' if os.name == 'nt' else 'npm', 'test'], cwd=str(target), timeout=600)
        text = r.stdout + r.stderr
        for m in re.finditer(r'^(?:not )?ok \d+ - (B\d+)[^\n]*$', text, re.M):
            tap_names[m.group(1)] = not m.group(0).startswith('not ok')
        if not tap_names:
            out.append({'id': 'R-ALL', 'group': 'R', 'title': 'npm test 产出 18 项 TAP 结果',
                        'ok': False, 'evidence': f'rc={r.returncode}',
                        'detail': text[:300]})
    titles = {
        'B01': '新增设备', 'B02': '编辑设备', 'B03': '删除设备', 'B04': '文本过滤', 'B05': '状态过滤',
        'B06': '列排序', 'B07': '分页', 'B08': 'CSV 导出金标准', 'B09': 'CSV 导入（干净）',
        'B10': '添加巡检记录', 'B11': '巡检历史排序', 'B12': '快捷键', 'B13': '主题切换',
        'B14': '统计栏', 'B15': '窗口状态', 'B16': '重启持久化', 'B17': '巡检索命中过滤', 'B18': '空状态',
    }
    for i, (bid, t) in enumerate(titles.items(), start=1):
        ok = tap_names.get(bid, False)
        out.append({'id': f'R{i:02d}', 'group': 'R', 'title': f'{bid} {t}（目标 workspace 上实跑）',
                    'ok': bool(ok), 'evidence': f'tap={bid}:{"ok" if ok else "fail/missing"}', 'detail': ''})


def smoke_checks(target: Path, out, with_smoke=False):
    """S 组：S01 真实启动+截图 S02 console 零错误 S03 干净复现证据"""
    name = 'initial' if 'initial' in str(target).replace('\\', '/').split('/')[-2:] or 'initial' in str(target) else 'reference'
    # 目标名识别：路径里含 initial 即 initial，否则 reference
    seg = str(target).replace('\\', '/').rstrip('/').split('/')
    name = 'initial' if any(s == 'initial' for s in seg) else 'reference'
    log_file = PKG / 'logs' / f'smoke-{name}.log'
    png_file = PKG / 'logs' / f'smoke-{name}.png'

    live = None
    if with_smoke:
        r = run_cmd(['npm.cmd' if os.name == 'nt' else 'npm', 'run', 'smoke'], cwd=str(target), timeout=240)
        live = (r.returncode == 0, (r.stdout or '') + (r.stderr or ''))

    if live:
        ok01, text = live
        out.append({'id': 'S01', 'group': 'S', 'title': '真实 Electron 启动冒烟（现场重跑）',
                    'ok': ok01, 'evidence': text.strip().splitlines()[-1] if text.strip() else '-', 'detail': ''})
        out.append({'id': 'S02', 'group': 'S', 'title': '冒烟期 renderer console 零错误（现场重跑）',
                    'ok': ok01 and 'consoleErrors=0' in text, 'evidence': text[:160], 'detail': ''})
    else:
        log_ok = log_file.exists() and 'smoke: exit=0' in log_file.read_text(encoding='utf-8', errors='replace')
        png_ok = png_file.exists() and png_file.stat().st_size > 1000
        out.append({'id': 'S01', 'group': 'S', 'title': f'真实 Electron 启动冒烟（logs/smoke-{name}.log 证据）',
                    'ok': log_ok and png_ok, 'evidence': f'log={log_ok} png={png_ok}',
                    'detail': '' if log_ok else (log_file.read_text(encoding='utf-8', errors='replace')[:200] if log_file.exists() else '证据缺失')})
        log_text = log_file.read_text(encoding='utf-8', errors='replace') if log_file.exists() else ''
        out.append({'id': 'S02', 'group': 'S', 'title': '冒烟期 renderer console 零错误（证据）',
                    'ok': 'consoleErrors=0' in log_text, 'evidence': log_text.strip()[:120], 'detail': ''})

    cr = PKG / 'logs' / 'clean-repro.log'
    cr_ok = False
    if cr.exists():
        t = cr.read_text(encoding='utf-8', errors='replace')
        cr_ok = (('npm ci' in t or 'npm install' in t) and '18 pass' in t
                 and ('verifier:' in t or '4/4 parts present' in t or 'manifest ok' in t))
    out.append({'id': 'S03', 'group': 'S', 'title': '干净目录全链路复现记录（logs/clean-repro.log）',
                'ok': cr_ok, 'evidence': f'exists={cr.exists()}', 'detail': '' if cr_ok else '证据缺失或不含关键标记'})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--target', required=True)
    ap.add_argument('--out', default=None)
    ap.add_argument('--with-smoke', action='store_true')
    ap.add_argument('--skip-npm-test', action='store_true')
    args = ap.parse_args()

    target = Path(args.target).resolve()
    out = []
    node_runtime_checks(target, out)
    regression_checks(target, out, skip_npm_test=args.skip_npm_test)
    smoke_checks(target, out, with_smoke=args.with_smoke)

    # 去重（同 id 多条时全部保留，report 里 list）
    passed = sum(1 for c in out if c['ok'])
    failed = sum(1 for c in out if not c['ok'])
    report = {
        'target': str(target),
        'policy': 'b5-electron-refactor-10967-v1',
        'summary': {'total': len(out), 'passed': passed, 'failed': failed,
                    'groups': {}},
        'checks': sorted(out, key=lambda c: c['id']),
    }
    for c in out:
        g = report['summary']['groups'].setdefault(c['group'], {'passed': 0, 'failed': 0})
        g['passed' if c['ok'] else 'failed'] += 1

    outp = Path(args.out) if args.out else VERIFIER / 'report.json'
    outp.parent.mkdir(parents=True, exist_ok=True)
    outp.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding='utf-8')
    print(f'verifier: {passed}/{len(out)} checks passed -> {outp}')
    for c in report['checks']:
        if not c['ok']:
            print(f"  FAIL {c['id']} [{c['group']}] {c['title']} | {c['detail'][:120]}")
    return 0


if __name__ == '__main__':
    sys.exit(main())

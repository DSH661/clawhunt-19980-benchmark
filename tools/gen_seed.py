#!/usr/bin/env python3
"""Deterministic fixture generator for the #10967 Electron refactor benchmark.

Regenerates every packaged fixture byte-for-byte (fixed seeds, no timestamps,
no randomness beyond the seeded PRNG):

    python tools/gen_seed.py                    # writes the four fixtures
    python tools/gen_seed.py --check            # verify fixtures match (exit 1 on drift)

Fixtures
    task/fixtures/devices-seed.json     legacy `devices.json` workspace seed (200 devices)
    task/fixtures/clean-import.csv      clean CSV import (BOM + CRLF, 12 rows)
    task/fixtures/dirty-import.csv      dirty CSV import (BOM + CRLF, quoted fields,
                                        3 invalid rows + 1 blank line)
    verifier/goldens/seed2.json         second legacy seed (77 devices) used only by the
                                        verifier to defeat seed-specific hard-coding
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

NAMES = [
    "空压机", "配电柜", "货梯", "制冷机组", "消防泵", "传送带", "电动叉车", "监控摄像头",
    "自动扶梯", "污水处理泵", "冷却塔风机", "照明配电箱", "柴油发电机", "门禁控制器",
    "货架堆垛机", "喷淋泵", "通风机", " UPS 电源", "数控车床", "锅炉软水器",
]
NAMES = [n.strip() for n in NAMES]
LOCATIONS = [
    "一号车间", "二号车间", "三号车间", "原料库房", "成品库房", "办公楼", "泵房",
    "配电室", "锅炉房", "装卸月台", "厂区东侧", "厂区西侧", "污水处理站", "消防控制室",
]
NOTES = ["", "", "", "上次检修更换轴承", "运行噪音偏大", "待备件到货后处理", "外包维保", ""]

CSV_HEADERS = ["编号", "名称", "位置", "状态", "下次检修日期", "备注"]

# 真空行哨兵：渲染成一行空字符串（导入时应被跳过，不计失败）
EMPTY_LINE = [""]


def build_legacy_seed(seed: int, n_devices: int) -> dict:
    rng = random.Random(seed)
    devices = []
    rounds = []
    rid = 1
    base_date = date(2025, 7, 1)
    for i in range(1, n_devices + 1):
        status = rng.choices(["normal", "fault", "maintenance"], weights=[86, 8, 6])[0]
        nxt = base_date + timedelta(days=rng.randrange(180, 560))
        dev = {
            "id": i,
            "code": "SB-%04d" % i,
            "name": rng.choice(NAMES),
            "location": rng.choice(LOCATIONS),
            "status": status,
            "nextInspection": nxt.isoformat(),
            "note": rng.choice(NOTES),
        }
        devices.append(dev)
        n_rounds = rng.choices([0, 1, 2, 3, 4], weights=[30, 25, 20, 15, 10])[0]
        for _ in range(n_rounds):
            rd = base_date + timedelta(days=rng.randrange(0, 500))
            rounds.append({
                "rid": rid,
                "deviceId": i,
                "date": rd.isoformat(),
                "result": rng.choices(["ok", "fault"], weights=[88, 12])[0],
                "note": rng.choice(NOTES),
            })
            rid += 1
    return {
        "format": "legacy-v1",
        "nextDeviceId": n_devices + 1,
        "nextRoundId": rid,
        "devices": devices,
        "rounds": rounds,
    }


def csv_field(v: str) -> str:
    if any(ch in v for ch in (",", '"', "\n")):
        return '"' + v.replace('"', '""') + '"'
    return v


def render_csv(rows) -> bytes:
    out = ["\ufeff" + ",".join(CSV_HEADERS)]
    for r in rows:
        if r == EMPTY_LINE:
            out.append("")          # 真空行
            continue
        out.append(",".join(csv_field(str(x)) for x in r))
    return ("\r\n".join(out) + "\r\n").encode("utf-8")


def clean_import_rows() -> list:
    rows = []
    for k in range(1, 13):
        rows.append([
            "SB-9%03d" % k,
            NAMES[k % len(NAMES)],
            LOCATIONS[(k * 3) % len(LOCATIONS)],
            ["normal", "fault", "maintenance"][k % 3],
            "2027-%02d-%02d" % (k % 12 + 1, k % 27 + 1),
            "导入设备 %d 号" % k if k % 4 == 0 else "",
        ])
    return rows


def dirty_import_rows() -> list:
    # Same as clean plus quoted commas, 3 invalid rows and one truly empty line.
    rows = [list(r) for r in clean_import_rows()]
    rows[2][1] = "传送带,东侧支线"          # quoted comma
    rows[5][5] = '备注带"引号"字符'          # quoted quotes
    rows.insert(4, ["SB-9004", "少一列的行", "一号车间"])          # missing fields -> invalid
    rows.insert(8, ["SB-9005", "状态非法", "泵房", "broken", "2027-01-05", ""])  # bad status
    rows.insert(12, ["SB-9006", "日期非法", "办公楼", "normal", "2027-13-99", ""])  # bad date
    rows.insert(15, EMPTY_LINE)                                   # 真空行 -> skipped
    return rows


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    targets = {
        ROOT / "fixtures/devices-seed.json": json.dumps(
            build_legacy_seed(20260101, 200), ensure_ascii=False, indent=1
        ).encode("utf-8") + b"\n",
        ROOT / "fixtures/clean-import.csv": render_csv(clean_import_rows()),
        ROOT / "fixtures/dirty-import.csv": render_csv(dirty_import_rows()),
        ROOT / "verifier/goldens/seed2.json": json.dumps(
            build_legacy_seed(777, 77), ensure_ascii=False, indent=1
        ).encode("utf-8") + b"\n",
    }

    if args.check:
        ok = True
        for path, blob in targets.items():
            actual = path.read_bytes() if path.exists() else b""
            if actual != blob:
                print("DRIFT: %s" % path.relative_to(ROOT))
                ok = False
        print("fixtures: %s" % ("ok" if ok else "MISMATCH"))
        return 0 if ok else 1

    for path, blob in targets.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(blob)
        print("wrote %s (%d bytes)" % (path.relative_to(ROOT), len(blob)))
    return 0


if __name__ == "__main__":
    sys.exit(main())

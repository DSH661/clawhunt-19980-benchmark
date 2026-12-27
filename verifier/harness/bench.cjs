/* verifier/harness/bench.cjs — 轻量基准：比较 initial 与 reference 的启动耗时、交互往返、源码规模。
 * 用法: node bench.cjs <initialDir> <referenceDir>   → stdout JSON
 * 非门限，仅佐证重构无性能回退（BENCHMARKS.md 引用这份真实输出）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { bootApp } = require('./lib.cjs');

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const SEED = path.join(PKG_ROOT, 'fixtures', 'devices-seed.json');

function tmpWork(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-' + tag + '-'));
  fs.copyFileSync(SEED, path.join(d, 'devices.json'));
  return d;
}

function sizeStats(dir) {
  const skip = new Set(['node_modules', 'tests', '.tmp', 'smoke-out']);
  let files = 0, lines = 0, bytes = 0;
  const perFile = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(js|cjs|html|css)$/.test(e.name)) continue;
      const t = fs.readFileSync(p, 'utf8');
      const l = t.split('\n').length;
      files++; lines += l; bytes += Buffer.byteLength(t);
      perFile.push({ file: path.relative(dir, p).replace(/\\/g, '/'), lines: l });
    }
  })(dir);
  perFile.sort((a, b) => b.lines - a.lines);
  return { files, lines, bytes, largest: perFile.slice(0, 4) };
}

async function measure(appDir, tag) {
  const resolve = appDir;
  const t0 = process.hrtime.bigint();
  const d = await bootApp({ appDir: resolve, workdir: tmpWork(tag), seedPath: SEED });
  const bootMs = Number(process.hrtime.bigint() - t0) / 1e6;

  // 交互往返：新增设备 10 次（表单 → 持久化 → 重渲染）
  const addTimes = [];
  for (let i = 0; i < 10; i++) {
    const a = process.hrtime.bigint();
    await d.addDevice({ code: 'BN-' + tag + '-' + i, name: '基准设备' + i, location: '泵房', status: 'normal', next: '2027-05-05', note: 'bench' });
    addTimes.push(Number(process.hrtime.bigint() - a) / 1e6);
  }
  // 过滤 10 次
  const filterTimes = [];
  for (let i = 0; i < 10; i++) {
    const a = process.hrtime.bigint();
    await d.setFilter(i % 2 ? '车间' : '泵');
    filterTimes.push(Number(process.hrtime.bigint() - a) / 1e6);
  }
  await d.setFilter('');
  // 导出 3 次（100 台过滤视图）
  const exportTimes = [];
  for (let i = 0; i < 3; i++) {
    const a = process.hrtime.bigint();
    await d.exportCsv();
    exportTimes.push(Number(process.hrtime.bigint() - a) / 1e6);
  }
  // 暖启动：迁移/首次落盘完成后的第二次启动（同一 userData 目录）
  const w0 = process.hrtime.bigint();
  const d2 = await d.relaunch();
  const warmMs = Number(process.hrtime.bigint() - w0) / 1e6;
  await d2.settle();
  fs.rmSync(d.workdir, { recursive: true, force: true });

  const stat = (arr) => {
    const s = [...arr].sort((x, y) => x - y);
    const med = s[Math.floor(s.length / 2)];
    const p90 = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
    const round = (v) => Math.round(v * 100) / 100;
    return { median_ms: round(med), p90_ms: round(p90), min_ms: round(s[0]), max_ms: round(s[s.length - 1]) };
  };
  return {
    cold_boot_ms: Math.round(bootMs * 100) / 100,
    warm_boot_ms: Math.round(warmMs * 100) / 100,
    add_device_ms: stat(addTimes),
    filter_ms: stat(filterTimes),
    export_csv_ms: stat(exportTimes),
  };
}

(async () => {
  const initialDir = path.resolve(process.argv[2]);
  const referenceDir = path.resolve(process.argv[3]);
  const out = {
    measured_at: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    note: 'non-gating evidence of no performance regression; jsdom-driven, 10x addDevice / 10x filter / 3x exportCsv, single process',
    initial: { interact: await measure(initialDir, 'initial'), source: sizeStats(initialDir) },
    reference: { interact: await measure(referenceDir, 'reference'), source: sizeStats(referenceDir) },
  };
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
  process.exit(0);
})().catch((e) => {
  process.stderr.write(String(e && e.stack || e) + '\n');
  process.exit(1);
});

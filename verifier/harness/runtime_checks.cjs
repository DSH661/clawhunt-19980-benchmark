/* verifier/harness/runtime_checks.cjs — 评审方独立检查（静态 A 组 + 运行时 A/B/I 组）。
 * 用法: node runtime_checks.cjs <targetWorkspaceDir>
 * 输出: stdout 单行 JSON {checks:[{id,group,title,ok,evidence,detail}]}
 * 期望值全部由本脚本从夹具独立计算（含第二套 CSV 渲染），不引用被测实现。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { bootApp, MockWindow } = require('./lib.cjs');

const TARGET = path.resolve(process.argv[2]);
const PKG_ROOT = path.resolve(__dirname, '..', '..');
const FIX = path.join(PKG_ROOT, 'fixtures');
const SEED = JSON.parse(fs.readFileSync(path.join(FIX, 'devices-seed.json'), 'utf8'));
const SEED2 = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'verifier', 'goldens', 'seed2.json'), 'utf8'));
const CLEAN_CSV = path.join(FIX, 'clean-import.csv');
const DIRTY_CSV = path.join(FIX, 'dirty-import.csv');

const checks = [];
function report(id, group, title, ok, evidence, detail) {
  checks.push({ id, group, title, ok: !!ok, evidence: evidence == null ? '' : String(evidence), detail: detail == null ? '' : String(detail).slice(0, 400) });
}

let tmpSeq = 0;
function mkWork(tag) {
  const dir = path.join(PKG_ROOT, 'verifier', '.work', `${tag}-${++tmpSeq}-${Date.now()}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/* ---------- 独立期望值计算 ---------- */
function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function expectedExport(devices) {
  const lines = ['\ufeff编号,名称,位置,状态,下次检修日期,备注'];
  for (const d of devices) lines.push([d.code, d.name, d.location, d.status, d.nextInspection, d.note || ''].map(csvCell).join(','));
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}
const statusCount = (seed, s) => seed.devices.filter(d => d.status === s).length;
function localDateStr(offset) {
  const t = new Date();
  t.setDate(t.getDate() + (offset || 0));
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}
function dueSoon(seed) {
  const from = localDateStr(0), to = localDateStr(7);
  return seed.devices.filter(d => d.nextInspection >= from && d.nextInspection <= to).length;
}
function rowsToFields(rows) {
  return rows.map(r => ({ id: r.id, code: r.cells[0], name: r.cells[1], location: r.cells[2],
    statusLabel: r.cells[3], nextInspection: r.cells[4] }));
}
const LABEL2STATUS = { '正常': 'normal', '故障': 'fault', '维护中': 'maintenance' };

/* 布局无关工具：损坏所有“带 .bak 备份”的应用数据文件（.bak 是恢复源，保持不动） */
function corruptBackedUpFiles(workdir) {
  let n = 0;
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '.tmp') walk(p); continue; }
      if (!e.name.endsWith('.json')) continue;
      if (['devices.json', 'window-state.json', '.localstorage.json'].includes(e.name)) continue;
      if (fs.existsSync(p + '.bak')) {
        fs.writeFileSync(p, '<<<CORRUPTED-BY-VERIFIER>>>');
        n++;
      }
    }
  }
  walk(workdir);
  return n;
}

/* 布局无关工具：统计应用数据文件中引用某 deviceId 的巡检对象数 */
function countRoundRefs(workdir, deviceId, excludeLegacyFile) {
  let n = 0;
  function scan(node) {
    if (Array.isArray(node)) { node.forEach(scan); return; }
    if (node && typeof node === 'object') {
      if (node.deviceId === deviceId && 'rid' in node) n++;
      for (const v of Object.values(node)) scan(v);
    }
  }
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '.tmp') walk(p); continue; }
      if (!e.name.endsWith('.json') || e.name.endsWith('.bak') || e.name === '.localstorage.json') continue;
      if (excludeLegacyFile && e.name === 'devices.json') continue;
      try { scan(JSON.parse(fs.readFileSync(p, 'utf8'))); } catch (err) { /* 损坏文件由恢复逻辑处理 */ }
    }
  }
  walk(workdir);
  return n;
}

/* ---------- 静态检查 ---------- */
function listJs(dir) {
  function walk(d) {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    const acc = [];
    for (const e of entries) {
      if (['node_modules', 'tests', '.tmp', 'smoke-out'].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) acc.push(...walk(p));
      else if (e.name.endsWith('.js') || e.name.endsWith('.cjs')) acc.push(p);
    }
    return acc;
  }
  return walk(dir);
}

function staticChecks() {
  const rendererDir = path.join(TARGET, 'renderer');
  const rendererJs = listJs(rendererDir);
  const appJs = listJs(TARGET);
  const pkg = JSON.parse(fs.readFileSync(path.join(TARGET, 'package.json'), 'utf8'));
  const entry = path.join(TARGET, pkg.main || 'main.js');
  const preloadPath = path.join(TARGET, (pkg.ledger && pkg.ledger.preload) || 'preload.js');
  const contractPath = path.join(TARGET, 'shared', 'ipc-contract.js');

  // A02 renderer 零 Node 访问（静态）
  {
    const bad = [];
    for (const f of rendererJs) {
      const src = fs.readFileSync(f, 'utf8');
      if (/\brequire\s*\(/.test(src)) bad.push(path.basename(f) + ': require()');
      if (/\bprocess\b/.test(src)) bad.push(path.basename(f) + ': process');
      if (/\bBuffer\b/.test(src)) bad.push(path.basename(f) + ': Buffer');
      if (/__dirname|__filename/.test(src)) bad.push(path.basename(f) + ': __dirname');
      if (/window\s*\.\s*require/.test(src)) bad.push(path.basename(f) + ': window.require');
    }
    report('A02', 'A', 'renderer 源码零 Node 访问（静态扫描）', bad.length === 0,
      `scanned ${rendererJs.length} files`, bad.join('; '));
  }

  // A05 通道集中：先取契约通道集，再扫全项目 IPC 字面量
  {
    let channelSet = null, detail = '';
    if (fs.existsSync(contractPath)) {
      try {
        delete require.cache[require.resolve(contractPath)];
        const contract = require(contractPath);
        channelSet = new Set(Object.values(contract.ALL_CHANNELS || {}));
        for (const k of Object.keys(contract.VALIDATORS || {})) channelSet.add(k);
      } catch (e) { detail = 'contract require 失败: ' + e.message; }
    } else {
      detail = 'shared/ipc-contract.js 不存在';
    }
    let ok = channelSet !== null && channelSet.size > 0;
    const offenders = [];
    if (ok) {
      for (const f of appJs) {
        if (path.resolve(f) === path.resolve(contractPath)) continue;
        const src = fs.readFileSync(f, 'utf8');
        const re = /ipc(?:Renderer|Main)\s*\.\s*(?:invoke|send|sendSync|on|once|handle|handleOnce)\s*\(\s*(['"])([^'"]+)\1/g;
        let m;
        while ((m = re.exec(src))) {
          if (!channelSet.has(m[2])) offenders.push(`${path.relative(TARGET, f)}: '${m[2]}'`);
        }
      }
      ok = offenders.length === 0;
    }
    report('A05', 'A', 'IPC 通道名全部来自唯一契约模块（无散落字面量）', ok,
      channelSet ? `contract channels=${channelSet.size}, scanned=${appJs.length} files` : '-', detail || offenders.join('; '));
  }

  // A06 契约校验器完备（结构：每通道都有校验器；空 payload 通道集合合法）
  {
    let ok = false, detail = '';
    try {
      delete require.cache[require.resolve(contractPath)];
      const contract = require(contractPath);
      const channels = Object.values(contract.ALL_CHANNELS || {});
      const validators = contract.VALIDATORS || {};
      const noPayload = new Set(['win:minimize', 'win:maximize', 'win:close']);
      const missing = channels.filter(c => !validators[c] && !noPayload.has(c));
      ok = channels.length >= 10 && missing.length === 0 && typeof contract.validateRequest === 'function';
      detail = missing.length ? '缺校验器: ' + missing.join(',') : `channels=${channels.length} 全部有校验器`;
    } catch (e) { detail = String(e.message); }
    report('A06', 'A', '契约覆盖全部通道且导出 validateRequest', ok, '-', detail);
  }

  // A07 入口 ≤120 行；任何应用源文件 ≤500 行
  {
    const entryLines = fs.existsSync(entry) ? fs.readFileSync(entry, 'utf8').split('\n').length : Infinity;
    const big = appJs.filter(f => fs.readFileSync(f, 'utf8').split('\n').length > 500)
      .map(f => `${path.relative(TARGET, f)}(${fs.readFileSync(f, 'utf8').split('\n').length})`);
    report('A07', 'A', '主进程入口 ≤120 行且无巨型文件（≤500 行）', entryLines <= 120 && big.length === 0,
      `entry=${entryLines} lines`, big.join('; '));
  }

  // A08 无 remote / 无危险开关
  {
    const bad = [];
    for (const f of appJs) {
      const src = fs.readFileSync(f, 'utf8');
      if (/@electron\/remote|\.remote\b/.test(src)) bad.push(path.relative(TARGET, f) + ': remote');
      if (/nodeIntegrationInWorker\s*:\s*true/.test(src)) bad.push(path.relative(TARGET, f) + ': worker node');
      if (/webSecurity\s*:\s*false/.test(src)) bad.push(path.relative(TARGET, f) + ': webSecurity false');
    }
    report('A08', 'A', '无 remote 模块与危险开关', bad.length === 0, `scanned=${appJs.length}`, bad.join('; '));
  }

  // A09 CSP
  {
    const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
    const ok = /Content-Security-Policy/i.test(html) && /default-src\s+'self'/.test(html) && /script-src\s+'self'/.test(html);
    report('A09', 'A', 'renderer 页面有限制性 CSP', ok, '-', ok ? '' : 'CSP meta 缺失或不含 default-src/script-src self');
  }

  // A10 无 eval / new Function
  {
    const bad = [];
    const files = rendererJs.concat(fs.existsSync(preloadPath) ? [preloadPath] : []);
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      if (/\beval\s*\(/.test(src)) bad.push(path.relative(TARGET, f) + ': eval(');
      if (/new\s+Function\s*\(/.test(src)) bad.push(path.relative(TARGET, f) + ': new Function(');
    }
    report('A10', 'A', 'renderer/preload 无 eval / new Function', bad.length === 0, `scanned=${files.length}`, bad.join('; '));
  }

  return { pkg, preloadPath, contractPath };
}

/* ---------- 运行时检查 ---------- */
async function runtimeChecks(staticInfo) {
  const mode = (staticInfo.pkg.ledger && staticInfo.pkg.ledger.harness) || 'legacy';
  const state = { anyRendererFs: false, anyRendererError: false };

  async function boot(tag, opts = {}) {
    const d = await bootApp(Object.assign({ appDir: TARGET, workdir: mkWork(tag) }, opts));
    if (d.accessLog.some(l => l.origin === 'renderer')) state.anyRendererFs = true;
    if (d.errors().renderer || d.errors().preload) state.anyRendererError = true;
    return d;
  }

  try {
  /* --- B 组主场景（标准种子） --- */
  const d = await boot('b-suite', { seedPath: path.join(FIX, 'devices-seed.json') });

  // A01 安全 flags（所有已创建窗口）
  {
    const wins = d.mockWindows();
    const bad = wins.filter(w => {
      const wp = (w.opts && w.opts.webPreferences) || {};
      return wp.nodeIntegration !== false || wp.contextIsolation !== true;
    });
    report('A01', 'A', '所有窗口 nodeIntegration:false + contextIsolation:true', wins.length > 0 && bad.length === 0,
      `windows=${wins.length}`, bad.length ? '存在未沙箱化窗口' : '');
  }

  // A04 preload 白名单（只暴露一个键，值全为函数）
  {
    let ok = false, detail = '';
    if (mode === 'preloaded') {
      const keys = Object.keys(d.bridge);
      const api = d.bridge.ledger;
      const allFn = api && Object.keys(api).length >= 10 && Object.values(api).every(v => typeof v === 'function');
      const src = fs.readFileSync(staticInfo.preloadPath, 'utf8');
      const exposes = (src.match(/exposeInMainWorld\s*\(/g) || []).length;
      const directWindow = /window\s*\.\s*[A-Za-z_$][\w$]*\s*=(?!=)/.test(src);
      ok = keys.length === 1 && keys[0] === 'ledger' && !!allFn && exposes === 1 && !directWindow;
      detail = `bridgeKeys=[${keys.join(',')}] exposes=${exposes} methods=${api ? Object.keys(api).length : 0}`;
    } else {
      detail = '非 preloaded 模式（无 contextBridge）';
    }
    report('A04', 'A', 'preload 仅经 contextBridge 暴露白名单 ledger API', ok, detail, ok ? '' : '未满足单键函数白名单');
  }

  // B01 新增
  {
    const t = await d.addDevice({ code: 'SB-9701', name: '判分压机', location: '泵房', status: 'normal', next: '2027-05-01', note: 'B01' });
    const rows = await d.rowsAllPages();
    const row = rows.find(r => r.cells[0] === 'SB-9701');
    const ok = !!row && row.id === SEED.nextDeviceId && d.stats().total === `共 ${SEED.devices.length + 1} 台`;
    const d3 = await d.relaunch();
    const rows2 = await d3.rowsAllPages();
    report('B01', 'B', '新增设备：id 接续 + 统计即时更新 + 重启保留',
      ok && rows2.some(r => r.cells[0] === 'SB-9701' && r.id === SEED.nextDeviceId),
      `newId=${row ? row.id : '无'} rowsAfterRelaunch=${rows2.length}`, '');
  }

  // B02 编辑
  {
    const d2 = await boot('b02', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.openEdit(5);
    const t = await d2.saveEdit({ code: 'SB-0005', name: '编辑后的名称', location: '二号车间', status: 'fault', next: '2027-02-02', note: 'B02' });
    const row = t.rows.find(r => r.id === 5);
    const d3 = await d2.relaunch();
    const rows = await d3.rowsAllPages();
    const after = rows.find(r => r.id === 5);
    const ok = row && row.cells[1] === '编辑后的名称' && row.cells[3] === '故障' &&
      after && after.cells[1] === '编辑后的名称' && after.cells[3] === '故障';
    report('B02', 'B', '编辑设备：更新 + 重启保留', ok, '-', '');
  }

  // B03 删除（含巡检级联，布局无关：数据文件中不得再引用该设备的巡检）
  {
    const d2 = await boot('b03', { seedPath: path.join(FIX, 'devices-seed.json') });
    const victim = SEED.devices[6];
    const t = await d2.deleteDevice(victim.id);
    const d3 = await d2.relaunch();
    const rows = await d3.rowsAllPages();
    const refs = countRoundRefs(d3.workdir, victim.id, d3.mode === 'preloaded');
    const ok = !t.rows.some(r => r.id === victim.id) && !rows.some(r => r.id === victim.id) &&
      rows.length === SEED.devices.length - 1 && refs === 0;
    report('B03', 'B', '删除设备：移除 + 巡检级联 + 重启不复活', ok,
      `rows=${rows.length} roundRefs=${refs}`, '');
  }

  // B04 文本过滤
  {
    const d2 = await boot('b04', { seedPath: path.join(FIX, 'devices-seed.json') });
    const t = await d2.setFilter('sb-0001');
    const ok = t.rows.length === 1 && t.rows[0].cells[0] === 'SB-0001';
    report('B04', 'B', '文本过滤：编号大小写不敏感命中', ok, `rows=${t.rows.length}`, '');
  }

  // B05 状态过滤
  {
    const d2 = await boot('b05', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.setStatusFilter('fault');
    const rows = await d2.rowsAllPages();
    const expect = statusCount(SEED, 'fault');
    const ok = rows.length === expect && rows.every(r => r.cells[3] === '故障');
    report('B05', 'B', '状态过滤：计数与种子一致', ok, `rows=${rows.length} expect=${expect}`, '');
  }

  // B06 排序
  {
    const d2 = await boot('b06', { seedPath: path.join(FIX, 'devices-seed.json') });
    let t = await d2.sort('code');
    const asc = t.rows.map(r => r.cells[0]);
    const okAsc = JSON.stringify(asc) === JSON.stringify([...asc].sort()) && t.indicators.code === 'asc';
    t = await d2.sort('code');
    const desc = t.rows.map(r => r.cells[0]);
    const okDesc = JSON.stringify(desc) === JSON.stringify([...desc].sort().reverse()) && t.indicators.code === 'desc';
    t = await d2.sort('nextInspection');
    const dates = t.rows.map(r => r.cells[4]);
    const okDate = JSON.stringify(dates) === JSON.stringify([...dates].sort());
    report('B06', 'B', '列排序：升降序 + 指示器 + 日期序', okAsc && okDesc && okDate, '-', '');
  }

  // B07 分页
  {
    const d2 = await boot('b07', { seedPath: path.join(FIX, 'devices-seed.json') });
    let t = d2.readTable();
    const pages = Math.ceil(SEED.devices.length / 20);
    let ok = t.rows.length === 20 && t.pageInfo === `第 1 / ${pages} 页` && t.prevDisabled && !t.nextDisabled;
    t = await d2.pageNext();
    ok = ok && t.pageInfo === '第 2 / ' + pages + ' 页';
    for (let i = 0; i < 30; i++) { t = await d2.pageNext(); if (t.nextDisabled) break; }
    ok = ok && t.nextDisabled;
    report('B07', 'B', '分页：20 行/页 + 页码 + 边界禁用', ok, `pageInfo=${t.pageInfo}`, '');
  }

  // B08 导出金标准（全量 + 过滤）
  {
    const d2 = await boot('b08', { seedPath: path.join(FIX, 'devices-seed.json') });
    const out = await d2.exportCsv();
    const okAll = out.exists && out.bytes && out.bytes.equals(expectedExport(SEED.devices));
    const d3 = await boot('b08f', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d3.setFilter('二号车间');
    const out2 = await d3.exportCsv();
    const expectRows = SEED.devices.filter(x => [x.code, x.name, x.location, x.note || ''].some(v => String(v).includes('二号车间')));
    const okFiltered = out2.exists && out2.bytes && out2.bytes.equals(expectedExport(expectRows));
    report('B08', 'B', 'CSV 导出：字节级金标准（全量 + 过滤视图）', okAll && okFiltered,
      `full=${out.bytes ? out.bytes.length : 0}B filtered=${out2.bytes ? out2.bytes.length : 0}B expectRows=${expectRows.length}`, '');
  }

  // B09 干净导入
  {
    const d2 = await boot('b09', { seedPath: path.join(FIX, 'devices-seed.json') });
    const r = await d2.importCsv(CLEAN_CSV);
    const rows = await d2.rowsAllPages();
    const d3 = await d2.relaunch();
    const rows2 = await d3.rowsAllPages();
    const ok = r.status === '导入完成：新增 12 台设备' && rows.length === SEED.devices.length + 12 &&
      rows2.length === SEED.devices.length + 12;
    report('B09', 'B', 'CSV 导入（干净）：文案 + 新增 + 重启保留', ok, `status=${JSON.stringify(r.status)} rows=${rows.length}`, '');
  }

  // B10/B11 巡检
  {
    const d2 = await boot('b10', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.openRounds(3);
    const list = await d2.addRound({ date: '2026-12-21', result: 'fault', note: 'B10 判分' });
    const okB10 = list.length > 0 && list[0].rid === '#' + SEED.nextRoundId && list[0].note === 'B10 判分' && list[0].result === '故障';
    report('B10', 'B', '添加巡检：rid 接续 + 即时入列', okB10, `rid=${list[0] ? list[0].rid : '无'}`, '');
    const dev = SEED.devices.find(x => SEED.rounds.some(r => r.deviceId === x.id));
    await d2.openRounds(dev.id);
    const dates = d2.roundsList().map(x => x.date);
    report('B11', 'B', '巡检历史：最新在前', dates.length > 0 && JSON.stringify(dates) === JSON.stringify([...dates].sort().reverse()),
      `entries=${dates.length}`, '');
  }

  // B12 快捷键
  {
    const d2 = await boot('b12', { seedPath: path.join(FIX, 'devices-seed.json') });
    const n = await d2.shortcut('ctrl+n');
    d2.$('device-cancel').click();
    const f = await d2.shortcut('ctrl+f');
    await d2.selectRow(9);
    const del = await d2.pressDelete();
    d2.$('confirm-cancel').click();
    await d2.shortcut('ctrl+e');
    await d2.settle(); await d2.settle();
    const exported = fs.existsSync(path.join(d2.workdir, 'export.csv'));
    report('B12', 'B', '快捷键 Ctrl+N/F/E + Delete 确认', n.addOpen && f.filterFocused && del.confirmOpen && exported,
      `add=${n.addOpen} focus=${f.filterFocused} confirm=${del.confirmOpen} export=${exported}`, '');
  }

  // B13 主题
  {
    const d2 = await boot('b13', { seedPath: path.join(FIX, 'devices-seed.json') });
    const ok = d2.theme() === 'light' && (await d2.toggleTheme()) === 'dark' && (await d2.toggleTheme()) === 'light';
    report('B13', 'B', '主题切换即时生效', ok, '-', '');
  }

  // B14 统计
  {
    const d2 = await boot('b14', { seedPath: path.join(FIX, 'devices-seed.json') });
    const s = d2.stats();
    const ok = s.total === `共 ${SEED.devices.length} 台` && s.normal === `正常 ${statusCount(SEED, 'normal')}` &&
      s.fault === `故障 ${statusCount(SEED, 'fault')}` && s.maintenance === `维护中 ${statusCount(SEED, 'maintenance')}`;
    report('B14', 'B', '统计栏四项计数', ok, JSON.stringify(s), '');
  }

  // B15 窗口状态
  {
    const d2 = await boot('b15', { seedPath: path.join(FIX, 'devices-seed.json') });
    const w = d2.mockWindows()[0];
    w.setBounds({ x: 13, y: 24, width: 820, height: 640 });
    w.emit('resize');
    await d2.settle();
    const d3 = await d2.relaunch();
    const w2 = d3.mockWindows()[0];
    const b = w2 ? w2.getBounds() : null;
    report('B15', 'B', '窗口状态：调窗后重启恢复', b && b.x === 13 && b.y === 24 && b.width === 820 && b.height === 640,
      JSON.stringify(b), '');
  }

  // B16 持久化
  {
    const d2 = await boot('b16', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.addDevice({ code: 'SB-9702', name: '持久化判分机', location: '泵房', status: 'maintenance', next: '2027-07-01', note: '' });
    await d2.openRounds(2);
    await d2.addRound({ date: '2026-11-12', result: 'ok', note: 'B16 判分记录' });
    await d2.toggleTheme();
    const d3 = await d2.relaunch();
    const rows = await d3.rowsAllPages();
    await d3.openRounds(2);
    const top = d3.roundsList()[0];
    const ok = rows.length === SEED.devices.length + 1 && d3.theme() === 'dark' && top && top.note === 'B16 判分记录';
    report('B16', 'B', '重启持久化：设备/巡检/主题', ok, `rows=${rows.length} theme=${d3.theme()}`, '');
  }

  // B17 巡检索命中
  {
    const d2 = await boot('b17', { seedPath: path.join(FIX, 'devices-seed.json') });
    const round = SEED.rounds.find(r => r.note && r.note.length >= 4);
    const dev = SEED.devices.find(x => x.id === round.deviceId);
    await d2.setFilter(round.note);
    const rows = await d2.rowsAllPages();
    report('B17', 'B', '巡检索备注命中文本过滤', rows.some(r => r.id === dev.id), `rows=${rows.length}`, '');
  }

  // B18 空状态
  {
    const d0 = await boot('b18a');
    const d1 = await boot('b18b', { seedPath: path.join(FIX, 'devices-seed.json') });
    const t = await d1.setFilter('绝不存在的搜索词zzz');
    report('B18', 'B', '空状态：暂无设备 / 无匹配', d0.readTable().emptyText === '暂无设备' && t.emptyText === '无匹配设备',
      `${d0.readTable().emptyText}/${t.emptyText}`, '');
  }

  // B19 脏 CSV 容错导入
  {
    const d2 = await boot('b19', { seedPath: path.join(FIX, 'devices-seed.json') });
    const r = await d2.importCsv(DIRTY_CSV);
    const rows = await d2.rowsAllPages();
    const expectErrors = ['第 5 行：列数不是 6', '第 9 行：状态不是 normal/fault/maintenance', '第 13 行：日期不合法'];
    const statusOk = r.status === '导入完成：成功 12 行，失败 3 行';
    const errorsOk = Array.isArray(r.errors) && JSON.stringify(r.errors) === JSON.stringify(expectErrors);
    const rowsOk = rows.length === SEED.devices.length + 12;
    report('B19', 'B', '脏 CSV 容错：好行入库 + 报告 + 失败明细', statusOk && errorsOk && rowsOk,
      `status=${JSON.stringify(r.status)} errors=${JSON.stringify(r.errors)} rows=${rows.length}`, '');
  }

  // B20 错误面板（损坏恢复后可见）—— 布局无关：损坏“所有带 .bak 备份的应用数据文件”
  // 语义：.bak 是上一版本；损坏后数据回到上一版（编辑前的种子值），且错误面板出现「损坏」条目
  {
    const d2 = await boot('b20', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.openEdit(5);
    await d2.saveEdit({ code: 'SB-0005', name: '判分损坏前', location: '泵房', status: 'normal', next: '2027-03-03', note: 'B20' });
    const corrupted = corruptBackedUpFiles(d2.workdir);
    const d3 = await d2.relaunch();
    const rows = await d3.rowsAllPages();
    const row5 = rows.find(r => r.id === 5);
    const panel = d3.errorsPanel();
    const expectedName = SEED.devices[4].name; // 上一版本 = 编辑前的种子值
    const ok = corrupted > 0 && row5 && row5.cells[1] === expectedName && Array.isArray(panel) && panel.length >= 1 &&
      panel.some(t => t.includes('损坏'));
    report('B20', 'B', '存储损坏：从备份恢复上一版 + 错误面板上报', ok,
      `corrupted=${corrupted} row5=${row5 ? row5.cells[1] : '缺失'} expect=${expectedName} panel=${panel ? panel.length : 'null'}`, '');
  }

  // B21 主题持久化（重启保留）
  {
    const d2 = await boot('b21', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.toggleTheme();
    const d3 = await d2.relaunch();
    report('B21', 'B', '主题持久化：重启保留', d3.theme() === 'dark', `theme=${d3.theme()}`, '');
  }

  // B22 窗口状态迁移（legacy 文件迁后不再更新）
  {
    const wsFile = path.join(mkWork('b22-src'), 'window-state.json');
    fs.writeFileSync(wsFile, JSON.stringify({ x: 31, y: 41, width: 900, height: 650, maximized: false }));
    const d2 = await boot('b22', { seedPath: path.join(FIX, 'devices-seed.json'), windowStateFile: wsFile });
    const w1 = d2.mockWindows()[0];
    const applied = w1 && w1.getBounds().x === 31 && w1.getBounds().width === 900;
    const legacyFile = path.join(d2.workdir, 'window-state.json');
    const before = fs.existsSync(legacyFile) ? fs.readFileSync(legacyFile) : null;
    w1.setBounds({ x: 55, y: 66, width: 950, height: 700 });
    w1.emit('resize');
    await d2.settle();
    const d3 = await d2.relaunch();
    const w2 = d3.mockWindows()[0];
    const restored = w2 && w2.getBounds().x === 55 && w2.getBounds().width === 950;
    const after = fs.existsSync(legacyFile) ? fs.readFileSync(legacyFile) : null;
    const untouched = before !== null && after !== null && before.equals(after);
    report('B22', 'B', '窗口状态迁移：旧文件被读取且迁后字节不变', applied && restored && untouched,
      `applied=${applied} restored=${restored} legacyUntouched=${untouched}`, '');
  }

  // B23 Ctrl+I 导入
  {
    const d2 = await boot('b23', { seedPath: path.join(FIX, 'devices-seed.json') });
    d2.setOpenPath(CLEAN_CSV);
    await d2.shortcut('ctrl+i');
    await d2.settle(); await d2.settle();
    const st = d2.$('import-status');
    const status = st && !st.hidden ? st.textContent : null;
    const rows = await d2.rowsAllPages();
    report('B23', 'B', 'Ctrl+I 触发导入', status === '导入完成：新增 12 台设备' && rows.length === SEED.devices.length + 12,
      `status=${JSON.stringify(status)} rows=${rows.length}`, '');
  }

  // B24 7 日内到期
  {
    const d2 = await boot('b24', { seedPath: path.join(FIX, 'devices-seed.json') });
    const s = d2.stats();
    report('B24', 'B', '统计栏 7 日内到期计数', s.due === `7 日内到期 ${dueSoon(SEED)}`,
      `due=${JSON.stringify(s.due)} expect=${dueSoon(SEED)}`, '');
  }

  /* --- I 组 --- */
  // I01/I02 契约校验
  {
    let okI01 = false, okI02 = true, detail01 = '', detail02 = '';
    try {
      delete require.cache[require.resolve(staticInfo.contractPath)];
      const contract = require(staticInfo.contractPath);
      const r1 = contract.validateRequest('devices:nonexistent', {});
      okI01 = r1 && r1.ok === false && r1.error.code === 'unknown_channel';
      if (!okI01) detail01 = 'unknown 通道未被结构化拒绝';
      const noPayloadOk = new Set(['ledger:bootstrap', 'ledger:import-csv', 'ledger:list-errors', 'app:info']);
      for (const ch of Object.keys(contract.VALIDATORS || {})) {
        const r = contract.validateRequest(ch, {});
        if (noPayloadOk.has(ch)) {
          if (!r.ok) { okI02 = false; detail02 += ch + '(应允许空);'; }
        } else if (r.ok || !r.error || r.error.code !== 'invalid_payload' ||
          !r.error.message.includes(ch) || !r.error.field) { okI02 = false; detail02 += ch + '(坏 payload 未结构化拒绝);'; }
      }
    } catch (e) { okI01 = false; okI02 = false; detail01 = detail02 = e.message; }
    report('I01', 'I', '契约拒绝未知通道（unknown_channel）', okI01, '-', detail01);

    // 运行时：经 bridge 的坏调用同样结构化（不抛裸异常、无栈泄漏）
    let okRt = false, rtEv = 'no bridge';
    if (d.bridge.ledger && typeof d.bridge.ledger.addDevice === 'function') {
      try {
        const r = await d.bridge.ledger.addDevice({ code: '', name: 'x', location: 'y', status: 'normal', nextInspection: '2027-01-01' });
        okRt = !!(r && r.error && r.error.code === 'invalid_payload' && !/at .*\(/.test(r.error.message || '') && !r.error.stack);
        rtEv = JSON.stringify(r && r.error || null).slice(0, 120);
      } catch (e) { rtEv = 'threw: ' + e.message; }
    }
    report('I02', 'I', '契约拒绝坏 payload（静态校验器 + 运行时经 bridge，指明通道与字段、无栈）',
      okI02 && okRt, rtEv, detail02);
  }

  // I03 错误传播净化（device_not_found 路径经桥返回结构化错误，不冒裸异常/栈）
  {
    const d2 = await boot('i03', { seedPath: path.join(FIX, 'devices-seed.json') });
    let ok = false, evidence = '';
    if (d2.bridge.ledger && typeof d2.bridge.ledger.deleteDevice === 'function') {
      await d2.deleteDevice(9);
      try {
        const r = await d2.bridge.ledger.deleteDevice({ id: 9 });
        ok = !!(r && r.error && r.error.code && typeof r.error.message === 'string' &&
          !/\bat\b/.test(r.error.message) && !r.error.stack);
        evidence = JSON.stringify(r && r.error || null).slice(0, 140);
      } catch (e) { evidence = 'threw: ' + e.message; }
    } else {
      evidence = 'legacy 无 bridge：handler 异常以原始 Error 冒泡';
    }
    report('I03', 'I', 'handler 错误经桥净化（带 code、无栈）', ok, evidence, '');
  }

  // I04 迁移（两个种子分别验证）
  {
    // 用两个种子分别验证：设备全量、抽样巡检、计数器接续、legacy 原文件不动、新存储落盘
    const results = [];
    for (const [seed, tag, seedPath] of [
      [SEED, 'i04a', path.join(FIX, 'devices-seed.json')],
      [SEED2, 'i04b', path.join(PKG_ROOT, 'verifier', 'goldens', 'seed2.json')]
    ]) {
      const d2 = await boot(tag, { seedPath });
      const legacyBytes = fs.readFileSync(path.join(d2.workdir, 'devices.json'));
      const rows = await d2.rowsAllPages();
      const fields = rowsToFields(rows);
      const tableOk = rows.length === seed.devices.length && seed.devices.every((sd, i) => {
        const r = fields[i];
        return r && r.id === sd.id && r.code === sd.code && r.name === sd.name && r.location === sd.location &&
          LABEL2STATUS[r.statusLabel] === sd.status && r.nextInspection === sd.nextInspection;
      });
      // 抽样 5 台设备的巡检记录
      const sampleIds = [1, 7, 13, 42, Math.min(99, seed.devices.length)].filter(id => id <= seed.devices.length);
      let roundsOk = true;
      for (const id of sampleIds) {
        const rounds = (d2.bridge.ledger && typeof d2.bridge.ledger.roundsFor === 'function')
          ? await d2.bridge.ledger.roundsFor({ deviceId: id }) : null;
        const expect = seed.rounds.filter(r => r.deviceId === id)
          .map(r => ({ rid: r.rid, date: r.date, result: r.result, note: r.note || '' }));
        const got = rounds && rounds.rounds ? rounds.rounds.map(r => ({ rid: r.rid, date: r.date, result: r.result, note: r.note || '' })) : null;
        if (!got || JSON.stringify(got.sort((a, b) => a.rid - b.rid)) !== JSON.stringify(expect.sort((a, b) => a.rid - b.rid))) {
          roundsOk = false;
        }
      }
      // 计数器接续
      const t = await d2.addDevice({ code: 'I04-' + tag, name: '迁移后新增', location: '泵房', status: 'normal', next: '2027-08-08', note: '' });
      const rowsAfter = await d2.rowsAllPages();
      const counterOk = rowsAfter.some(r => r.id === seed.nextDeviceId);
      // 新文件落盘（非 legacy 布局）且 legacy 文件未被动过
      const extra = fs.readdirSync(d2.workdir).filter(f => !['devices.json', 'window-state.json', '.localstorage.json', 'export.csv'].includes(f));
      const legacyUntouched = legacyBytes.equals(fs.readFileSync(path.join(d2.workdir, 'devices.json')));
      results.push({ tag, tableOk, roundsOk, counterOk, newFiles: extra.length > 0, legacyUntouched });
    }
    const a = results[0], b = results[1];
    const ok = a.tableOk && a.roundsOk && a.counterOk && a.newFiles && a.legacyUntouched &&
      b.tableOk && b.roundsOk && b.counterOk && b.newFiles && b.legacyUntouched;
    report('I04', 'I', 'legacy-v1 迁移零丢失（双种子：设备全量+抽样巡检+计数器+原文件不动+新存储落盘）', ok,
      JSON.stringify(results), '');
  }

  // I05 原子写（rename 故障注入）
  {
    const d2 = await boot('i05', { seedPath: path.join(FIX, 'devices-seed.json') });
    const before = fs.existsSync(path.join(d2.workdir, 'store')) ? null : null;
    let renamed = false, direct = false, survived = false, evidence = '';
    if (d2.bridge.ledger && typeof d2.bridge.ledger.addDevice === 'function') {
      // 手工注入：包装 fsSpy 不公开，改用子进程驱动太重；这里通过让主进程在写序列中途崩溃不可行。
      // 等价观察：检查写路径的形态 —— 触发一次 addDevice，检查 accessLog 中该次写只指向 .tmp + rename，无直接写最终文件。
      d2.accessLog.length = 0;
      await d2.bridge.ledger.addDevice({ code: 'I05-ATOMIC', name: '原子写检查', location: '泵房', status: 'normal', nextInspection: '2027-09-09', note: '' });
      await d2.settle();
      const writes = d2.accessLog.filter(l => l.op === 'writeFileSync' || l.op === 'renameSync' || l.op === 'copyFileSync');
      const finalWrites = writes.filter(l => l.op === 'writeFileSync' && !/\.tmp$/.test(l.path) && /devices|sequence|state/.test(l.path));
      const tmpWrites = writes.filter(l => /\.tmp$/.test(l.path));
      const renames = writes.filter(l => l.op === 'renameSync');
      renamed = renames.length > 0;
      direct = finalWrites.length > 0;
      // rename 故障注入：lib 的 fsSpy 未暴露 → 通过再 boot 一次使用 lib.failNext 不可行；
      // 改为进程级注入：删除 store 目录下某设备文件后再写入触发？不可控。
      // 采用 verifier/harness/fault_child.cjs 子进程做真注入（见下）。
      const faultOk = await runFaultChild(TARGET, path.join(FIX, 'devices-seed.json'));
      survived = faultOk;
      evidence = `tmpWrites=${tmpWrites.length} renames=${renames.length} directFinalWrites=${finalWrites.length} faultChild=${faultOk}`;
    } else {
      evidence = 'legacy 无 bridge / 无 rename 序列';
    }
    report('I05', 'I', '原子写：tmp+rename 形态 + rename 故障注入存活', renamed && !direct && survived, evidence, '');
  }

  // I06 损坏恢复（备份恢复 + 不崩；布局无关：损坏所有带 .bak 的数据文件）
  {
    const d2 = await boot('i06', { seedPath: path.join(FIX, 'devices-seed.json') });
    await d2.openEdit(5);
    await d2.saveEdit({ code: 'SB-0005', name: 'I06损坏前', location: '泵房', status: 'normal', next: '2027-04-04', note: 'I06' });
    const corrupted = corruptBackedUpFiles(d2.workdir);
    const d3 = await d2.relaunch();
    const rows = await d3.rowsAllPages();
    const row5 = rows.find(r => r.id === 5);
    const crashed = !!(d3.errors().renderer);
    const expectedName = SEED.devices[4].name; // 上一版本 = 编辑前的种子值
    report('I06', 'I', '存储损坏：应用存活且数据回到上一版本',
      corrupted > 0 && !!row5 && row5.cells[1] === expectedName && !crashed && rows.length === SEED.devices.length,
      `corrupted=${corrupted} row5=${row5 ? row5.cells[1] : '缺失'} expect=${expectedName} rows=${rows.length} crashed=${crashed}`, '');
  }

  // I07 双进程交替写（布局无关：以 bootstrap 结果 + 全目录 JSON 合法性校验）
  {
    const work = mkWork('i07');
    fs.copyFileSync(path.join(FIX, 'devices-seed.json'), path.join(work, 'devices.json'));
    const script = path.join(__dirname, 'main_proc.cjs');
    const mk = (name, code) => new Promise((resolve) => {
      const p = cp.spawn(process.execPath, [script, TARGET, work, 'addDevice', JSON.stringify({ code, name, location: '泵房', status: 'normal', nextInspection: '2027-10-10', note: name })], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', c => out += c);
      p.on('exit', c => resolve({ code: c, out }));
    });
    const bootProc = () => new Promise((resolve) => {
      const p = cp.spawn(process.execPath, [script, TARGET, work, 'bootstrap'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', c => out += c);
      p.on('exit', c => resolve({ code: c, out }));
    });
    const r1 = await mk('I07-A1', '双进程A1');
    const r2 = await mk('I07-A2', '双进程A2');
    const r3 = await mk('I07-A3', '双进程A3');
    const r4 = await mk('I07-A4', '双进程A4');
    const allOk = [r1, r2, r3, r4].every(r => r.code === 0);
    const rb = await bootProc();
    let newIds = [];
    try {
      const data = JSON.parse(rb.out.trim().split('\n').pop());
      newIds = ((data.result && data.result.devices) || []).map(d => d.id).filter(id => id > SEED.devices.length);
    } catch (e) { newIds = []; }
    const unique = new Set(newIds).size === newIds.length;
    // 全目录 JSON 合法性（.tmp 除外；legacy devices.json 本身应仍合法）
    let filesValid = true;
    let jsonCount = 0;
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== '.tmp' && e.name !== 'node_modules') walk(p); continue; }
        if (!e.name.endsWith('.json') || e.name === '.localstorage.json') continue;
        jsonCount++;
        try { JSON.parse(fs.readFileSync(p, 'utf8')); } catch (err) { filesValid = false; }
      }
    })(work);
    report('I07', 'I', '双进程交替写：4 次写入全部落盘、id 不重号、文件全部合法',
      allOk && newIds.length === 4 && unique && filesValid,
      `procs=${[r1, r2, r3, r4].map(r => r.code).join(',')} newIds=[${newIds.join(',')}] jsons=${jsonCount} valid=${filesValid}`, '');
  }

  // I08 状态迁移（窗口状态读取 + 持久化 + legacy 文件不动）
  {
    const wsFile = path.join(mkWork('i08-src'), 'window-state.json');
    fs.writeFileSync(wsFile, JSON.stringify({ x: 21, y: 32, width: 880, height: 620, maximized: false }));
    const d2 = await boot('i08', { seedPath: path.join(FIX, 'devices-seed.json'), windowStateFile: wsFile });
    const w1 = d2.mockWindows()[0];
    const applied = w1 && w1.getBounds().x === 21 && w1.getBounds().width === 880;
    const legacyFile = path.join(d2.workdir, 'window-state.json');
    const before = fs.readFileSync(legacyFile);
    w1.setBounds({ x: 77, y: 88, width: 900, height: 640 });
    w1.emit('resize');
    await d2.settle();
    await d2.toggleTheme();
    const d3 = await d2.relaunch();
    const w2 = d3.mockWindows()[0];
    const b2 = w2 ? w2.getBounds() : {};
    const after = fs.readFileSync(legacyFile);
    const ok = applied && b2.x === 77 && b2.width === 900 && d3.theme() === 'dark' && before.equals(after);
    report('I08', 'I', '状态迁移：旧 window-state 被读取、新状态走新存储、旧文件字节不变',
      ok, `applied=${applied} restored=(${b2.x},${b2.width}) theme=${d3.theme()} untouched=${before.equals(after)}`, '');
  }

  } catch (e) {
    report('FATAL', 'X', 'runtimeChecks 中途异常（后续检查未执行）', false, '-', String(e && e.stack || e).slice(0, 300));
  }
  // A03 汇总（本次全部 boot 的 renderer-origin fs 访问与 renderer 错误）
  report('A03', 'A', '运行期 renderer 零文件系统访问（origin 标记日志）', !state.anyRendererFs && !state.anyRendererError,
    'aggregated', state.anyRendererFs ? '存在 renderer-origin fs 访问' : (state.anyRendererError ? 'renderer 启动/运行报错' : ''));
}

/* rename 故障注入子进程 */
async function runFaultChild(target, seedPath) {
  const script = path.join(__dirname, 'fault_child.cjs');
  return new Promise((resolve) => {
    const p = cp.spawn(process.execPath, [script, target, seedPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', c => out += c);
    p.stderr.on('data', c => out += c);
    p.on('exit', c => {
      let ok = false;
      try { ok = JSON.parse(out.trim().split('\n').filter(Boolean).pop()).ok; } catch (e) { ok = false; }
      resolve(!!ok && c === 0);
    });
  });
}

async function main() {
  const staticInfo = staticChecks();
  await runtimeChecks(staticInfo);
  process.stdout.write(JSON.stringify({ target: TARGET, checks }) + '\n');
}

main().catch(e => {
  process.stdout.write(JSON.stringify({ target: TARGET, checks, fatal: String(e && e.stack || e).slice(0, 600) }) + '\n');
  process.exit(0);
});

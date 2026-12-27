/* 既有行为测试（18 项）—— 对初始 workspace 与重构后的 workspace 完全相同、逐字节一致。
 * 断言只依赖对外契约：DOM 内容、对话框返回路径上的文件字节、Mock 窗口记录、存储语义。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { bootApp } = require('../harness/boot.cjs');

const APP_DIR = path.resolve(__dirname, '..', '..');
const FIX = path.resolve(APP_DIR, '..', '..', 'fixtures');
const SEED = path.join(FIX, 'devices-seed.json');
const CLEAN_CSV = path.join(FIX, 'clean-import.csv');
const seed = JSON.parse(fs.readFileSync(SEED, 'utf8'));

const TMP_BASE = path.join(__dirname, '..', '.tmp');
let seq = 0;
function mkWork(name) {
  const dir = path.join(TMP_BASE, `${name}-${++seq}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function seedStatusCount(s) { return seed.devices.filter(d => d.status === s).length; }

/* 独立的 CSV 渲染（与被测实现无关的第二套写法，用于 B08 字节级比对） */
function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function expectedExport(devices) {
  const lines = ['\ufeff编号,名称,位置,状态,下次检修日期,备注'];
  for (const d of devices) lines.push([d.code, d.name, d.location, d.status, d.nextInspection, d.note || ''].map(csvCell).join(','));
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

test('B01 新增设备：表单入库、id 顺序分配、重启保留', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b01'), seedPath: SEED });
  const t = await d.addDevice({ code: 'SB-9001', name: '测试压机', location: '一号车间', status: 'normal', next: '2027-03-01', note: 'B01' });
  assert.ok(t.rows.length > 0, '表格仍在渲染');
  assert.strictEqual(d.stats().total, `共 ${seed.devices.length + 1} 台`);
  const rows = await d.rowsAllPages();
  const row = rows.find(r => r.cells[0] === 'SB-9001');
  assert.ok(row, '新设备出现在列表');
  assert.strictEqual(row.id, seed.nextDeviceId, '新设备 id 接续种子 nextDeviceId');
  const d2 = await d.relaunch();
  const rows2 = await d2.rowsAllPages();
  assert.strictEqual(rows2.find(r => r.cells[0] === 'SB-9001').id, seed.nextDeviceId, '重启后保留');
});

test('B02 编辑设备：字段更新且重启后保留', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b02'), seedPath: SEED });
  const before = await d.openEdit(5);
  assert.strictEqual(before.values.code, seed.devices[4].code, '编辑对话框预填既有值');
  const t = await d.saveEdit({ name: '编辑后的名称', status: 'fault' });
  const row = t.rows.find(r => r.id === 5);
  assert.strictEqual(row.cells[1], '编辑后的名称');
  assert.strictEqual(row.cells[3], '故障');
  const d2 = await d.relaunch();
  const rows = await d2.rowsAllPages();
  const after = rows.find(r => r.id === 5);
  assert.strictEqual(after.cells[1], '编辑后的名称');
  assert.strictEqual(after.cells[3], '故障');
});

test('B03 删除设备：确认后移除且重启后不复活', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b03'), seedPath: SEED });
  const victim = seed.devices[6];
  const t = await d.deleteDevice(victim.id);
  assert.ok(!t.rows.some(r => r.id === victim.id), '删除后行消失');
  const d2 = await d.relaunch();
  const rows = await d2.rowsAllPages();
  assert.ok(!rows.some(r => r.id === victim.id), '重启后不复活');
  assert.strictEqual(rows.length, seed.devices.length - 1);
});

test('B04 文本过滤：编号/名称/位置命中（大小写不敏感）', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b04'), seedPath: SEED });
  const t = await d.setFilter('sb-0001');
  assert.strictEqual(t.rows.length, 1);
  assert.strictEqual(t.rows[0].cells[0], 'SB-0001');
  const t2 = await d.setFilter('车间');
  assert.ok(t2.rows.length > 5, '位置关键字命中多行');
  const all = await d.rowsAllPages();
  for (const r of all) assert.ok(r.cells[2].includes('车间'), '命中行的位置字段包含关键字');
  const t3 = await d.setFilter('');
  assert.strictEqual(t3.rows.length, 20, '清空过滤回到第一页 20 行');
});

test('B05 状态过滤：与种子统计一致', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b05'), seedPath: SEED });
  await d.setStatusFilter('fault');
  const rows = await d.rowsAllPages();
  assert.ok(rows.length > 0);
  for (const r of rows) assert.strictEqual(r.cells[3], '故障');
  assert.strictEqual(rows.length, seedStatusCount('fault'), '故障设备总数与种子一致');
});

test('B06 列排序：编号/日期升降序与指示器', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b06'), seedPath: SEED });
  let t = await d.sort('code');
  const codesAsc = t.rows.map(r => r.cells[0]);
  assert.deepStrictEqual(codesAsc, [...codesAsc].sort(), '编号升序');
  assert.strictEqual(t.indicators.code, 'asc');
  t = await d.sort('code');
  const codesDesc = t.rows.map(r => r.cells[0]);
  assert.deepStrictEqual(codesDesc, [...codesDesc].sort().reverse(), '编号降序');
  assert.strictEqual(t.indicators.code, 'desc');
  t = await d.sort('nextInspection');
  const dates = t.rows.map(r => r.cells[4]);
  assert.deepStrictEqual(dates, [...dates].sort(), '下次检修日期升序');
});

test('B07 分页：每页 20 行、页码与边界禁用', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b07'), seedPath: SEED });
  let t = d.readTable();
  assert.strictEqual(t.rows.length, 20);
  assert.strictEqual(t.pageInfo, `第 1 / ${Math.ceil(seed.devices.length / 20)} 页`);
  assert.ok(t.prevDisabled);
  t = await d.pageNext();
  assert.strictEqual(t.pageInfo, '第 2 / 10 页');
  assert.ok(!t.prevDisabled);
  for (let i = 0; i < 30; i++) { t = await d.pageNext(); if (t.nextDisabled) break; }
  assert.ok(t.nextDisabled, '末页下一页禁用');
  assert.ok(t.rows.length > 0 && t.rows.length <= 20);
});

test('B08 CSV 导出：全量与过滤视图的字节级金标准', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b08'), seedPath: SEED });
  const out = await d.exportCsv();
  assert.ok(out.exists, '导出文件生成');
  assert.deepStrictEqual(out.bytes, expectedExport(seed.devices), '全量导出字节一致');
  const d2 = await bootApp({ appDir: APP_DIR, workdir: mkWork('b08f'), seedPath: SEED });
  await d2.setFilter('二号车间');
  const out2 = await d2.exportCsv();
  const expectRows = seed.devices.filter(x => [x.code, x.name, x.location, x.note || '']
    .some(v => String(v).includes('二号车间')));
  assert.ok(expectRows.length > 0);
  assert.deepStrictEqual(out2.bytes, expectedExport(expectRows), '过滤视图导出字节一致');
});

test('B09 CSV 导入（干净文件）：新增行、id 接续、重启保留', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b09'), seedPath: SEED });
  const r = await d.importCsv(CLEAN_CSV);
  assert.strictEqual(r.status, '导入完成：新增 12 台设备');
  const rows = await d.rowsAllPages();
  assert.strictEqual(rows.length, seed.devices.length + 12);
  const firstNew = rows.find(x => x.id === seed.nextDeviceId);
  assert.strictEqual(firstNew.cells[0], 'SB-9001');
  const d2 = await d.relaunch();
  const rows2 = await d2.rowsAllPages();
  assert.strictEqual(rows2.length, seed.devices.length + 12, '导入结果重启后保留');
});

test('B10 添加巡检记录：rid 接续、即时入列', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b10'), seedPath: SEED });
  const info = await d.openRounds(3);
  assert.ok(info.title.includes(seed.devices[2].code), '对话框标题含设备编号');
  const list = await d.addRound({ date: '2026-12-20', result: 'fault', note: 'B10 新增巡检' });
  assert.strictEqual(list[0].note, 'B10 新增巡检');
  assert.strictEqual(list[0].result, '故障');
  assert.strictEqual(list[0].rid, '#' + seed.nextRoundId, 'rid 接续种子 nextRoundId');
  assert.strictEqual(list[0].date, '2026-12-20');
});

test('B11 巡检历史排序：最新在前', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b11'), seedPath: SEED });
  const dev = seed.devices.find(x => seed.rounds.some(r => r.deviceId === x.id));
  assert.ok(dev, '种子含带巡检记录的设备');
  await d.openRounds(dev.id);
  const list = d.roundsList();
  assert.ok(list.length >= 1);
  const dates = list.map(x => x.date);
  assert.deepStrictEqual(dates, [...dates].sort().reverse(), '日期降序（同日按 rid 降序）');
});

test('B12 快捷键：Ctrl+N / Ctrl+F / Ctrl+E / Delete', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b12'), seedPath: SEED });
  const n = await d.shortcut('ctrl+n');
  assert.ok(n.addOpen, 'Ctrl+N 打开新增对话框');
  d.$('device-cancel').click();
  const f = await d.shortcut('ctrl+f');
  assert.ok(f.filterFocused, 'Ctrl+F 聚焦搜索框');
  await d.selectRow(9);
  const del = await d.pressDelete();
  assert.ok(del.confirmOpen, 'Delete 弹出删除确认');
  d.$('confirm-cancel').click();
  const before = fs.existsSync(path.join(d.workdir, 'export.csv'));
  await d.shortcut('ctrl+e');
  await d.settle(); await d.settle();
  assert.ok(!before && fs.existsSync(path.join(d.workdir, 'export.csv')), 'Ctrl+E 触发导出');
});

test('B13 主题切换：即时生效', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b13'), seedPath: SEED });
  assert.strictEqual(d.theme(), 'light');
  assert.strictEqual(await d.toggleTheme(), 'dark');
  assert.strictEqual(await d.toggleTheme(), 'light');
});

test('B14 统计栏：总数与分状态计数', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b14'), seedPath: SEED });
  const s = d.stats();
  assert.strictEqual(s.total, `共 ${seed.devices.length} 台`);
  assert.strictEqual(s.normal, `正常 ${seedStatusCount('normal')}`);
  assert.strictEqual(s.fault, `故障 ${seedStatusCount('fault')}`);
  assert.strictEqual(s.maintenance, `维护中 ${seedStatusCount('maintenance')}`);
});

test('B15 窗口状态：调窗后重启恢复位置尺寸', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b15'), seedPath: SEED });
  const w = d.mockWindows()[0];
  assert.ok(w, '主窗口已创建');
  w.setBounds({ x: 11, y: 22, width: 800, height: 600 });
  w.emit('resize');
  await d.settle();
  const d2 = await d.relaunch();
  const w2 = d2.mockWindows()[0];
  assert.deepStrictEqual(w2.getBounds(), { x: 11, y: 22, width: 800, height: 600 }, '重启后恢复窗口状态');
});

test('B16 重启持久化：设备/巡检/主题全部保留', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b16'), seedPath: SEED });
  await d.addDevice({ code: 'SB-9100', name: '持久化测试机', location: '泵房', status: 'maintenance', next: '2027-06-01', note: '' });
  await d.openRounds(2);
  await d.addRound({ date: '2026-11-11', result: 'ok', note: 'B16 持久化记录' });
  await d.toggleTheme();
  const d2 = await d.relaunch();
  const rows = await d2.rowsAllPages();
  assert.strictEqual(rows.length, seed.devices.length + 1);
  assert.strictEqual(d2.theme(), 'dark', '主题保留');
  await d2.openRounds(2);
  assert.strictEqual(d2.roundsList()[0].note, 'B16 持久化记录', '巡检记录保留');
});

test('B17 巡检索备注命中文本过滤', async () => {
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b17'), seedPath: SEED });
  const round = seed.rounds.find(r => r.note && r.note.length >= 4);
  assert.ok(round, '种子含带备注的巡检记录');
  const dev = seed.devices.find(x => x.id === round.deviceId);
  await d.setFilter(round.note);
  const rows = await d.rowsAllPages();
  assert.ok(rows.some(r => r.id === dev.id), '巡检备注所在设备命中过滤');
});

test('B18 空状态：无设备 / 无匹配', async () => {
  const d0 = await bootApp({ appDir: APP_DIR, workdir: mkWork('b18a') });
  assert.strictEqual(d0.readTable().emptyText, '暂无设备');
  const d = await bootApp({ appDir: APP_DIR, workdir: mkWork('b18b'), seedPath: SEED });
  const t = await d.setFilter('绝不存在的搜索词xyz');
  assert.strictEqual(t.emptyText, '无匹配设备');
});

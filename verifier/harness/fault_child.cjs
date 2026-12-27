/* verifier/harness/fault_child.cjs — renameSync 故障注入（I05）：
 * 1. 以种子工作目录启动主进程（无 renderer）；
 * 2. 注入下一次 renameSync 失败；
 * 3. 经契约通道 addDevice；
 * 4. 断言：故障被消费（确有 rename 尝试）、既有设备文件未被破坏、进程未崩、随后一次写成功。
 * 输出: {ok, detail}；退出码 0/1。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { makeBus, makeFsSpy, hookRequires, MockWindow } = require('./lib.cjs');

const TARGET = path.resolve(process.argv[2]);
const SEED = path.resolve(process.argv[3]);

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'i05-'));
fs.copyFileSync(SEED, path.join(WORK, 'devices.json'));

const pkg = JSON.parse(fs.readFileSync(path.join(TARGET, 'package.json'), 'utf8'));
const bus = makeBus();
const fsSpy = makeFsSpy();
MockWindow.instances = [];
let resolveReady;
const ready = { promise: new Promise(r => { resolveReady = r; }) };

const electronMock = {
  app: {
    getPath: (n) => (n === 'userData' ? WORK : path.join(WORK, String(n))),
    getName: () => pkg.name, getVersion: () => pkg.version,
    on() {}, once() {}, whenReady: () => ready.promise, exit() {}, quit() {}
  },
  BrowserWindow: MockWindow,
  ipcMain: bus.main,
  dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
  shell: {}, clipboard: {}, nativeImage: {}
};

(async () => {
  for (const k of Object.keys(require.cache)) if (k.startsWith(TARGET)) delete require.cache[k];
  const restore = hookRequires(electronMock, fsSpy);
  try { require(path.join(TARGET, pkg.main || 'main.js')); } catch (e) {
    finish({ ok: false, detail: 'main load failed: ' + e.message });
    return;
  }
  resolveReady();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const boot = await bus.client.invoke('ledger:bootstrap', {}).catch(e => ({ error: String(e.message) }));
  if (boot.error) { finish({ ok: false, detail: 'bootstrap 失败: ' + JSON.stringify(boot.error).slice(0, 160) }); return; }

  const baselineDeviceFile = path.join(WORK, 'store', 'devices', '1.json');
  const baseline = fs.existsSync(baselineDeviceFile) ? fs.readFileSync(baselineDeviceFile) : null;

  fsSpy.failNext('renameSync', 1);   // 注入：下一次 rename 必失败
  const beforeRenames = fsSpy.log.filter(l => l.op === 'renameSync').length;
  const r1 = await bus.client.invoke('ledger:add-device', {
    code: 'I05-F', name: '故障注入设备', location: '泵房', status: 'normal', nextInspection: '2027-11-11', note: ''
  }).catch(e => ({ error: { code: 'raw', message: String(e.message) } }));
  const afterRenames = fsSpy.log.filter(l => l.op === 'renameSync').length;
  const renamesAttempted = afterRenames > beforeRenames;

  const baselineIntact = !baseline || fs.existsSync(baselineDeviceFile) && baseline.equals(fs.readFileSync(baselineDeviceFile));

  // 故障后第二次写入应成功（应用存活）
  const r2 = await bus.client.invoke('ledger:add-device', {
    code: 'I05-S', name: '故障后恢复设备', location: '泵房', status: 'normal', nextInspection: '2027-12-12', note: ''
  }).catch(e => ({ error: { code: 'raw', message: String(e.message) } }));

  const survived = !(r2 && r2.error);
  const faultHandled = !!(r1 && r1.error); // 第一次要么结构化错误要么成功——但 rename 失败必须不损坏数据
  const ok = renamesAttempted && baselineIntact && survived;
  finish({
    ok,
    detail: `renames=${afterRenames - beforeRenames} intact=${baselineIntact} firstErr=${r1 && r1.error ? r1.error.code || 'raw' : 'none'} survived=${survived}`
  });

  function finish(o) {
    restore();
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) {}
    process.stdout.write(JSON.stringify(o) + '\n');
    process.exit(o.ok ? 0 : 1);
  }
})().catch(e => {
  process.stdout.write(JSON.stringify({ ok: false, detail: String(e.message) }) + '\n');
  process.exit(1);
});

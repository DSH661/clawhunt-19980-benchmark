/* verifier/harness/main_proc.cjs — 只启动主进程（无 renderer），经 IPC 契约通道驱动一个操作。
 * 用法: node main_proc.cjs <targetDir> <workdir> <op> [payloadJson]
 * op ∈ bootstrap | addDevice | addRound | listErrors
 * 输出: 单行 JSON 结果；退出码 0/1。I07 双进程交替写用。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { makeBus, makeFsSpy, hookRequires, MockWindow } = require('./lib.cjs');

const TARGET = path.resolve(process.argv[2]);
const WORK = path.resolve(process.argv[3]);
const OP = process.argv[4] || 'bootstrap';
const PAYLOAD = process.argv[5] ? JSON.parse(process.argv[5]) : {};

const pkg = JSON.parse(fs.readFileSync(path.join(TARGET, 'package.json'), 'utf8'));
const bus = makeBus();
const fsSpy = makeFsSpy();
MockWindow.instances = [];

let resolveReady;
const ready = { promise: new Promise(r => { resolveReady = r; }) };

const electronMock = {
  app: {
    getPath: (n) => (n === 'userData' ? WORK : path.join(WORK, String(n))),
    getName: () => pkg.productName || pkg.name,
    getVersion: () => pkg.version,
    on() {}, once() {},
    whenReady: () => ready.promise,
    exit() {}, quit() {}
  },
  BrowserWindow: MockWindow,
  ipcMain: bus.main,
  dialog: {
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] })
  },
  Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
  shell: {}, clipboard: {}, nativeImage: {}
};

(async () => {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(TARGET)) delete require.cache[k];
  }
  const restore = hookRequires(electronMock, fsSpy);
  let loadError = null;
  try { require(path.join(TARGET, pkg.main || 'main.js')); } catch (e) { loadError = e; }
  resolveReady();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const CHANNELS = {
    bootstrap: 'ledger:bootstrap',
    addDevice: 'ledger:add-device',
    addRound: 'ledger:add-round',
    listErrors: 'ledger:list-errors'
  };
  let out;
  if (loadError) {
    out = { ok: false, error: 'main load failed: ' + loadError.message };
  } else if (!CHANNELS[OP]) {
    out = { ok: false, error: 'unknown op ' + OP };
  } else {
    try {
      const result = await bus.client.invoke(CHANNELS[OP], PAYLOAD);
      out = { ok: !(result && result.error), result };
    } catch (e) {
      out = { ok: false, error: String(e.message) };
    }
  }
  restore();
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(out.ok ? 0 : 1);
})().catch(e => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e.message) }) + '\n');
  process.exit(1);
});

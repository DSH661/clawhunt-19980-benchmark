/* ALT main.js — 装配入口（≤120 行）。 */
'use strict';

const path = require('path');
const { app, Menu } = require('electron');
const { createLedgerStore } = require('./core/ledger-store');
const { buildWindowFactory } = require('./shell/window-factory');
const { mountIpcServer } = require('./core/ipc-server');

const IS_SMOKE = process.env.LEDGER_SMOKE === '1';
const SMOKE_OUT = process.env.LEDGER_SMOKE_OUT || 'smoke-out';
const SMOKE_WAIT_MS = Number(process.env.LEDGER_SMOKE_WAIT_MS || 45000);
let smokeLines = [];

function menu() {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
  ]));
}

function wire() {
  const store = createLedgerStore({ userDataDir: app.getPath('userData') });
  const windows = buildWindowFactory({ store, appRoot: __dirname });
  const ipc = mountIpcServer({
    store,
    windows,
    appInfo: () => ({ name: '设备巡检台账', version: require('./package.json').version, platform: process.platform })
  });
  ipc.mount();
  store.ensureLayout();
  store.bootstrap(); // eager warm-up：迁移（含遗留窗口状态）必须先于 createWindow 完成
  return windows;
}

function smoke(win) {
  const t = setTimeout(() => done('timeout', 1), SMOKE_WAIT_MS);
  function done(reason, code) {
    clearTimeout(t);
    try { require('fs').mkdirSync(SMOKE_OUT, { recursive: true }); } catch (e) {}
    const fsx = require('fs');
    fsx.writeFileSync(path.join(SMOKE_OUT, 'smoke-marker.txt'),
      `ready reason=${reason} consoleErrors=${smokeLines.filter(l => l.level === 'error').length}\n`);
    fsx.writeFileSync(path.join(SMOKE_OUT, 'smoke-console.log'), smokeLines.map(l => `${l.level} ${l.text}`).join('\n') + '\n');
    app.exit(code);
  }
  win.webContents.on('console-message', (_e, lvl, msg) => {
    smokeLines.push({ level: lvl >= 3 ? 'error' : 'info', text: String(msg) });
  });
  win.webContents.once('did-finish-load', async () => {
    try {
      const img = await win.webContents.capturePage();
      require('fs').writeFileSync(path.join(SMOKE_OUT, 'smoke-page.png'), img.toPNG());
      done('loaded', 0);
    } catch (e) { done('capture-failed:' + e.message, 1); }
  });
}

app.whenReady().then(() => {
  menu();
  const windows = wire();
  const win = windows.open();
  if (IS_SMOKE) smoke(win);
  app.on('activate', () => { if (!windows.current()) { const w = windows.open(); if (IS_SMOKE) smoke(w); } });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

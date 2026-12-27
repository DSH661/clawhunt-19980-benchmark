/* main.js — 装配入口（≤120 行，只做布线；全部逻辑在 main/ 模块）。 */
'use strict';

const path = require('path');
const { app, Menu } = require('electron');
const { createStore } = require('./main/storage/store');
const { createWindowManager } = require('./main/windows/window-manager');
const { createLedgerIpc } = require('./main/ipc/register');

const APP_ROOT = __dirname;
const IS_SMOKE = process.env.LEDGER_SMOKE === '1';
const SMOKE_OUT = process.env.LEDGER_SMOKE_OUT || 'smoke-out';
const SMOKE_WAIT_MS = Number(process.env.LEDGER_SMOKE_WAIT_MS || 45000);

let windows = null;
let smokeConsole = [];

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
  ]));
}

function wire() {
  const store = createStore({ userDataDir: app.getPath('userData') });
  store.prepare(); // 迁移（含遗留窗口状态）必须先于窗口创建
  windows = createWindowManager({ store, appRoot: APP_ROOT });
  const ipc = createLedgerIpc({ store, windows });
  ipc.register();
}

function runSmoke(win) {
  const timeout = setTimeout(() => finishSmoke('timeout', 1), SMOKE_WAIT_MS);
  function finishSmoke(reason, code) {
    clearTimeout(timeout);
    try { require('fs').mkdirSync(SMOKE_OUT, { recursive: true }); } catch (e) {}
    const fs = require('fs');
    fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-marker.txt'),
      `ready reason=${reason} consoleErrors=${smokeConsole.filter(l => l.level === 'error').length}\n`);
    fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-console.log'),
      smokeConsole.map(l => `${l.level} ${l.text}`).join('\n') + '\n');
    app.exit(code);
  }
  win.webContents.on('console-message', (_e, lvl, message) => {
    smokeConsole.push({ level: lvl >= 3 ? 'error' : 'info', text: String(message) });
  });
  win.webContents.once('did-finish-load', async () => {
    try {
      // 等待首帧真正绘制：轮询截图直到 PNG 非空（最多 ~6s）
      let png = Buffer.alloc(0);
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 300));
        const img = await win.webContents.capturePage();
        png = img.toPNG();
        if (png.length > 1000) break;
      }
      require('fs').writeFileSync(path.join(SMOKE_OUT, 'smoke-page.png'), png);
      finishSmoke(png.length > 1000 ? 'loaded' : 'empty-capture', png.length > 1000 ? 0 : 1);
    } catch (e) {
      finishSmoke('capture-failed:' + e.message, 1);
    }
  });
}

app.whenReady().then(() => {
  buildMenu();
  wire();
  const win = windows.create();
  if (IS_SMOKE) runSmoke(win);
  app.on('activate', () => { if (!windows.current) { const w = windows.create(); if (IS_SMOKE) runSmoke(w); } });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

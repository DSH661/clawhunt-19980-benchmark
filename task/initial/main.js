/* 设备巡检台账 — 遗留主进程（单文件，含窗口管理 / 窗口状态 / 对话框 / 窗口控制 IPC）。
 * 历史包袱：窗口以 nodeIntegration:true、contextIsolation:false 打开，
 * 数据文件完全由 renderer 通过 window.require('fs') 直读直写。
 */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const fs = require('fs');
const path = require('path');

const APP_NAME = '设备巡检台账';
const IS_SMOKE = process.env.LEDGER_SMOKE === '1';
const SMOKE_OUT = process.env.LEDGER_SMOKE_OUT || 'smoke-out';
const SMOKE_WAIT_MS = Number(process.env.LEDGER_SMOKE_WAIT_MS || 20000);

let mainWindow = null;
let smokeConsole = [];

function userDataFile(name) {
  return path.join(app.getPath('userData'), name);
}

// ---------- 窗口状态（遗留实现：单独的 window-state.json，直接同步读写） ----------
function readWindowState() {
  try {
    const raw = fs.readFileSync(userDataFile('window-state.json'), 'utf8');
    const st = JSON.parse(raw);
    if (typeof st.width === 'number' && typeof st.height === 'number') return st;
  } catch (e) { /* 首次启动或损坏：使用默认值 */ }
  return { x: undefined, y: undefined, width: 1100, height: 700, maximized: false };
}

function writeWindowState(st) {
  try {
    fs.writeFileSync(userDataFile('window-state.json'), JSON.stringify(st, null, 2));
  } catch (e) { /* 遗留实现：静默吞掉写失败 */ }
}

function trackWindowState(win) {
  const save = () => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    writeWindowState({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() });
  };
  win.on('resize', save);
  win.on('move', save);
  win.on('close', save);
}

// ---------- 窗口 ----------
function createWindow() {
  const st = readWindowState();
  const win = new BrowserWindow({
    title: APP_NAME,
    x: st.x, y: st.y, width: st.width, height: st.height,
    useContentSize: true,
    webPreferences: {
      // 遗留配置：renderer 需要 require('fs') 读写 devices.json
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: true,
      spellcheck: false
    }
  });
  if (st.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  trackWindowState(win);
  return win;
}

// ---------- 极简菜单 ----------
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const tpl = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

// ---------- IPC（遗留：仅窗口控制 / 对话框 / 应用信息，通道名散落各处） ----------
function registerIpc() {
  ipcMain.on('win:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('win:maximize', () => mainWindow && (mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()));
  ipcMain.on('win:close', () => mainWindow && mainWindow.close());

  ipcMain.handle('dlg:save-csv', async () => {
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出 CSV',
      defaultPath: 'devices-export.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    });
    return r.canceled ? null : r.filePath;
  });

  ipcMain.handle('dlg:open-csv', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '导入 CSV',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
      properties: ['openFile']
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });

  ipcMain.handle('app:info', () => ({
    name: APP_NAME,
    version: app.getVersion(),
    platform: process.platform,
    userData: app.getPath('userData')
  }));
}

// ---------- 冒烟模式（供自动验证：开窗 → 截图 → 退出） ----------
function runSmoke(win) {
  const timeout = setTimeout(() => finishSmoke('timeout', 1), SMOKE_WAIT_MS);
  function finishSmoke(reason, code) {
    clearTimeout(timeout);
    try { fs.mkdirSync(SMOKE_OUT, { recursive: true }); } catch (e) {}
    fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-marker.txt'),
      'ready reason=' + reason + ' consoleErrors=' + smokeConsole.filter(l => l.level === 'error').length + '\n');
    fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-console.log'), smokeConsole.map(l => l.level + ' ' + l.text).join('\n') + '\n');
    app.exit(code);
  }
  win.webContents.on('console-message', (_e, _lvl, message) => {
    const level = _lvl >= 3 ? 'error' : 'info';
    smokeConsole.push({ level, text: String(message) });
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
      fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-page.png'), png);
      finishSmoke(png.length > 1000 ? 'loaded' : 'empty-capture', png.length > 1000 ? 0 : 1);
    } catch (e) {
      finishSmoke('capture-failed:' + e.message, 1);
    }
  });
}

// ---------- 入口 ----------
app.whenReady().then(() => {
  buildMenu();
  registerIpc();
  mainWindow = createWindow();
  mainWindow.on('closed', () => { mainWindow = null; });
  if (IS_SMOKE) runSmoke(mainWindow);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
      if (IS_SMOKE) runSmoke(mainWindow);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 遗留实现：数据文件路径仅供 renderer 参考，主进程不碰 devices.json
ipcMain.handle('paths:userData', () => app.getPath('userData'));

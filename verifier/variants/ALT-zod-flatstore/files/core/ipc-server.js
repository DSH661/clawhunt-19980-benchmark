/* ALT core/ipc-server.js — handler 注册（zod 契约守卫；结构上与参考解的 register.js 不同）。 */
'use strict';

const fs = require('fs');
const { ipcMain, dialog } = require('electron');
const { CH, SEND_CH, validateRequest } = require('../shared/ipc-contract');
const { renderCsv, parseImport } = require('./csv-tool');

function mountIpcServer({ store, windows, appInfo }) {

  function guarded(channel, fn) {
    return async (_event, payload) => {
      const check = validateRequest(channel, payload);
      if (!check.ok) {
        const e = new Error(check.error.message);
        e.clawCode = check.error.code;
        throw e;
      }
      return fn(payload == null ? {} : payload);
    };
  }

  const table = [
    [CH.bootstrap, () => store.bootstrap()],
    [CH.addDevice, (p) => store.addDevice({
      code: p.code, name: p.name, location: p.location, status: p.status,
      nextInspection: p.nextInspection, note: p.note || '' })],
    [CH.updateDevice, (p) => store.updateDevice(p.id, {
      code: p.code, name: p.name, location: p.location, status: p.status,
      nextInspection: p.nextInspection, note: p.note || '' })],
    [CH.deleteDevice, (p) => store.deleteDevice(p.id)],
    [CH.addRound, (p) => store.addRound(p.deviceId, { date: p.date, result: p.result, note: p.note || '' })],
    [CH.roundsFor, (p) => ({ rounds: store.roundsFor(p.deviceId) })],
    [CH.setTheme, (p) => store.setTheme(p.theme)],
    [CH.setWindowState, (p) => store.setWindowState({
      x: p.x, y: p.y, width: p.width, height: p.height, maximized: !!p.maximized })],
    [CH.listErrors, () => ({ errors: store.listErrors() })],
    [CH.appInfo, () => appInfo()]
  ];

  async function exportCsv(p) {
    const r = await dialog.showSaveDialog(windows.current(), {
      title: '导出 CSV', defaultPath: 'devices-export.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    fs.writeFileSync(r.filePath, renderCsv(p.rows));
    return { path: r.filePath };
  }

  async function importCsv() {
    const r = await dialog.showOpenDialog(windows.current(), {
      title: '导入 CSV', filters: [{ name: 'CSV', extensions: ['csv'] }], properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    let text;
    try {
      text = fs.readFileSync(r.filePaths[0], 'utf8');
    } catch (e) {
      store.recordError(`导入文件读取失败: ${e.message}`);
      const err = new Error(`导入文件读取失败: ${e.message}`);
      err.clawCode = 'import_read_failed';
      throw err;
    }
    const parsed = parseImport(text);
    if (!parsed.headerOk) return { imported: 0, failed: [], failedTotal: 0, headerError: '表头不正确' };
    const made = store.importDevices(parsed.imported);
    return { imported: made.length, failed: parsed.failed.slice(0, 5), failedTotal: parsed.failed.length };
  }

  function mount() {
    for (const [channel, fn] of table) {
      ipcMain.handle(channel, guarded(channel, fn));
    }
    ipcMain.handle(CH.exportCsv, guarded(CH.exportCsv, exportCsv));
    ipcMain.handle(CH.importCsv, guarded(CH.importCsv, importCsv));
    ipcMain.on(SEND_CH.winMinimize, () => windows.minimize());
    ipcMain.on(SEND_CH.winMaximize, () => windows.toggleMaximize());
    ipcMain.on(SEND_CH.winClose, () => windows.close());
  }

  return { mount };
}

module.exports = { mountIpcServer };

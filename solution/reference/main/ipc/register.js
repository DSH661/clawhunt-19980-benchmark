/* main/ipc/register.js — 按契约注册全部 IPC handler；收包一律先过 validateRequest（纵深防御）。 */
'use strict';

const fs = require('fs');
const { ipcMain, dialog } = require('electron');
const { CH, SEND_CH, validateRequest } = require('../../shared/ipc-contract');
const { renderCsv, parseImport } = require('../io/csv');

function createLedgerIpc({ store, windows }) {

  function guard(channel, fn) {
    return async (event, payload) => {
      const pre = validateRequest(channel, payload);
      if (!pre.ok) {
        const e = new Error(pre.error.message);
        e.clawCode = pre.error.code;
        throw e;
      }
      return fn(payload == null ? {} : payload);
    };
  }

  function register() {
    ipcMain.handle(CH.bootstrap, guard(CH.bootstrap, () => store.bootstrap()));
    ipcMain.handle(CH.addDevice, guard(CH.addDevice, (p) =>
      store.addDevice({ code: p.code, name: p.name, location: p.location, status: p.status, nextInspection: p.nextInspection, note: p.note || '' })));
    ipcMain.handle(CH.updateDevice, guard(CH.updateDevice, (p) =>
      store.updateDevice(p.id, { code: p.code, name: p.name, location: p.location, status: p.status, nextInspection: p.nextInspection, note: p.note || '' })));
    ipcMain.handle(CH.deleteDevice, guard(CH.deleteDevice, (p) => store.deleteDevice(p.id)));
    ipcMain.handle(CH.addRound, guard(CH.addRound, (p) =>
      store.addRound(p.deviceId, { date: p.date, result: p.result, note: p.note || '' })));
    ipcMain.handle(CH.roundsFor, guard(CH.roundsFor, (p) => ({ rounds: store.roundsFor(p.deviceId) })));

    ipcMain.handle(CH.exportCsv, guard(CH.exportCsv, async (p) => {
      const r = await dialog.showSaveDialog(windows.current, {
        title: '导出 CSV',
        defaultPath: 'devices-export.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      });
      if (r.canceled || !r.filePath) return { canceled: true };
      fs.writeFileSync(r.filePath, renderCsv(p.rows));
      return { path: r.filePath };
    }));

    ipcMain.handle(CH.importCsv, guard(CH.importCsv, async () => {
      const r = await dialog.showOpenDialog(windows.current, {
        title: '导入 CSV',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
        properties: ['openFile']
      });
      if (r.canceled || !r.filePaths.length) return { canceled: true };
      const filePath = r.filePaths[0];
      let text;
      try {
        text = fs.readFileSync(filePath, 'utf8');
      } catch (e) {
        store.recordError(`导入文件读取失败: ${e.message}`);
        const err = new Error(`导入文件读取失败: ${e.message}`);
        err.clawCode = 'import_read_failed';
        throw err;
      }
      const parsed = parseImport(text);
      if (!parsed.headerOk) {
        return { imported: 0, failed: [], headerError: '表头不正确' };
      }
      const created = store.importDevices(parsed.imported);
      return { imported: created.length, failed: parsed.failed.slice(0, 5), failedTotal: parsed.failed.length };
    }));

    ipcMain.handle(CH.setTheme, guard(CH.setTheme, (p) => store.setTheme(p.theme)));
    ipcMain.handle(CH.setWindowState, guard(CH.setWindowState, (p) =>
      store.setWindowState({ x: p.x, y: p.y, width: p.width, height: p.height, maximized: !!p.maximized })));
    ipcMain.handle(CH.listErrors, guard(CH.listErrors, () => ({ errors: store.listErrors() })));
    ipcMain.handle(CH.appInfo, guard(CH.appInfo, () => ({
      name: '设备巡检台账', version: require('../../package.json').version,
      platform: process.platform
    })));

    ipcMain.on(SEND_CH.winMinimize, () => windows.minimize());
    ipcMain.on(SEND_CH.winMaximize, () => windows.toggleMaximize());
    ipcMain.on(SEND_CH.winClose, () => windows.close());
  }

  return { register };
}

module.exports = { createLedgerIpc };

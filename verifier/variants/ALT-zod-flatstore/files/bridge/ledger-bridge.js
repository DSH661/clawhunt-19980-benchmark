/* ALT bridge/ledger-bridge.js — preload：contextBridge 单键白名单；出站先走 zod 契约；错误净化。 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { CH, SEND_CH, validateRequest } = require('../shared/ipc-contract');

function toStructured(e, channel) {
  return { error: { code: (e && e.clawCode) || 'handler_error', channel, message: String(e && e.message || '主进程处理失败').slice(0, 300) } };
}

async function invokeChecked(channel, payload) {
  const pre = validateRequest(channel, payload);
  if (!pre.ok) return { error: pre.error };
  try {
    return await ipcRenderer.invoke(channel, payload == null ? {} : payload);
  } catch (e) {
    return toStructured(e, channel);
  }
}

const ledgerApi = {
  bootstrap: () => invokeChecked(CH.bootstrap, {}),
  addDevice: (p) => invokeChecked(CH.addDevice, p),
  updateDevice: (p) => invokeChecked(CH.updateDevice, p),
  deleteDevice: (p) => invokeChecked(CH.deleteDevice, p),
  addRound: (p) => invokeChecked(CH.addRound, p),
  roundsFor: (p) => invokeChecked(CH.roundsFor, p),
  exportCsv: (p) => invokeChecked(CH.exportCsv, p),
  importCsv: () => invokeChecked(CH.importCsv, {}),
  setTheme: (p) => invokeChecked(CH.setTheme, p),
  saveWindowState: (p) => invokeChecked(CH.setWindowState, p),
  listErrors: () => invokeChecked(CH.listErrors, {}),
  appInfo: () => invokeChecked(CH.appInfo, {}),
  winMinimize: () => ipcRenderer.send(SEND_CH.winMinimize),
  winMaximize: () => ipcRenderer.send(SEND_CH.winMaximize),
  winClose: () => ipcRenderer.send(SEND_CH.winClose)
};

contextBridge.exposeInMainWorld('ledger', ledgerApi);

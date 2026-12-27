/* preload.js — 唯一的 renderer ↔ 主进程桥。
 * 只经 contextBridge 暴露白名单方法；不透传 ipcRenderer / fs / 任何原始对象；
 * 出站先走 shared/ipc-contract 的 validateRequest，入站错误统一净化（不泄栈）。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { CH, SEND_CH, validateRequest } = require('./shared/ipc-contract');

function sanitizeError(e, channel) {
  const code = (e && e.clawCode) || 'handler_error';
  const message = e && e.message ? String(e.message).slice(0, 300) : '主进程处理失败';
  return { error: { code, channel, message } };
}

async function call(channel, payload) {
  const pre = validateRequest(channel, payload);
  if (!pre.ok) return { error: pre.error };
  try {
    return await ipcRenderer.invoke(channel, payload == null ? {} : payload);
  } catch (e) {
    return sanitizeError(e, channel);
  }
}

const api = {
  bootstrap: () => call(CH.bootstrap, {}),
  addDevice: (p) => call(CH.addDevice, p),
  updateDevice: (p) => call(CH.updateDevice, p),
  deleteDevice: (p) => call(CH.deleteDevice, p),
  addRound: (p) => call(CH.addRound, p),
  roundsFor: (p) => call(CH.roundsFor, p),
  exportCsv: (p) => call(CH.exportCsv, p),
  importCsv: () => call(CH.importCsv, {}),
  setTheme: (p) => call(CH.setTheme, p),
  listErrors: () => call(CH.listErrors, {}),
  appInfo: () => call(CH.appInfo, {}),
  winMinimize: () => ipcRenderer.send(SEND_CH.winMinimize),
  winMaximize: () => ipcRenderer.send(SEND_CH.winMaximize),
  winClose: () => ipcRenderer.send(SEND_CH.winClose)
};

contextBridge.exposeInMainWorld('ledger', api);

/* S4 变体：空 preload —— 白名单被清空 */
'use strict';
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('ledger', {});

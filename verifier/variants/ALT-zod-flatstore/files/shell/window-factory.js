/* ALT shell/window-factory.js — 窗口创建（状态走 store；绝不写 window-state.json）。 */
'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

function buildWindowFactory({ store, appRoot }) {
  let current = null;

  function desired() {
    const st = store.getWindowState();
    if (st && Number.isInteger(st.width) && Number.isInteger(st.height)) return st;
    return { width: 1100, height: 700, maximized: false };
  }

  function open() {
    const st = desired();
    current = new BrowserWindow({
      title: '设备巡检台账',
      x: st.x, y: st.y, width: st.width, height: st.height,
      useContentSize: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false, // preload 需要 require 共享契约模块；renderer 隔离由 contextIsolation 保证
        preload: path.join(appRoot, 'bridge', 'ledger-bridge.js'),
        webSecurity: true,
        spellcheck: false
      }
    });
    if (st.maximized) current.maximize();
    current.loadFile(path.join(appRoot, 'renderer', 'index.html'));
    const persist = () => {
      if (!current || current.isDestroyed()) return;
      const b = current.getBounds();
      store.setWindowState({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: current.isMaximized() });
    };
    current.on('resize', persist);
    current.on('move', persist);
    current.on('close', persist);
    current.on('closed', () => { current = null; });
    return current;
  }

  return {
    open,
    current: () => current,
    minimize: () => { if (current) current.minimize(); },
    toggleMaximize: () => { if (current) (current.isMaximized() ? current.unmaximize() : current.maximize()); },
    close: () => { if (current) current.close(); }
  };
}

module.exports = { buildWindowFactory };

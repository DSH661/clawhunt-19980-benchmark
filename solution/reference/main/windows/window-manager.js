/* main/windows/window-manager.js — 窗口创建与窗口状态持久化（状态一律走 store，不再碰 window-state.json）。 */
'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

function createWindowManager({ store, appRoot }) {
  let win = null;

  function effectiveState() {
    const st = store.getWindowState();
    if (st && Number.isInteger(st.width) && Number.isInteger(st.height)) return st;
    return { x: undefined, y: undefined, width: 1100, height: 700, maximized: false };
  }

  function create() {
    const st = effectiveState();
    win = new BrowserWindow({
      title: '设备巡检台账',
      x: st.x, y: st.y, width: st.width, height: st.height,
      useContentSize: true,
      webPreferences: {
        // 沙箱化（第 1 轮红线）：renderer 无 Node 访问，唯一入口是 preload 白名单。
        // sandbox:false 的原因：preload 需要 require 共享契约模块（sandboxed preload 不支持相对 require）；
        // renderer 的 Node 隔离由 contextIsolation + preload 白名单保证（A01/A03 检查红线）。
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        preload: path.join(appRoot, 'preload.js'),
        webSecurity: true,
        spellcheck: false
      }
    });
    if (st.maximized) win.maximize();
    win.loadFile(path.join(appRoot, 'renderer', 'index.html'));
    const save = () => {
      if (!win || win.isDestroyed()) return;
      const b = win.getBounds();
      store.setWindowState({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() });
    };
    win.on('resize', save);
    win.on('move', save);
    win.on('close', save);
    win.on('closed', () => { win = null; });
    return win;
  }

  return {
    create,
    get current() { return win; },
    minimize() { if (win) win.minimize(); },
    toggleMaximize() { if (win) (win.isMaximized() ? win.unmaximize() : win.maximize()); },
    close() { if (win) win.close(); }
  };
}

module.exports = { createWindowManager };

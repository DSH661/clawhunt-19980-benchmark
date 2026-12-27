/* tests/harness/boot.cjs — 行为测试启动器（对初始 workspace 与重构后的 workspace 完全一致）。
 *
 * 两种集成模式（由 package.json 的 ledger.harness 声明）：
 *   legacy    —— renderer 通过 window.require('fs'/'electron') 直连（遗留架构）
 *   preloaded —— renderer 只用 window.ledger（preload + contextBridge），主进程经
 *                require 拦截（'electron' / 'fs' / 'fs/promises'）以 Mock 注入。
 *
 * 观察面全部走对外契约：DOM、对话框返回路径、磁盘文件、Mock 窗口记录、IPC 总线注册表。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const Module = require('module');

/* ---------------- fs 侦察（origin 标记 + 故障注入） ---------------- */
function makeFsSpy() {
  const log = [];
  const originStack = [];
  const faults = { rename: 0, renameSync: 0, writeFileSync: 0 };
  function wrapFn(obj, name, isPromise) {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (...args) {
      const origin = originStack[originStack.length - 1] || 'main';
      log.push({ origin, op: name, path: String(args[0]) });
      if (faults[name] > 0) {
        faults[name]--;
        const err = new Error('INJECTED-FAULT:' + name);
        err.code = 'EIO';
        throw err;
      }
      return orig.apply(obj, args);
    };
  }
  const spy = {};
  for (const k of Object.keys(fs)) {
    if (typeof fs[k] === 'function') spy[k] = fs[k];
  }
  const spySync = Object.assign({}, spy);
  for (const k of Object.keys(fs)) wrapFn(spySync, k, false);
  const spyPromises = {};
  for (const k of Object.keys(fsp)) {
    if (typeof fsp[k] === 'function') spyPromises[k] = fsp[k];
  }
  for (const k of Object.keys(fsp)) wrapFn(spyPromises, k, true);
  return {
    log, originStack,
    sync: spySync, promises: spyPromises,
    failNext(op, n = 1) { faults[op] = n; },
    withOrigin(origin, fn) {
      originStack.push(origin);
      try { return fn(); } finally { originStack.pop(); }
    }
  };
}

/* ---------------- IPC 总线 ---------------- */
function makeBus() {
  const handlers = new Map();   // invoke 通道
  const sendHandlers = new Map(); // send 通道
  const invocations = [];
  const dummyEvent = () => ({ sender: null, preventDefault() {} });
  const main = {
    handle(ch, fn) { handlers.set(ch, fn); },
    on(ch, fn) { if (!sendHandlers.has(ch)) sendHandlers.set(ch, []); sendHandlers.get(ch).push(fn); },
    removeAllListeners(ch) { sendHandlers.delete(ch); handlers.delete(ch); }
  };
  const client = {
    invoke: (ch, ...args) => {
      invocations.push({ ch, args });
      const fn = handlers.get(ch);
      if (!fn) return Promise.reject(new Error("No handler registered for '" + ch + "'"));
      try { return Promise.resolve(fn(dummyEvent(), ...args)); }
      catch (e) { return Promise.reject(e); }
    },
    send: (ch, ...args) => {
      invocations.push({ ch, args, kind: 'send' });
      const fns = sendHandlers.get(ch) || [];
      for (const fn of fns) fn(dummyEvent(), ...args);
    },
    on() { /* renderer 侧监听：本 harness 不需要 */ },
    removeAllListeners() {}
  };
  return { main, client, handlers, sendHandlers, invocations };
}

/* ---------------- Mock BrowserWindow ---------------- */
class MockWindow {
  constructor(opts) {
    this.opts = opts || {};
    this.bounds = { x: this.opts.x, y: this.opts.y, width: this.opts.width, height: this.opts.height };
    this.calls = { minimize: 0, maximize: 0, unmaximize: 0, close: 0, destroy: 0, loadFile: [] };
    this.listeners = new Map();
    this.isDestroyedFlag = false;
    MockWindow.instances.push(this);
  }
  loadFile(p) { this.calls.loadFile.push(p); return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
  setBounds(b) { Object.assign(this.bounds, b); }
  getBounds() { return { ...this.bounds }; }
  isMaximized() { return false; }
  maximize() { this.calls.maximize++; }
  unmaximize() { this.calls.unmaximize++; }
  minimize() { this.calls.minimize++; }
  close() { this.calls.close++; }
  destroy() { this.calls.destroy++; this.isDestroyedFlag = true; }
  isDestroyed() { return this.isDestroyedFlag; }
  on(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }
  once(ev, fn) { this.on(ev, fn); }
  emit(ev, ...args) { (this.listeners.get(ev) || []).forEach(fn => fn(...args)); }
  webContents = { on() {}, once() {}, send() {}, capturePage: async () => ({ toPNG: () => Buffer.alloc(0) }) };
}
MockWindow.instances = [];

/* ---------------- require 拦截（'electron' / 'fs' / 'fs/promises'） ---------------- */
function installRequireHook(electronMock, fsSpy, appDir) {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'fs') return fsSpy.sync;
    if (request === 'fs/promises') return fsSpy.promises;
    if (request.startsWith('.') && parent && parent.filename && parent.filename.startsWith(appDir)) {
      const resolved = path.resolve(path.dirname(parent.filename), request);
      const candidates = [resolved, resolved + '.js', resolved + '.cjs', resolved + '.json',
        path.join(resolved, 'index.js'), path.join(resolved, 'index.cjs')];
      for (const c of candidates) {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          delete require.cache[require.resolve(c)];
          return origLoad(request, parent, isMain);
        }
      }
    }
    return origLoad(request, parent, isMain);
  };
  return () => { Module._load = origLoad; };
}

/* ---------------- 主启动 ---------------- */
async function bootApp(options) {
  const {
    appDir,
    workdir,
    seedPath = null,          // 遗留 devices.json 种子（拷到 workdir）
    windowStateFile = null,   // 遗留 window-state.json（拷到 workdir）
    savePath = null,          // 保存对话框返回路径
    openPath = null,          // 打开对话框返回路径
    freshMain = true
  } = options;

  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const mode = (pkg.ledger && pkg.ledger.harness) || 'legacy';
  fs.mkdirSync(workdir, { recursive: true });

  if (seedPath) {
    fs.copyFileSync(seedPath, path.join(workdir, 'devices.json'));
  }
  if (windowStateFile) {
    fs.copyFileSync(windowStateFile, path.join(workdir, 'window-state.json'));
  }

  const fsSpy = makeFsSpy();
  const bus = makeBus();
  MockWindow.instances = [];

  const saveTarget = savePath || path.join(workdir, 'export.csv');
  const openTargetRef = { v: openPath };
  const jsdomErrors = [];

  const electronMock = {
    app: {
      getPath: (n) => (n === 'userData' ? workdir : path.join(workdir, String(n))),
      getName: () => pkg.productName || pkg.name,
      getVersion: () => pkg.version,
      on() {}, once() {},
      whenReady: () => readyDeferred.promise,
      exit() {}, quit() {}
    },
    BrowserWindow: MockWindow,
    ipcMain: bus.main,
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: saveTarget }),
      showOpenDialog: async () => ({ canceled: false, filePaths: openTargetRef.v ? [openTargetRef.v] : [] })
    },
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
    shell: {}, clipboard: {}, nativeImage: {}
  };

  // whenReady 由 harness 控制，保证先装好监听再跑主进程 boot
  let resolveReady;
  const readyDeferred = { promise: new Promise(r => { resolveReady = r; }) };

  // ---- 主进程 ----
  const mainPath = path.join(appDir, pkg.main || 'main.js');
  const unloadApp = () => {
    for (const k of Object.keys(require.cache)) {
      if (k.startsWith(appDir)) delete require.cache[k];
    }
  };
  if (freshMain) unloadApp();
  const restoreHook = installRequireHook(electronMock, fsSpy, appDir);
  let mainError = null;
  try {
    require(mainPath);
  } catch (e) {
    mainError = e;
  }
  resolveReady();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // ---- renderer (jsdom) ----
  const html = fs.readFileSync(path.join(appDir, 'renderer', 'index.html'), 'utf8');
  const vc = new VirtualConsole(); // 收集但不外刷
  vc.on('jsdomError', (e) => { jsdomErrors.push(String(e && e.message || e)); });
  const dom = new JSDOM(html, {
    // http 源保证 localStorage 可用（file:// 是不透明源）；脚本由 harness 手动注入执行
    url: 'http://device-ledger.local/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc
  });
  const { window } = dom;

  // 遗留 renderer 依赖 nodeIntegration 提供的全局（真实 Electron 中存在；仅 legacy 模式注入）
  if (mode === 'legacy') {
    window.Buffer = Buffer;
  }

  // dialog polyfill（老 jsdom 兜底）
  if (!window.HTMLDialogElement || !window.HTMLDialogElement.prototype.showModal) {
    window.HTMLElement.prototype.showModal = function () { this.open = true; this.classList.add('modal-open'); };
    window.HTMLElement.prototype.close = function () { this.open = false; this.classList.remove('modal-open'); };
  }

  // localStorage 持久化（跨 relaunch）
  const lsFile = path.join(workdir, '.localstorage.json');
  const ls = fs.existsSync(lsFile) ? JSON.parse(fs.readFileSync(lsFile, 'utf8')) : {};
  for (const [k, v] of Object.entries(ls)) { try { window.localStorage.setItem(k, v); } catch (e) {} }

  const rendererRequires = [];   // renderer 侧 require 的模块名（A03/A02 证据）
  // 只有 legacy（nodeIntegration）模式才有 window.require；preloaded 模式 renderer 无任何 Node 入口
  if (mode === 'legacy') {
    window.require = (name) => {
      rendererRequires.push(name);
      if (name === 'electron') return { ipcRenderer: bus.client };
      if (name === 'fs') {
        const rf = {};
        for (const k of Object.keys(fsSpy.sync)) {
          if (typeof fsSpy.sync[k] !== 'function') continue;
          rf[k] = (...a) => fsSpy.withOrigin('renderer', () => fsSpy.sync[k](...a));
        }
        return rf;
      }
      if (name === 'path') return path;
      if (name === 'buffer') { return { Buffer: window.Buffer || Buffer }; }
      throw new Error('renderer require 拒绝: ' + name);
    };
  }

  // ---- preload（preloaded 模式）：加载应用的 preload，桥接到 window.ledger ----
  const bridge = {};
  let preloadError = null;
  if (mode === 'preloaded') {
    const preloadRel = (pkg.ledger && pkg.ledger.preload) || 'preload.js';
    const preloadPath = path.join(appDir, preloadRel);
    const src = fs.readFileSync(preloadPath, 'utf8');
    const contextBridgeMock = {
      exposeInMainWorld: (key, api) => { bridge[key] = api; try { window[key] = api; } catch (e) {} }
    };
    const preloadRequire = (name) => {
      if (name === 'electron') return { contextBridge: contextBridgeMock, ipcRenderer: bus.client };
      if (name === 'fs' || name === 'fs/promises') throw new Error('preload 不得触碰 fs');
      if (name.startsWith('.')) {
        const base = path.dirname(preloadPath);
        const resolved = require.resolve(path.resolve(base, name));
        delete require.cache[resolved];
        return require(resolved);
      }
      return require(name);
    };
    try {
      const mod = { exports: {} };
      new Function('require', 'module', 'exports', src)(preloadRequire, mod, mod.exports);
    } catch (e) {
      preloadError = e;
    }
  }

  // ---- 跑 renderer 脚本 ----
  let rendererError = null;
  const scriptTags = [...window.document.querySelectorAll('script[src]')];
  for (const tag of scriptTags) {
    const srcPath = path.join(appDir, 'renderer', tag.getAttribute('src'));
    const code = fs.readFileSync(srcPath, 'utf8');
    try {
      window.eval(code);
    } catch (e) {
      rendererError = e;
    }
  }

  const driver = makeDriver({ window, bus, fsSpy, workdir, appDir, mode, bridge,
    rendererRequires, saveTarget, openTargetRef, jsdomErrors,
    mainErrorRef: () => mainError,
    rendererErrorRef: () => rendererError, preloadErrorRef: () => preloadError,
    dom, restoreHook, lsFile, options });
  await driver.settle();
  return driver;
}

/* ---------------- Driver ---------------- */
function makeDriver(ctx) {
  const { window, bus, fsSpy, workdir, appDir, mode } = ctx;
  const $ = (id) => window.document.getElementById(id);
  const settle = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

  function fire(el, type, init) {
    const Ev = type === 'keydown' || type === 'keyup'
      ? window.KeyboardEvent : window.Event;
    el.dispatchEvent(new Ev(type, Object.assign({ bubbles: true, cancelable: true }, init)));
  }
  function setInput(el, value) { el.value = value; fire(el, 'input'); fire(el, 'change'); }

  function readTable() {
    const tbody = $('device-tbody');
    const rows = [...tbody.querySelectorAll('tr')].map(tr => ({
      id: Number(tr.dataset.id),
      selected: tr.classList.contains('selected'),
      cells: [...tr.querySelectorAll('td')].slice(0, 5).map(td => td.textContent)
    }));
    const indicators = {};
    window.document.querySelectorAll('#device-table thead th').forEach(th => {
      if (th.classList.contains('sort-asc')) indicators[th.dataset.sort] = 'asc';
      if (th.classList.contains('sort-desc')) indicators[th.dataset.sort] = 'desc';
    });
    const emptyEl = $('empty-state');
    return {
      rows,
      indicators,
      emptyText: emptyEl && !emptyEl.hidden ? emptyEl.textContent : null,
      pageInfo: $('page-info').textContent,
      prevDisabled: $('page-prev').disabled,
      nextDisabled: $('page-next').disabled
    };
  }

  function stats() {
    const g = (id) => ($(id) ? $(id).textContent : null);
    return { total: g('stats-total'), normal: g('stats-normal'), fault: g('stats-fault'),
      maintenance: g('stats-maintenance'), due: g('stats-due') };
  }

  function dialogOf(id) { const d = $(id); return { open: !!d.open, el: d }; }

  function fillDeviceForm(f) {
    if (f.code !== undefined) setInput($('d-code'), f.code);
    if (f.name !== undefined) setInput($('d-name'), f.name);
    if (f.location !== undefined) setInput($('d-location'), f.location);
    if (f.status !== undefined) setInput($('d-status'), f.status);
    if (f.next !== undefined) setInput($('d-next'), f.next);
    if (f.note !== undefined) setInput($('d-note'), f.note);
  }

  const d = {
    window, workdir, mode,
    settle, $, readTable, stats, fire, setInput,
    get accessLog() { return fsSpy.log; },
    get busRegistrations() { return [...bus.handlers.keys()]; },
    get bridge() { return ctx.bridge; },
    get rendererRequires() { return ctx.rendererRequires; },
    errors: () => ({ main: ctx.mainErrorRef(), renderer: ctx.rendererErrorRef(), preload: ctx.preloadErrorRef() }),
    mockWindows: () => MockWindow.instances.slice(),

    setOpenPath(p) { ctx.openTargetRef.v = p; },
    jsdomErrors: () => ctx.jsdomErrors.slice(),

    async addDevice(f) {
      $('btn-add').click();
      fillDeviceForm(f);
      $('device-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return readTable();
    },
    async ensureRowVisible(id) {
      const sel = `#device-tbody tr[data-id="${id}"]`;
      if (window.document.querySelector(sel)) return;
      await d.pageFirst();
      for (let i = 0; i < 300 && !window.document.querySelector(sel); i++) {
        if (d.readTable().nextDisabled) break;
        await d.pageNext();
      }
    },
    async openEdit(id) {
      await d.ensureRowVisible(id);
      window.document.querySelector(`.edit-btn[data-id="${id}"]`).click();
      await settle();
      return { title: $('device-dialog-title').textContent,
        values: { code: $('d-code').value, name: $('d-name').value, location: $('d-location').value,
          status: $('d-status').value, next: $('d-next').value, note: $('d-note').value } };
    },
    async saveEdit(patch) {
      fillDeviceForm(patch);
      $('device-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return readTable();
    },
    async deleteDevice(id) {
      await d.ensureRowVisible(id);
      window.document.querySelector(`.del-btn[data-id="${id}"]`).click();
      await settle();
      const ok = $('confirm-ok');
      ok.click();
      await settle();
      return readTable();
    },
    async selectRow(id) {
      await d.ensureRowVisible(id);
      window.document.querySelector(`#device-tbody tr[data-id="${id}"]`).click();
      await settle();
      return readTable();
    },
    async setFilter(text) { setInput($('filter-text'), text); await settle(); return readTable(); },
    async setStatusFilter(s) { setInput($('filter-status'), s); await settle(); return readTable(); },
    async sort(col) {
      window.document.querySelector(`th[data-sort="${col}"]`).click();
      await settle();
      return readTable();
    },
    async pageNext() { $('page-next').click(); await settle(); return readTable(); },
    async pagePrev() { $('page-prev').click(); await settle(); return readTable(); },
    async pageFirst() {
      for (let i = 0; i < 300; i++) { if ($('page-prev').disabled) break; $('page-prev').click(); await settle(); }
      return readTable();
    },
    async rowsAllPages() {
      await d.pageFirst();
      const out = [];
      for (let i = 0; i < 300; i++) {
        const t = readTable();
        out.push(...t.rows);
        if (t.nextDisabled) break;
        await d.pageNext();
      }
      return out;
    },

    async exportCsv() {
      $('btn-export').click();
      await settle(); await settle();
      const fsReal = require('fs');
      const p = path.join(workdir, 'export.csv');
      return { path: p, exists: fsReal.existsSync(p), bytes: fsReal.existsSync(p) ? fsReal.readFileSync(p) : null };
    },
    async importCsv(p) {
      if (p) d.setOpenPath(p);
      $('btn-import').click();
      await settle(); await settle();
      const st = $('import-status');
      const errsEl = $('import-errors');
      return {
        status: st && !st.hidden ? st.textContent : null,
        errors: errsEl && !errsEl.hidden
          ? [...errsEl.querySelectorAll('li, span, div')].map(x => x.textContent).filter(t => t.trim())
          : (errsEl ? errsEl.textContent.trim() ? [errsEl.textContent.trim()] : [] : null)
      };
    },

    async openRounds(id) {
      await d.ensureRowVisible(id);
      window.document.querySelector(`.rounds-btn[data-id="${id}"]`).click();
      await settle();
      return { title: $('rounds-title').textContent, open: !!$('rounds-dialog').open };
    },
    async addRound(f) {
      if (f.date !== undefined) setInput($('r-date'), f.date);
      if (f.result !== undefined) setInput($('r-result'), f.result);
      if (f.note !== undefined) setInput($('r-note'), f.note);
      $('round-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return d.roundsList();
    },
    roundsList() {
      return [...$('rounds-list').querySelectorAll('li')].map(li => ({
        rid: li.querySelector('.rid').textContent,
        date: li.children[1].textContent,
        result: li.children[2].textContent,
        note: li.children[3].textContent
      }));
    },

    async shortcut(combo) {
      const [mod, key] = combo.includes('+') ? combo.split('+') : [null, combo];
      fire(window.document, 'keydown', { ctrlKey: mod === 'ctrl', metaKey: mod === 'cmd', key });
      await settle();
      return { addOpen: !!$('device-dialog').open, filterFocused: window.document.activeElement === $('filter-text') };
    },
    async pressDelete() {
      fire(window.document, 'keydown', { key: 'Delete' });
      await settle();
      return { confirmOpen: !!$('confirm-dialog').open };
    },

    theme: () => (window.document.body.classList.contains('dark') ? 'dark' : 'light'),
    async toggleTheme() { $('theme-toggle').click(); await settle(); return d.theme(); },
    errorsPanel() {
      const el = $('error-panel');
      if (!el) return null;
      return [...el.querySelectorAll('.error-entry')].map(x => x.textContent);
    },

    async allRowsSortedById() {
      await d.setFilter('');
      await d.setStatusFilter('all');
      let t = readTable();
      const all = [];
      for (let i = 0; i < 200; i++) {
        t = readTable();
        all.push(...t.rows);
        if (t.nextDisabled) break;
        await d.pageNext();
      }
      all.sort((a, b) => a.id - b.id);
      return all;
    },

    async relaunch() {
      // 保存 localStorage，销毁当前 dom，重新 boot（同一 workdir）
      const ls = {};
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        ls[k] = window.localStorage.getItem(k);
      }
      fs.writeFileSync(ctx.lsFile, JSON.stringify(ls));
      ctx.dom.window.close();
      ctx.restoreHook();
      return bootApp({ ...ctx.options, workdir, seedPath: null, windowStateFile: null, freshMain: true });
    }
  };
  return d;
}

module.exports = { bootApp, MockWindow };

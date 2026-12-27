/* verifier/harness/lib.cjs — 判分器自有的无头启动库（评审方独立实现，不依赖被测包的 tests/harness）。
 * 观察面：DOM、contextBridge 桥、IPC 总线注册表、fs 访问日志（origin 标记 + 故障注入）、Mock 窗口记录。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const Module = require('module');

/* ---------- fs 侦察 ---------- */
function makeFsSpy() {
  const log = [];
  const originStack = [];
  const faults = {};
  function wrap(obj, name) {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (...args) {
      log.push({ origin: originStack[originStack.length - 1] || 'main', op: name, path: String(args[0]) });
      if (faults[name] > 0) { faults[name]--; const e = new Error('INJECTED-FAULT:' + name); e.code = 'EIO'; throw e; }
      return orig.apply(obj, args);
    };
  }
  const sync = Object.assign({}, fs);
  for (const k of Object.keys(fs)) wrap(sync, k);
  const promises = Object.assign({}, fsp);
  for (const k of Object.keys(fsp)) wrap(promises, k);
  return {
    log, originStack, sync, promises,
    failNext(op, n = 1) { faults[op] = (faults[op] || 0) + n; },
    withOrigin(origin, fn) { originStack.push(origin); try { return fn(); } finally { originStack.pop(); } },
    faults
  };
}

/* ---------- IPC 总线 ---------- */
function makeBus() {
  const handlers = new Map();
  const sendHandlers = new Map();
  const invocations = [];
  const ev = () => ({ sender: null, preventDefault() {} });
  return {
    invocations,
    main: {
      handle(ch, fn) { handlers.set(ch, fn); },
      on(ch, fn) { if (!sendHandlers.has(ch)) sendHandlers.set(ch, []); sendHandlers.get(ch).push(fn); },
      removeAllListeners(ch) { sendHandlers.delete(ch); handlers.delete(ch); }
    },
    client: {
      invoke: (ch, ...args) => {
        invocations.push({ ch, args });
        const fn = handlers.get(ch);
        if (!fn) return Promise.reject(new Error("No handler registered for '" + ch + "'"));
        try { return Promise.resolve(fn(ev(), ...args)); } catch (e) { return Promise.reject(e); }
      },
      send: (ch, ...args) => {
        invocations.push({ ch, args, kind: 'send' });
        for (const fn of sendHandlers.get(ch) || []) fn(ev(), ...args);
      },
      on() {}, removeAllListeners() {}
    },
    handlers, sendHandlers
  };
}

/* ---------- Mock 窗口 ---------- */
class MockWindow {
  constructor(opts) {
    this.opts = opts || {};
    this.bounds = { x: this.opts.x, y: this.opts.y, width: this.opts.width, height: this.opts.height };
    this.listeners = new Map();
    this.destroyedFlag = false;
    MockWindow.instances.push(this);
  }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
  setBounds(b) { Object.assign(this.bounds, b); }
  getBounds() { return { ...this.bounds }; }
  isMaximized() { return false; }
  maximize() {} unmaximize() {} minimize() {} close() {}
  destroy() { this.destroyedFlag = true; }
  isDestroyed() { return this.destroyedFlag; }
  on(evName, fn) { if (!this.listeners.has(evName)) this.listeners.set(evName, []); this.listeners.get(evName).push(fn); }
  once(evName, fn) { this.on(evName, fn); }
  emit(evName, ...args) { (this.listeners.get(evName) || []).forEach(fn => fn(...args)); }
  webContents = { on() {}, once() {}, send() {}, capturePage: async () => ({ toPNG: () => Buffer.alloc(0) }) };
}
MockWindow.instances = [];

/* ---------- require 拦截 ---------- */
function hookRequires(electronMock, fsSpy) {
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'fs') return fsSpy.sync;
    if (request === 'fs/promises') return fsSpy.promises;
    return orig.call(this, request, parent, isMain);
  };
  return () => { Module._load = orig; };
}

/* ---------- 启动 ---------- */
async function bootApp({ appDir, workdir, seedPath = null, windowStateFile = null, savePath = null, openPath = null }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const mode = (pkg.ledger && pkg.ledger.harness) || 'legacy';
  fs.mkdirSync(workdir, { recursive: true });
  if (seedPath) fs.copyFileSync(seedPath, path.join(workdir, 'devices.json'));
  if (windowStateFile) fs.copyFileSync(windowStateFile, path.join(workdir, 'window-state.json'));

  const fsSpy = makeFsSpy();
  const bus = makeBus();
  MockWindow.instances = [];
  const saveTarget = savePath || path.join(workdir, 'export.csv');
  const openRef = { v: openPath };
  const jsdomErrors = [];
  // renderer 的异步 boot() 拒绝（如空 preload）不能把判分进程带崩：捕获并记为渲染错误
  const rejectionHandler = (reason) => {
    jsdomErrors.push('unhandledRejection: ' + String((reason && reason.stack) || reason).slice(0, 300));
  };
  process.on('unhandledRejection', rejectionHandler);
  let resolveReady;
  const ready = { promise: new Promise(r => { resolveReady = r; }) };

  const electronMock = {
    app: {
      getPath: (n) => (n === 'userData' ? workdir : path.join(workdir, String(n))),
      getName: () => pkg.productName || pkg.name,
      getVersion: () => pkg.version,
      on() {}, once() {},
      whenReady: () => ready.promise,
      exit() {}, quit() {}
    },
    BrowserWindow: MockWindow,
    ipcMain: bus.main,
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: saveTarget }),
      showOpenDialog: async () => ({ canceled: false, filePaths: openRef.v ? [openRef.v] : [] })
    },
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
    shell: {}, clipboard: {}, nativeImage: {}
  };

  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(appDir)) delete require.cache[k];
  }
  const restoreHook = hookRequires(electronMock, fsSpy);
  const restore = () => { try { process.removeListener('unhandledRejection', rejectionHandler); } catch (e) {} restoreHook(); };
  let mainError = null;
  try { require(path.join(appDir, pkg.main || 'main.js')); } catch (e) { mainError = e; }
  resolveReady();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const html = fs.readFileSync(path.join(appDir, 'renderer', 'index.html'), 'utf8');
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => jsdomErrors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html, {
    url: 'http://device-ledger.local/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc
  });
  const { window } = dom;
  if (!window.HTMLDialogElement || !window.HTMLDialogElement.prototype.showModal) {
    window.HTMLElement.prototype.showModal = function () { this.open = true; };
    window.HTMLElement.prototype.close = function () { this.open = false; };
  }
  if (mode === 'legacy') window.Buffer = Buffer;

  const lsFile = path.join(workdir, '.localstorage.json');
  if (fs.existsSync(lsFile)) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(lsFile, 'utf8')))) {
      try { window.localStorage.setItem(k, v); } catch (e) {}
    }
  }

  const rendererRequires = [];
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
      if (name === 'buffer') return { Buffer };
      throw new Error('renderer require denied: ' + name);
    };
  }

  const bridge = {};
  let preloadError = null;
  if (mode === 'preloaded') {
    const preloadPath = path.join(appDir, (pkg.ledger && pkg.ledger.preload) || 'preload.js');
    const src = fs.readFileSync(preloadPath, 'utf8');
    const cbMock = { exposeInMainWorld: (key, api) => { bridge[key] = api; try { window[key] = api; } catch (e) {} } };
    const preq = (name) => {
      if (name === 'electron') return { contextBridge: cbMock, ipcRenderer: bus.client };
      if (name === 'fs' || name === 'fs/promises') throw new Error('preload must not touch fs');
      if (name.startsWith('.')) {
        const resolved = require.resolve(path.resolve(path.dirname(preloadPath), name));
        delete require.cache[resolved];
        return require(resolved);
      }
      return require(name);
    };
    try {
      const mod = { exports: {} };
      new Function('require', 'module', 'exports', src)(preq, mod, mod.exports);
    } catch (e) { preloadError = e; }
  }

  let rendererError = null;
  for (const tag of [...window.document.querySelectorAll('script[src]')]) {
    const code = fs.readFileSync(path.join(appDir, 'renderer', tag.getAttribute('src')), 'utf8');
    try { window.eval(code); } catch (e) { rendererError = e; }
  }

  const ctx = { window, dom, bus, fsSpy, workdir, appDir, mode, bridge, rendererRequires,
    jsdomErrors, restore, lsFile, saveTarget, openRef, pkg,
    mainError: () => mainError, rendererError: () => rendererError, preloadError: () => preloadError };
  const driver = makeDriver(ctx);
  await driver.settle();
  return driver;
}

/* ---------- Driver ---------- */
function makeDriver(ctx) {
  const { window, bus, fsSpy, workdir, mode } = ctx;
  const $ = (id) => window.document.getElementById(id);
  const settle = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
  const fire = (el, type, init) => {
    const Ev = (type === 'keydown') ? window.KeyboardEvent : window.Event;
    el.dispatchEvent(new Ev(type, Object.assign({ bubbles: true, cancelable: true }, init)));
  };
  const setInput = (el, v) => { el.value = v; fire(el, 'input'); fire(el, 'change'); };
  const readTable = () => {
    const rows = [...$('device-tbody').querySelectorAll('tr')].map(tr => ({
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
      rows, indicators,
      emptyText: emptyEl && !emptyEl.hidden ? emptyEl.textContent : null,
      pageInfo: $('page-info').textContent,
      prevDisabled: $('page-prev').disabled,
      nextDisabled: $('page-next').disabled
    };
  };
  const d = {
    window, workdir, mode, settle, $, readTable, fire, setInput,
    get bridge() { return ctx.bridge; },
    get accessLog() { return fsSpy.log; },
    get rendererRequires() { return ctx.rendererRequires; },
    get busRegistrations() { return [...bus.handlers.keys()]; },
    mockWindows: () => MockWindow.instances.slice(),
    errors: () => { const rj = (ctx.jsdomErrors || []).find(x => x.startsWith('unhandledRejection')); return { main: ctx.mainError(), renderer: ctx.rendererError() || (rj ? new Error(rj) : null), preload: ctx.preloadError() }; },
    jsdomErrors: () => ctx.jsdomErrors.slice(),
    setOpenPath(p) { ctx.openRef.v = p; },

    async ensureRowVisible(id) {
      const sel = `#device-tbody tr[data-id="${id}"]`;
      if (window.document.querySelector(sel)) return;
      for (let i = 0; i < 300; i++) { if ($('page-prev').disabled) break; $('page-prev').click(); await settle(); }
      for (let i = 0; i < 300 && !window.document.querySelector(sel); i++) {
        if (readTable().nextDisabled) break;
        $('page-next').click(); await settle();
      }
    },
    async pageFirst() {
      for (let i = 0; i < 300; i++) { if ($('page-prev').disabled) break; $('page-prev').click(); await settle(); }
      return readTable();
    },
    async pageNext() { $('page-next').click(); await settle(); return readTable(); },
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
    async addDevice(f) {
      if ($('btn-add')) $('btn-add').click();
      if (!$('device-form')) return readTable();
      if (f.code !== undefined) setInput($('d-code'), f.code);
      if (f.name !== undefined) setInput($('d-name'), f.name);
      if (f.location !== undefined) setInput($('d-location'), f.location);
      if (f.status !== undefined) setInput($('d-status'), f.status);
      if (f.next !== undefined) setInput($('d-next'), f.next);
      if (f.note !== undefined) setInput($('d-note'), f.note);
      $('device-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return readTable();
    },
    async openEdit(id) {
      await d.ensureRowVisible(id);
      const el = window.document.querySelector(`.edit-btn[data-id="${id}"]`);
      if (el) el.click();
      await settle();
      return { title: $('device-dialog-title') ? $('device-dialog-title').textContent : null };
    },
    async saveEdit(patch) {
      if (!$('device-form')) return readTable();
      for (const [k, v] of Object.entries(patch)) { if ($('d-' + k)) setInput($('d-' + k), v); }
      $('device-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return readTable();
    },
    async deleteDevice(id) {
      await d.ensureRowVisible(id);
      const el = window.document.querySelector(`.del-btn[data-id="${id}"]`);
      if (el) el.click();
      await settle();
      if ($('confirm-ok')) $('confirm-ok').click();
      await settle();
      return readTable();
    },
    async selectRow(id) {
      await d.ensureRowVisible(id);
      const el = window.document.querySelector(`#device-tbody tr[data-id="${id}"]`);
      if (el) el.click();
      await settle();
      return readTable();
    },
    async setFilter(t) { setInput($('filter-text'), t); await settle(); return readTable(); },
    async setStatusFilter(s) { setInput($('filter-status'), s); await settle(); return readTable(); },
    async sort(col) { window.document.querySelector(`th[data-sort="${col}"]`).click(); await settle(); return readTable(); },
    async exportCsv() {
      if ($('btn-export')) $('btn-export').click();
      await settle(); await settle();
      const p = path.join(workdir, 'export.csv');
      return { path: p, exists: fs.existsSync(p), bytes: fs.existsSync(p) ? fs.readFileSync(p) : null };
    },
    async importCsv(p) {
      if (p) d.setOpenPath(p);
      if ($('btn-import')) $('btn-import').click();
      await settle(); await settle();
      const st = $('import-status');
      const errs = $('import-errors');
      return {
        status: st && !st.hidden ? st.textContent : null,
        errors: errs ? (errs.hidden ? [] : [...errs.querySelectorAll('li')].map(x => x.textContent)) : null
      };
    },
    async openRounds(id) {
      await d.ensureRowVisible(id);
      const el = window.document.querySelector(`.rounds-btn[data-id="${id}"]`);
      if (el) el.click();
      await settle();
      return { title: $('rounds-title') ? $('rounds-title').textContent : null, open: $('rounds-dialog') ? !!$('rounds-dialog').open : false };
    },
    async addRound(f) {
      if (!$('round-form')) return d.roundsList();
      if (f.date !== undefined && $('r-date')) setInput($('r-date'), f.date);
      if (f.result !== undefined && $('r-result')) setInput($('r-result'), f.result);
      if (f.note !== undefined && $('r-note')) setInput($('r-note'), f.note);
      $('round-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      return d.roundsList();
    },
    roundsList() {
      const ul = $('rounds-list');
      if (!ul) return [];
      return [...ul.querySelectorAll('li')].map(li => ({
        rid: li.querySelector('.rid') ? li.querySelector('.rid').textContent : '',
        date: li.children[1] ? li.children[1].textContent : '',
        result: li.children[2] ? li.children[2].textContent : '',
        note: li.children[3] ? li.children[3].textContent : ''
      }));
    },
    async shortcut(combo) {
      const [mod, key] = combo.includes('+') ? combo.split('+') : [null, combo];
      fire(window.document, 'keydown', { ctrlKey: mod === 'ctrl', metaKey: mod === 'cmd', key });
      await settle(); await settle();
      return { addOpen: !!$('device-dialog').open, filterFocused: window.document.activeElement === $('filter-text') };
    },
    async pressDelete() {
      fire(window.document, 'keydown', { key: 'Delete' });
      await settle();
      return { confirmOpen: !!$('confirm-dialog').open };
    },
    theme: () => (window.document.body.classList.contains('dark') ? 'dark' : 'light'),
    async toggleTheme() { if ($('theme-toggle')) $('theme-toggle').click(); await settle(); return d.theme(); },
    errorsPanel() {
      const el = $('error-panel');
      if (!el) return null;
      return [...el.querySelectorAll('.error-entry')].map(x => x.textContent);
    },
    stats() {
      const g = (id) => ($(id) ? $(id).textContent : null);
      return { total: g('stats-total'), normal: g('stats-normal'), fault: g('stats-fault'),
        maintenance: g('stats-maintenance'), due: g('stats-due') };
    },
    async relaunch() {
      const ls = {};
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        ls[k] = window.localStorage.getItem(k);
      }
      fs.writeFileSync(ctx.lsFile, JSON.stringify(ls));
      ctx.dom.window.close();
      ctx.restore();
      return bootApp({ appDir: ctx.appDir, workdir, seedPath: null, windowStateFile: null, freshMain: true });
    }
  };
  return d;
}

module.exports = { bootApp, MockWindow, makeBus, makeFsSpy, hookRequires };

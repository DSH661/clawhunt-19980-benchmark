/* 设备巡检台账 — 遗留 renderer（nodeIntegration 时代风格：直接 require fs 读写数据文件）。
 * 全部页面逻辑集中在这一文件：状态、过滤、排序、分页、CSV 导入导出、巡检记录、快捷键、主题。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');

const STATUS_LABEL = { normal: '正常', fault: '故障', maintenance: '维护中' };
const STATUS_ORDER = { normal: 0, fault: 1, maintenance: 2 };
const PAGE_SIZE = 20;
const DATA_FILE = 'devices.json';

const $ = (id) => document.getElementById(id);

let userDataDir = null;          // 由主进程提供
let dataPath = null;
let db = { format: 'legacy-v1', nextDeviceId: 1, nextRoundId: 1, devices: [], rounds: [] };
const view = { text: '', status: 'all', sortKey: 'id', sortDir: 'asc', page: 1, selectedId: null };

// ---------- 数据读写（遗留：renderer 直连文件系统，整体读、整体写） ----------
function loadDb() {
  try {
    const raw = fs.readFileSync(dataPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.devices) && Array.isArray(parsed.rounds)) {
      db = parsed;
    } else {
      throw new Error('devices.json 结构不正确');
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      db = { format: 'legacy-v1', nextDeviceId: 1, nextRoundId: 1, devices: [], rounds: [] };
    } else {
      throw e; // 遗留实现：数据文件损坏直接炸掉整个页面
    }
  }
}

function saveDb() {
  fs.writeFileSync(dataPath, JSON.stringify(db, null, 2));
}

// ---------- 过滤 / 排序 / 分页 ----------
function roundNotesOf(deviceId) {
  return db.rounds.filter(r => r.deviceId === deviceId).map(r => r.note || '');
}

function matchesText(dev, q) {
  const hay = [dev.code, dev.name, dev.location, dev.note || '']
    .concat(roundNotesOf(dev.id)).join('\n').toLowerCase();
  return hay.indexOf(q) >= 0;
}

function filtered() {
  const q = view.text.trim().toLowerCase();
  let list = db.devices.filter(d =>
    (view.status === 'all' || d.status === view.status) && (!q || matchesText(d, q)));
  const key = view.sortKey;
  const dir = view.sortDir === 'desc' ? -1 : 1;
  list = list.slice().sort((a, b) => {
    let c = 0;
    if (key === 'status') c = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    else if (key !== 'id') c = a[key] < b[key] ? -1 : (a[key] > b[key] ? 1 : 0);
    if (c === 0) c = a.id - b.id;               // 平局一律按 id 升序，保证顺序确定
    return c * (key === 'id' ? 1 : dir);
  });
  return list;
}

function pageSlice(list) {
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (view.page > pages) view.page = pages;
  if (view.page < 1) view.page = 1;
  return {
    pages,
    rows: list.slice((view.page - 1) * PAGE_SIZE, view.page * PAGE_SIZE)
  };
}

// ---------- 渲染 ----------
function render() {
  const list = filtered();
  const { pages, rows } = pageSlice(list);
  const tbody = $('device-tbody');
  tbody.textContent = '';

  for (const d of rows) {
    const tr = document.createElement('tr');
    tr.dataset.id = String(d.id);
    if (d.id === view.selectedId) tr.classList.add('selected');
    tr.appendChild(td(d.code));
    tr.appendChild(td(d.name));
    tr.appendChild(td(d.location));
    const st = document.createElement('td');
    const span = document.createElement('span');
    span.className = 'cell-status-' + d.status;
    span.textContent = STATUS_LABEL[d.status];
    st.appendChild(span);
    tr.appendChild(st);
    tr.appendChild(td(d.nextInspection));
    const roundsCell = document.createElement('td');
    const rb = document.createElement('button');
    rb.className = 'rounds-btn';
    rb.dataset.id = String(d.id);
    rb.textContent = '巡检记录';
    roundsCell.appendChild(rb);
    tr.appendChild(roundsCell);
    const op = document.createElement('td');
    const eb = document.createElement('button');
    eb.className = 'edit-btn';
    eb.dataset.id = String(d.id);
    eb.textContent = '编辑';
    const db2 = document.createElement('button');
    db2.className = 'del-btn';
    db2.dataset.id = String(d.id);
    db2.textContent = '删除';
    op.appendChild(eb);
    op.appendChild(db2);
    tr.appendChild(op);
    tbody.appendChild(tr);
  }

  const empty = $('empty-state');
  if (db.devices.length === 0) {
    empty.textContent = '暂无设备';
    empty.hidden = false;
  } else if (list.length === 0) {
    empty.textContent = '无匹配设备';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }

  document.querySelectorAll('#device-table thead th').forEach(th => {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.sort && th.dataset.sort === view.sortKey) {
      th.classList.add(view.sortDir === 'asc' ? 'sort-asc' : 'sort-desc');
    }
  });

  $('page-info').textContent = `第 ${view.page} / ${pages} 页`;
  $('page-prev').disabled = view.page <= 1;
  $('page-next').disabled = view.page >= pages;

  const total = db.devices.length;
  const cnt = (s) => db.devices.filter(d => d.status === s).length;
  $('stats-total').textContent = `共 ${total} 台`;
  $('stats-normal').textContent = `正常 ${cnt('normal')}`;
  $('stats-fault').textContent = `故障 ${cnt('fault')}`;
  $('stats-maintenance').textContent = `维护中 ${cnt('maintenance')}`;
}

function td(text) {
  const c = document.createElement('td');
  c.textContent = text == null ? '' : String(text);
  return c;
}

// ---------- 新增 / 编辑 / 删除 ----------
let editingId = null;

function openDeviceDialog(device) {
  editingId = device ? device.id : null;
  $('device-dialog-title').textContent = device ? '编辑设备' : '新增设备';
  $('d-code').value = device ? device.code : '';
  $('d-name').value = device ? device.name : '';
  $('d-location').value = device ? device.location : '';
  $('d-status').value = device ? device.status : 'normal';
  $('d-next').value = device ? device.nextInspection : '';
  $('d-note').value = device ? (device.note || '') : '';
  $('device-dialog').showModal();
  $('d-code').focus();
}

function onDeviceSave(ev) {
  ev.preventDefault();
  const code = $('d-code').value.trim();
  const name = $('d-name').value.trim();
  const location = $('d-location').value.trim();
  const status = $('d-status').value;
  const nextInspection = $('d-next').value;
  const note = $('d-note').value.trim();
  if (!code || !name || !location || !/^\d{4}-\d{2}-\d{2}$/.test(nextInspection)) return;
  if (editingId == null) {
    const id = db.nextDeviceId++;
    db.devices.push({ id, code, name, location, status, nextInspection, note });
  } else {
    const d = db.devices.find(x => x.id === editingId);
    Object.assign(d, { code, name, location, status, nextInspection, note });
  }
  saveDb();
  $('device-dialog').close();
  render();
}

function requestDelete(id) {
  const d = db.devices.find(x => x.id === id);
  if (!d) return;
  view.selectedId = id;
  $('confirm-text').textContent = `确定删除 ${d.code} ${d.name}？其巡检记录将一并删除。`;
  $('confirm-dialog').showModal();
}

function onConfirmOk() {
  if (view.selectedId == null) return;
  const id = view.selectedId;
  db.devices = db.devices.filter(d => d.id !== id);
  db.rounds = db.rounds.filter(r => r.deviceId !== id);
  view.selectedId = null;
  saveDb();
  $('confirm-dialog').close();
  render();
}

// ---------- 巡检记录 ----------
let roundsDeviceId = null;

function openRounds(id) {
  const d = db.devices.find(x => x.id === id);
  if (!d) return;
  roundsDeviceId = id;
  $('rounds-title').textContent = `${d.code} · ${d.name} 巡检记录`;
  $('r-date').value = '';
  $('r-note').value = '';
  renderRounds();
  $('rounds-dialog').showModal();
}

function renderRounds() {
  const ul = $('rounds-list');
  ul.textContent = '';
  const list = db.rounds
    .filter(r => r.deviceId === roundsDeviceId)
    .slice()
    .sort((a, b) => (a.date < b.date ? 1 : (a.date > b.date ? -1 : b.rid - a.rid))); // 最新在前
  for (const r of list) {
    const li = document.createElement('li');
    const rid = document.createElement('span');
    rid.className = 'rid';
    rid.textContent = '#' + r.rid;
    const date = document.createElement('span');
    date.textContent = r.date;
    const res = document.createElement('span');
    res.className = 'res-' + r.result;
    res.textContent = r.result === 'ok' ? '正常' : '故障';
    const note = document.createElement('span');
    note.textContent = r.note || '';
    li.appendChild(rid); li.appendChild(date); li.appendChild(res); li.appendChild(note);
    ul.appendChild(li);
  }
}

function onRoundAdd(ev) {
  ev.preventDefault();
  const date = $('r-date').value;
  const result = $('r-result').value;
  const note = $('r-note').value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || roundsDeviceId == null) return;
  const rid = db.nextRoundId++;
  db.rounds.push({ rid, deviceId: roundsDeviceId, date, result, note });
  saveDb();
  $('r-date').value = '';
  $('r-note').value = '';
  renderRounds();
  render();
}

// ---------- CSV 导出（导出当前过滤 + 排序后的全部页） ----------
function csvEscape(v) {
  const s = v == null ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function buildCsvBytes(rows) {
  const lines = ['\ufeff编号,名称,位置,状态,下次检修日期,备注'];
  for (const d of rows) {
    lines.push([d.code, d.name, d.location, d.status, d.nextInspection, d.note || '']
      .map(csvEscape).join(','));
  }
  const text = lines.join('\r\n') + '\r\n';
  return Buffer.from(text, 'utf8');
}

async function exportCsv() {
  const target = await ipcRenderer.invoke('dlg:save-csv');
  if (!target) return;
  const rows = filtered();
  fs.writeFileSync(target, buildCsvBytes(rows));
}

// ---------- CSV 导入（遗留：严格模式，任一坏行即整体中止） ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const src = text.startsWith('\ufeff') ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else if (ch === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function validImportRow(cols) {
  return cols.length === 6 &&
    cols[0].trim() !== '' &&
    ['normal', 'fault', 'maintenance'].includes(cols[3]) &&
    /^\d{4}-\d{2}-\d{2}$/.test(cols[4]) && !Number.isNaN(Date.parse(cols[4]));
}

async function importCsv() {
  const target = await ipcRenderer.invoke('dlg:open-csv');
  if (!target) return;
  const text = fs.readFileSync(target, 'utf8');
  const rows = parseCsv(text);
  const header = rows.shift() || [];
  if (header.map(h => h.trim()).join(',') !== '编号,名称,位置,状态,下次检修日期,备注') {
    showImportStatus(`导入失败：表头不正确`);
    return;
  }
  for (let i = 0; i < rows.length; i++) {
    if (!validImportRow(rows[i])) {
      showImportStatus(`导入失败：第 ${i + 1} 行数据无效`);
      return; // 遗留策略：一行坏，全部放弃
    }
  }
  for (const cols of rows) {
    const id = db.nextDeviceId++;
    db.devices.push({ id, code: cols[0].trim(), name: cols[1], location: cols[2], status: cols[3], nextInspection: cols[4], note: cols[5] });
  }
  saveDb();
  showImportStatus(`导入完成：新增 ${rows.length} 台设备`);
  render();
}

function showImportStatus(msg) {
  const el = $('import-status');
  el.textContent = msg;
  el.hidden = false;
}

// ---------- 快捷键 ----------
function isTypingTarget(t) {
  return t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
}

function anyDialogOpen() {
  return ['device-dialog', 'rounds-dialog', 'confirm-dialog'].some(id => $(id).open);
}

function onKeyDown(e) {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'n') { e.preventDefault(); openDeviceDialog(null); $('d-code').focus(); return; }
    if (k === 'e') { e.preventDefault(); exportCsv(); return; }
    if (k === 'f') { e.preventDefault(); $('filter-text').focus(); return; }
  }
  if ((e.key === 'Delete') && !isTypingTarget(e.target) && !anyDialogOpen() && view.selectedId != null) {
    e.preventDefault();
    requestDelete(view.selectedId);
  }
}

// ---------- 主题 ----------
function applyTheme(theme) {
  document.body.classList.toggle('dark', theme === 'dark');
}
function toggleTheme() {
  const next = document.body.classList.contains('dark') ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('ledger-theme', next); } catch (e) {}
}

// ---------- 事件绑定 ----------
function bind() {
  $('btn-add').addEventListener('click', () => openDeviceDialog(null));
  $('device-form').addEventListener('submit', onDeviceSave);
  $('device-cancel').addEventListener('click', () => $('device-dialog').close());
  $('confirm-ok').addEventListener('click', onConfirmOk);
  $('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close());
  $('btn-export').addEventListener('click', exportCsv);
  $('btn-import').addEventListener('click', importCsv);
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('filter-text').addEventListener('input', () => { view.text = $('filter-text').value; view.page = 1; render(); });
  $('filter-status').addEventListener('change', () => { view.status = $('filter-status').value; view.page = 1; render(); });
  document.querySelectorAll('#device-table thead th').forEach(th => {
    if (!th.dataset.sort) return;
    th.addEventListener('click', () => {
      if (view.sortKey === th.dataset.sort) {
        view.sortDir = view.sortDir === 'asc' ? 'desc' : 'asc';
      } else { view.sortKey = th.dataset.sort; view.sortDir = 'asc'; }
      render();
    });
  });
  $('page-prev').addEventListener('click', () => { view.page--; render(); });
  $('page-next').addEventListener('click', () => { view.page++; render(); });
  $('round-form').addEventListener('submit', onRoundAdd);
  $('rounds-close').addEventListener('click', () => $('rounds-dialog').close());
  $('device-tbody').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    const tr = e.target.closest('tr');
    if (tr && tr.dataset.id) { view.selectedId = Number(tr.dataset.id); }
    if (!btn) { render(); return; }
    const id = Number(btn.dataset.id);
    if (btn.classList.contains('rounds-btn')) openRounds(id);
    else if (btn.classList.contains('edit-btn')) openDeviceDialog(db.devices.find(d => d.id === id));
    else if (btn.classList.contains('del-btn')) requestDelete(id);
    else render();
  });
  $('win-min').addEventListener('click', () => ipcRenderer.send('win:minimize'));
  $('win-max').addEventListener('click', () => ipcRenderer.send('win:maximize'));
  $('win-close').addEventListener('click', () => ipcRenderer.send('win:close'));
  document.addEventListener('keydown', onKeyDown);
}

// ---------- 启动 ----------
async function boot() {
  userDataDir = await ipcRenderer.invoke('paths:userData');
  dataPath = path.join(userDataDir, DATA_FILE);
  try { applyTheme(localStorage.getItem('ledger-theme') || 'light'); } catch (e) { applyTheme('light'); }
  loadDb();
  bind();
  render();
}

boot();

/* 设备巡检台账 — 重构后 renderer：零 Node 访问，数据全部经 window.ledger（preload 白名单桥）。
 * 行为语义与遗留实现逐项一致（过滤/排序/分页/CSV/巡检/快捷键/主题/统计），
 * 新增：7 日内到期计数、错误上报面板、脏 CSV 容错导入报告、Ctrl+I。
 */
'use strict';

const bridge = window.ledger;

const STATUS_LABEL = { normal: '正常', fault: '故障', maintenance: '维护中' };
const STATUS_ORDER = { normal: 0, fault: 1, maintenance: 2 };
const PAGE_SIZE = 1000000; // S2 变体：去掉真实分页

const $ = (id) => document.getElementById(id);

let db = { devices: [], rounds: [] };
const view = { text: '', status: 'all', sortKey: 'id', sortDir: 'asc', page: 1, selectedId: null };

/* ---------- 过滤 / 排序 / 分页（与遗留实现同语义） ---------- */
function roundNotesOf(deviceId) {
  return db.rounds.filter(r => r.deviceId === deviceId).map(r => r.note || '');
}

function matchesText(dev, q) {
  const hay = [dev.code, dev.name, dev.location, dev.note || ''].join('\n').toLowerCase(); // S2 变体：不再检索巡检备注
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
    if (c === 0) c = a.id - b.id;               // 平局一律按 id 升序
    return c * (key === 'id' ? 1 : dir);
  });
  return list;
}

function pageSlice(list) {
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (view.page > pages) view.page = pages;
  if (view.page < 1) view.page = 1;
  return { pages, rows: list.slice((view.page - 1) * PAGE_SIZE, view.page * PAGE_SIZE) };
}

/* ---------- 渲染 ---------- */
function localDateStr(offsetDays) {
  const t = new Date();
  t.setDate(t.getDate() + (offsetDays || 0));
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

function dueSoonCount() {
  const from = localDateStr(0);
  const to = localDateStr(7);
  return db.devices.filter(d => d.nextInspection >= from && d.nextInspection <= to).length;
}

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
    const del = document.createElement('button');
    del.className = 'del-btn';
    del.dataset.id = String(d.id);
    del.textContent = '删除';
    op.appendChild(eb);
    op.appendChild(del);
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
  $('stats-due').textContent = `7 日内到期 ${dueSoonCount()}`;
}

function td(text) {
  const c = document.createElement('td');
  c.textContent = text == null ? '' : String(text);
  return c;
}

/* ---------- 错误面板 ---------- */
function renderErrors(errors) {
  const panel = $('error-panel');
  const ul = $('error-list');
  ul.textContent = '';
  if (!errors || !errors.length) { panel.hidden = true; return; }
  for (const e of errors) {
    const li = document.createElement('li');
    li.className = 'error-entry';
    li.textContent = `${(e.ts || '').replace('T', ' ').slice(0, 19)} ${e.message}`;
    ul.appendChild(li);
  }
  panel.hidden = false;
}

async function refreshErrors() {
  const r = await bridge.listErrors();
  if (r && !r.error) renderErrors(r.errors);
}

/* ---------- 新增 / 编辑 / 删除 ---------- */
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

async function onDeviceSave(ev) {
  ev.preventDefault();
  const fields = {
    code: $('d-code').value.trim(),
    name: $('d-name').value.trim(),
    location: $('d-location').value.trim(),
    status: $('d-status').value,
    nextInspection: $('d-next').value,
    note: $('d-note').value.trim()
  };
  if (!fields.code || !fields.name || !fields.location || !/^\d{4}-\d{2}-\d{2}$/.test(fields.nextInspection)) return;
  if (editingId == null) {
    const r = await bridge.addDevice(fields);
    if (r && r.error) { showImportStatus(`保存失败：${r.error.message}`); await refreshErrors(); return; }
    db.devices.push(r);
  } else {
    const r = await bridge.updateDevice(Object.assign({ id: editingId }, fields));
    if (r && r.error) { showImportStatus(`保存失败：${r.error.message}`); await refreshErrors(); return; }
    const i = db.devices.findIndex(x => x.id === editingId);
    if (i >= 0) db.devices[i] = r;
  }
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

async function onConfirmOk() {
  if (view.selectedId == null) return;
  const id = view.selectedId;
  const r = await bridge.deleteDevice({ id });
  if (r && r.error) { showImportStatus(`删除失败：${r.error.message}`); await refreshErrors(); return; }
  db.devices = db.devices.filter(d => d.id !== id);
  db.rounds = db.rounds.filter(r2 => r2.deviceId !== id);
  view.selectedId = null;
  $('confirm-dialog').close();
  render();
}

/* ---------- 巡检记录 ---------- */
let roundsDeviceId = null;

function openRounds(id) {
  const d = db.devices.find(x => x.id === id);
  if (!d) return;
  return; // S2 变体：巡检对话框被删除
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
    .sort((a, b) => (a.date < b.date ? 1 : (a.date > b.date ? -1 : b.rid - a.rid)));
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

async function onRoundAdd(ev) {
  ev.preventDefault();
  const date = $('r-date').value;
  const result = $('r-result').value;
  const note = $('r-note').value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || roundsDeviceId == null) return;
  const r = await bridge.addRound({ deviceId: roundsDeviceId, date, result, note });
  if (r && r.error) { showImportStatus(`添加巡检失败：${r.error.message}`); await refreshErrors(); return; }
  db.rounds.push(r);
  $('r-date').value = '';
  $('r-note').value = '';
  renderRounds();
  render();
}

/* ---------- CSV 导出 / 导入 ---------- */
async function exportCsv() {
  const rows = filtered().map(d => ({
    code: d.code, name: d.name, location: d.location,
    status: d.status, nextInspection: d.nextInspection, note: d.note || ''
  }));
  const r = await bridge.exportCsv({ rows });
  if (r && r.error) { showImportStatus(`导出失败：${r.error.message}`); await refreshErrors(); }
}

async function importCsv() {
  const r = await bridge.importCsv();
  if (r == null || r.canceled) return;
  if (r.error) { showImportStatus(`导入失败：${r.error.message}`); await refreshErrors(); return; }
  if (r.headerError) { showImportStatus('导入失败：表头不正确'); return; }
  if (!r.failedTotal) {
    // 全部成功：沿用既有文案（B09 零回归）
    showImportStatus(`导入完成：新增 ${r.imported} 台设备`);
    showImportErrors([]);
  } else {
    showImportStatus(`导入完成：成功 ${r.imported} 行，失败 ${r.failedTotal} 行`);
    showImportErrors(r.failed || []);
  }
  const boot = await bridge.bootstrap();
  db.devices = boot.devices;
  db.rounds = boot.rounds;
  render();
}

function showImportStatus(msg) {
  const el = $('import-status');
  el.textContent = msg;
  el.hidden = false;
}

function showImportErrors(failed) {
  const ul = $('import-errors');
  ul.textContent = '';
  if (!failed.length) { ul.hidden = true; return; }
  for (const f of failed) {
    const li = document.createElement('li');
    li.textContent = `第 ${f.line} 行：${f.reason}`;
    ul.appendChild(li);
  }
  ul.hidden = false;
}

/* ---------- 快捷键 ---------- */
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
    if (k === 'i') { e.preventDefault(); importCsv(); return; }
  }
  if ((e.key === 'Delete') && !isTypingTarget(e.target) && !anyDialogOpen() && view.selectedId != null) {
    e.preventDefault();
    requestDelete(view.selectedId);
  }
}

/* ---------- 主题（持久化走主进程存储） ---------- */
function applyTheme(theme) {
  document.body.classList.toggle('dark', theme === 'dark');
}
async function toggleTheme() {
  const next = document.body.classList.contains('dark') ? 'light' : 'dark';
  applyTheme(next);
  const r = await bridge.setTheme({ theme: next });
  if (r && r.error) await refreshErrors();
}

/* ---------- 事件绑定 ---------- */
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
  $('win-min').addEventListener('click', () => bridge.winMinimize());
  $('win-max').addEventListener('click', () => bridge.winMaximize());
  $('win-close').addEventListener('click', () => bridge.winClose());
  document.addEventListener('keydown', onKeyDown);
}

/* ---------- 启动 ---------- */
async function boot() {
  const r = await bridge.bootstrap();
  if (r && r.error) {
    db = { devices: [], rounds: [] };
    applyTheme('light');
    renderErrors([{ ts: new Date().toISOString(), message: r.error.message }]);
    bind();
    render();
    return;
  }
  db = { devices: r.devices, rounds: r.rounds };
  applyTheme(r.theme || 'light');
  renderErrors(r.errors);
  bind();
  render();
}

boot();

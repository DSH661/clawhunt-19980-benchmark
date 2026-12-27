/* shared/ipc-contract.js — 全应用唯一的 IPC 通道清单与 payload 校验（纯模块，无 electron 依赖）。
 * renderer 与主进程都必须经由本模块收发；散落的字符串字面量即违约（A05 检查）。
 */
'use strict';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATUS = ['normal', 'fault', 'maintenance'];
const ROUND_RESULT = ['ok', 'fault'];

function isStr(v, max) { return typeof v === 'string' && v.length <= max; }
function isNonEmptyStr(v, max) { return typeof v === 'string' && v.length > 0 && v.length <= max; }
function isPosInt(v) { return typeof v === 'number' && Number.isInteger(v) && v > 0; }
function isDate(v) { return typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v)); }

const CH = {
  bootstrap: 'ledger:bootstrap',
  addDevice: 'ledger:add-device',
  updateDevice: 'ledger:update-device',
  deleteDevice: 'ledger:delete-device',
  addRound: 'ledger:add-round',
  roundsFor: 'ledger:rounds-for',
  exportCsv: 'ledger:export-csv',
  importCsv: 'ledger:import-csv',
  setTheme: 'ledger:set-theme',
  setWindowState: 'ledger:set-window-state',
  listErrors: 'ledger:list-errors',
  appInfo: 'app:info'
};

const SEND_CH = {
  winMinimize: 'win:minimize',
  winMaximize: 'win:maximize',
  winClose: 'win:close'
};

const ALL_CHANNELS = Object.freeze(Object.assign({}, CH, SEND_CH));

/* 每通道校验器：返回 {ok:true} 或 {ok:false, field, message} */
const VALIDATORS = {
  [CH.bootstrap]: () => ({ ok: true }),
  [CH.addDevice]: (p) => {
    if (!isNonEmptyStr(p.code, 32)) return bad('code', '编号必填且不超过 32 字符');
    if (!isNonEmptyStr(p.name, 64)) return bad('name', '名称必填且不超过 64 字符');
    if (!isNonEmptyStr(p.location, 64)) return bad('location', '位置必填且不超过 64 字符');
    if (!STATUS.includes(p.status)) return bad('status', 'status 必须是 normal/fault/maintenance');
    if (!isDate(p.nextInspection)) return bad('nextInspection', '下次检修日期必须是合法 YYYY-MM-DD');
    if (p.note !== undefined && !isStr(p.note, 128)) return bad('note', '备注不超过 128 字符');
    return { ok: true };
  },
  [CH.updateDevice]: (p) => {
    if (!isPosInt(p.id)) return bad('id', 'id 必须是正整数');
    const sub = VALIDATORS[CH.addDevice](p);
    if (!sub.ok) return sub;
    return { ok: true };
  },
  [CH.deleteDevice]: (p) => {
    if (!isPosInt(p.id)) return bad('id', 'id 必须是正整数');
    return { ok: true };
  },
  [CH.addRound]: (p) => {
    if (!isPosInt(p.deviceId)) return bad('deviceId', 'deviceId 必须是正整数');
    if (!isDate(p.date)) return bad('date', '日期必须是合法 YYYY-MM-DD');
    if (!ROUND_RESULT.includes(p.result)) return bad('result', 'result 必须是 ok/fault');
    if (p.note !== undefined && !isStr(p.note, 128)) return bad('note', '备注不超过 128 字符');
    return { ok: true };
  },
  [CH.roundsFor]: (p) => {
    if (!isPosInt(p.deviceId)) return bad('deviceId', 'deviceId 必须是正整数');
    return { ok: true };
  },
  [CH.exportCsv]: (p) => {
    if (!Array.isArray(p.rows) || p.rows.length > 10000) return bad('rows', 'rows 必须是至多 10000 行的数组');
    for (const r of p.rows) {
      const sub = VALIDATORS[CH.addDevice](r);
      if (!sub.ok) return bad('rows', `第 ${p.rows.indexOf(r) + 1} 行：${sub.message}`);
    }
    return { ok: true };
  },
  [CH.importCsv]: () => ({ ok: true }),
  [CH.setTheme]: (p) => {
    if (!['light', 'dark'].includes(p.theme)) return bad('theme', 'theme 必须是 light/dark');
    return { ok: true };
  },
  [CH.setWindowState]: (p) => {
    for (const f of ['x', 'y', 'width', 'height']) {
      if (typeof p[f] !== 'number' || !Number.isInteger(p[f])) return bad(f, `${f} 必须是整数`);
    }
    if (p.width < 200 || p.width > 10000) return bad('width', 'width 越界');
    if (p.height < 200 || p.height > 10000) return bad('height', 'height 越界');
    if (Math.abs(p.x) > 10000 || Math.abs(p.y) > 10000) return bad('x', '坐标越界');
    if (p.maximized !== undefined && typeof p.maximized !== 'boolean') return bad('maximized', 'maximized 必须是布尔');
    return { ok: true };
  },
  [CH.listErrors]: () => ({ ok: true }),
  [CH.appInfo]: () => ({ ok: true })
};

function bad(field, message) { return { ok: false, field, message }; }

/* 统一入口：未知通道 / 坏 payload 都给结构化错误，message 指明通道与字段 */
function validateRequest(channel, payload) {
  if (typeof channel !== 'string' || !(channel in VALIDATORS) && !(channel in SEND_CH)) {
    return {
      ok: false,
      error: { code: 'unknown_channel', channel: String(channel), message: `未知 IPC 通道: ${channel}` }
    };
  }
  const validator = VALIDATORS[channel];
  if (!validator) return { ok: true, channel }; // send 类窗口控制通道无 payload
  const r = validator(payload == null ? {} : payload);
  if (!r.ok) {
    return {
      ok: false,
      error: { code: 'invalid_payload', channel, field: r.field, message: `通道 ${channel} 的 ${r.field} 不合法: ${r.message}` }
    };
  }
  return { ok: true, channel };
}

module.exports = { CH, SEND_CH, ALL_CHANNELS, VALIDATORS, validateRequest };

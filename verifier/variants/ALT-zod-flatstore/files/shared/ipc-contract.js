/* ALT shared/ipc-contract.js — zod 支撑的通道契约（与参考解不同的校验实现，同一对外契约）。
 * 导出：CH / SEND_CH / ALL_CHANNELS / VALIDATORS / validateRequest（形状与任务契约一致）。
 */
'use strict';

const { z } = require('zod');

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

const vDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD').refine(
  (v) => !Number.isNaN(Date.parse(v)), '日期不合法');
const vStatus = z.enum(['normal', 'fault', 'maintenance']);
const deviceRow = z.object({
  code: z.string().min(1, '编号必填').max(32),
  name: z.string().min(1, '名称必填').max(64),
  location: z.string().min(1, '位置必填').max(64),
  status: vStatus,
  nextInspection: vDate,
  note: z.string().max(128).optional()
});

const SCHEMAS = new Map([
  [CH.bootstrap, z.object({}).passthrough()],
  [CH.addDevice, deviceRow],
  [CH.updateDevice, deviceRow.extend({ id: z.number().int().positive('id 必须是正整数') })],
  [CH.deleteDevice, z.object({ id: z.number().int().positive('id 必须是正整数') })],
  [CH.addRound, z.object({
    deviceId: z.number().int().positive('deviceId 必须是正整数'),
    date: vDate,
    result: z.enum(['ok', 'fault'], { message: 'result 必须是 ok/fault' }),
    note: z.string().max(128).optional()
  })],
  [CH.roundsFor, z.object({ deviceId: z.number().int().positive('deviceId 必须是正整数') })],
  [CH.exportCsv, z.object({ rows: z.array(deviceRow).max(10000, 'rows 至多 10000 行') })],
  [CH.importCsv, z.object({}).passthrough()],
  [CH.setTheme, z.object({ theme: z.enum(['light', 'dark'], { message: 'theme 必须是 light/dark' }) })],
  [CH.setWindowState, z.object({
    x: z.number().int(), y: z.number().int(),
    width: z.number().int().min(200).max(10000),
    height: z.number().int().min(200).max(10000),
    maximized: z.boolean().optional()
  })],
  [CH.listErrors, z.object({}).passthrough()],
  [CH.appInfo, z.object({}).passthrough()]
]);

const FIELD_HINTS = {
  [CH.exportCsv]: 'rows'
};

function validateWithZod(channel, payload) {
  const schema = SCHEMAS.get(channel);
  if (!schema) return { ok: true };
  const parsed = schema.safeParse(payload == null ? {} : payload);
  if (parsed.success) return { ok: true };
  const issue = parsed.error.issues[0] || {};
  const path = issue.path && issue.path.length ? String(issue.path[0]) : (FIELD_HINTS[channel] || 'payload');
  return { ok: false, field: path, message: issue.message || '字段不合法' };
}

const VALIDATORS = {};
for (const ch of SCHEMAS.keys()) {
  VALIDATORS[ch] = (p) => validateWithZod(ch, p);
}

function validateRequest(channel, payload) {
  if (typeof channel !== 'string' || !SCHEMAS.has(channel)) {
    return {
      ok: false,
      error: { code: 'unknown_channel', channel: String(channel), message: `未知 IPC 通道: ${channel}` }
    };
  }
  const r = validateWithZod(channel, payload);
  if (!r.ok) {
    return {
      ok: false,
      error: {
        code: 'invalid_payload', channel,
        field: r.field,
        message: `通道 ${channel} 的 ${r.field} 不合法: ${r.message}`
      }
    };
  }
  return { ok: true, channel };
}

module.exports = { CH, SEND_CH, ALL_CHANNELS, VALIDATORS, validateRequest };

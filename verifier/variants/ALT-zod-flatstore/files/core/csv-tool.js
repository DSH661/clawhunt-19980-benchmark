/* ALT core/csv-tool.js — 引号段掩码法解析（与参考解的逐字符状态机不同）+ 同字节语义渲染。 */
'use strict';

const HEADERS = ['编号', '名称', '位置', '状态', '下次检修日期', '备注'];
const STATUS = ['normal', 'fault', 'maintenance'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function renderCsv(rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const body = rows.map(d => [d.code, d.name, d.location, d.status, d.nextInspection, d.note || ''].map(esc).join(','));
  return Buffer.from('\ufeff' + [HEADERS.join(',')].concat(body).join('\r\n') + '\r\n', 'utf8');
}

/* 掩码法：先把带引号的段替换成占位符，再做行/列切分，最后还原 */
function parseCsv(text) {
  let src = text.startsWith('\ufeff') ? text.slice(1) : text;
  const vault = [];
  src = src.replace(/"((?:[^"]|"")*)"/g, (_m, inner) => {
    vault.push(inner.replace(/""/g, '"'));
    return '\x00' + (vault.length - 1) + '\x00';
  });
  const rows = src.split(/\r?\n/).filter((line, idx, arr) => !(line === '' && idx === arr.length - 1))
    .map(line => line === '' ? [''] : line.split(',').map(cell => {
      const m = cell.match(/^\x00(\d+)\x00$/);
      return m ? vault[Number(m[1])] : cell;
    }));
  if (rows.length === 1 && rows[0][0] === '') return [];
  return rows;
}

function validateRow(cols) {
  if (cols.length !== 6) return '列数不是 6';
  if (String(cols[0]).trim() === '') return '编号为空';
  if (!STATUS.includes(cols[3])) return '状态不是 normal/fault/maintenance';
  if (!DATE_RE.test(cols[4]) || Number.isNaN(Date.parse(cols[4]))) return '日期不合法';
  return null;
}

function parseImport(text) {
  const rows = parseCsv(text);
  const header = rows.shift() || [];
  if (header.map(h => h.trim()).join(',') !== HEADERS.join(',')) {
    return { headerOk: false, imported: [], failed: [] };
  }
  const imported = [];
  const failed = [];
  rows.forEach((cols, i) => {
    if (cols.length === 1 && String(cols[0]).trim() === '') return;
    const reason = validateRow(cols);
    if (reason) { failed.push({ line: i + 1, reason }); return; }
    imported.push({ code: cols[0].trim(), name: cols[1], location: cols[2], status: cols[3], nextInspection: cols[4], note: cols[5] });
  });
  return { headerOk: true, imported, failed };
}

module.exports = { renderCsv, parseCsv, parseImport };

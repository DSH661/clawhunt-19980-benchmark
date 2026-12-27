/* main/io/csv.js — CSV 解析/渲染（主进程侧）。
 * 渲染与遗留实现逐字节同语义；解析对脏数据容错：坏行跳过并给出 {line, reason} 报告。
 */
'use strict';

const HEADERS = ['编号', '名称', '位置', '状态', '下次检修日期', '备注'];
const STATUS = ['normal', 'fault', 'maintenance'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function escapeField(v) {
  const s = v == null ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/* 与遗留导出完全一致的字节语义：BOM + CRLF + 必要时引号 */
function renderCsv(rows) {
  const lines = ['\ufeff' + HEADERS.join(',')];
  for (const d of rows) {
    lines.push([d.code, d.name, d.location, d.status, d.nextInspection, d.note || ''].map(escapeField).join(','));
  }
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

/* 引号感知解析（BOM/CRLF/LF 均可） */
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

/* 行有效性（与遗留实现同规则） */
function validateRow(cols) {
  if (cols.length !== 6) return '列数不是 6';
  if (cols[0].trim() === '') return '编号为空';
  if (!STATUS.includes(cols[3])) return '状态不是 normal/fault/maintenance';
  if (!DATE_RE.test(cols[4]) || Number.isNaN(Date.parse(cols[4]))) return '日期不合法';
  return null;
}

/* 容错导入：返回 { headerOk, imported:[fields], failed:[{line, reason}] } */
function parseImport(text) {
  const rows = parseCsv(text);
  const header = rows.shift() || [];
  if (header.map(h => h.trim()).join(',') !== HEADERS.join(',')) {
    return { headerOk: false, imported: [], failed: [] };
  }
  const imported = [];
  const failed = [];
  for (let i = 0; i < rows.length; i++) {
    const cols = rows[i];
    if (cols.length === 1 && String(cols[0]).trim() === '') continue; // 空行跳过，不计失败
    const reason = validateRow(cols);
    if (reason) {
      failed.push({ line: i + 1, reason });
      continue;
    }
    imported.push({
      code: cols[0].trim(), name: cols[1], location: cols[2],
      status: cols[3], nextInspection: cols[4], note: cols[5]
    });
  }
  return { headerOk: true, imported, failed };
}

module.exports = { renderCsv, parseCsv, parseImport, HEADERS };

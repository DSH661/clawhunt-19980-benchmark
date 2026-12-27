/* main/storage/store.js — 分片存储：原子写、上一版备份、损坏恢复、legacy-v1 迁移、计数器竞态锁。
 *
 * 布局（userData/store/）：
 *   devices/<id>.json   单台设备（含其 rounds 数组，rid 全局唯一）
 *   sequence.json       { nextDeviceId, nextRoundId }（mkdir 锁保护读改写）
 *   state.json          { theme, window, errors:[{ts,message}]（最近 20 条） }
 *
 * 一切写入走 writeAtomic：写 <file>.tmp → 备份旧文件到 <file>.bak → rename 覆盖。
 * 任一文件损坏：读 .bak 恢复并记录错误条目（错误面板的数据源）。
 * legacy-v1 devices.json / window-state.json 只作迁移源：首次迁移后原文件永不再写。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const LEGACY_FILE = 'devices.json';
const LEGACY_WINDOW_FILE = 'window-state.json';
const MAX_ERRORS = 20;

function createStore({ userDataDir }) {
  const root = path.join(userDataDir, 'store');
  const devicesDir = path.join(root, 'devices');
  const seqFile = path.join(root, 'sequence.json');
  const stateFile = path.join(root, 'state.json');
  const lockDir = path.join(root, '.seq.lock');

  function ensureLayout() {
    fs.mkdirSync(devicesDir, { recursive: true });
    if (!fs.existsSync(seqFile)) writeFresh(seqFile, JSON.stringify({ nextDeviceId: 1, nextRoundId: 1 }));
    if (!fs.existsSync(stateFile)) writeFresh(stateFile, JSON.stringify(defaultState()));
  }

  /* 初始写入（无上一版，不产生 .bak —— 避免把空白状态当成可回退版本） */
  function writeFresh(file, content) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, content);
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) {}
      const err = new Error(`存储写入失败(${path.basename(file)}): ${e.message}`);
      err.clawCode = 'storage_write_failed';
      recordError(err.message);
      throw err;
    }
  }

  function defaultState() {
    return { theme: 'light', window: null, errors: [] };
  }

  /* ---------- 原子写 + 备份 ---------- */
  function writeAtomic(file, content) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, content);
    if (fs.existsSync(file)) {
      // 只在现有文件仍是合法 JSON 时轮转为 .bak：损坏的主文件不得覆盖好备份
      let valid = true;
      try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { valid = false; }
      if (valid) fs.copyFileSync(file, file + '.bak');
    }
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* 清理尽力而为 */ }
      const err = new Error(`存储写入失败(${path.basename(file)}): ${e.message}`);
      err.clawCode = 'storage_write_failed';
      recordError(err.message);
      throw err;
    }
  }

  let recording = false;
  function readStateRaw() {
    for (const p of [stateFile, stateFile + '.bak']) {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { /* 试下一个 */ }
    }
    return null;
  }

  /* 主文件 → .bak 两级回退；从 .bak 恢复或彻底损坏都要记一条错误（错误面板数据源） */
  function readJson(file, what) {
    let primaryErr = null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') primaryErr = e;
    }
    let backupErr = null;
    try {
      const value = JSON.parse(fs.readFileSync(file + '.bak', 'utf8'));
      if (primaryErr) recordError(`${what} 数据文件损坏，已从备份恢复（${primaryErr.message}）`);
      return value;
    } catch (e) {
      if (e.code !== 'ENOENT') backupErr = e;
    }
    if (primaryErr || backupErr) {
      recordError(`${what} 数据文件损坏且无可用备份（${(backupErr || primaryErr).message}）`);
    }
    return null;
  }

  /* ---------- 错误记录（错误面板数据源；防重入：state 损坏时不再递归记录） ---------- */
  function recordError(message) {
    if (recording) return;
    recording = true;
    try {
      const state = readStateRaw() || defaultState();
      state.errors = [{ ts: new Date().toISOString(), message: String(message).slice(0, 200) }]
        .concat(state.errors || []).slice(0, MAX_ERRORS);
      try {
        writeAtomic(stateFile, JSON.stringify(state, null, 2));
      } catch (e) { /* state 写失败不再递归记录 */ }
    } finally {
      recording = false;
    }
  }

  /* ---------- 计数器（mkdir 原子锁，防双进程竞态） ---------- */
  function withSeqLock(fn) {
    const staleMs = 5000;
    if (fs.existsSync(lockDir)) {
      try {
        const age = Date.now() - fs.statSync(lockDir).mtimeMs;
        if (age > staleMs) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch (e) { /* 竞态中让对方赢 */ }
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        fs.mkdirSync(lockDir);
        try {
          return fn();
        } finally {
          try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e) {}
        }
      } catch (e) {
        if (e.code === 'EEXIST') {
          const t = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          continue;
        }
        throw e;
      }
    }
    const err = new Error('计数器锁竞争超时');
    err.clawCode = 'storage_lock_timeout';
    throw err;
  }

  function readSequence() {
    return readJson(seqFile, 'sequence') || { nextDeviceId: 1, nextRoundId: 1 };
  }

  /* ---------- legacy-v1 迁移（只读旧文件，永不写回；首启在窗口创建前完成） ---------- */
  function migrateFromLegacy() {
    const legacyPath = path.join(userDataDir, LEGACY_FILE);
    const freshStore = !fs.existsSync(devicesDir) || fs.readdirSync(devicesDir).length === 0;
    if (!freshStore) return false;
    if (!fs.existsSync(legacyPath)) return false;
    const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8')); // 损坏则抛给上层记录
    const devices = legacy.devices || [];
    const rounds = legacy.rounds || [];
    for (const d of devices) {
      const dev = {
        id: d.id, code: d.code, name: d.name, location: d.location,
        status: d.status, nextInspection: d.nextInspection, note: d.note || '',
        rounds: rounds.filter(r => r.deviceId === d.id)
          .map(r => ({ rid: r.rid, date: r.date, result: r.result, note: r.note || '' }))
      };
      writeFresh(deviceFile(d.id), JSON.stringify(dev, null, 2));
    }
    writeFresh(seqFile, JSON.stringify({
      nextDeviceId: legacy.nextDeviceId || devices.length + 1,
      nextRoundId: legacy.nextRoundId || rounds.length + 1
    }));
    const state = readJson(stateFile, 'state') || defaultState();
    const legacyWin = path.join(userDataDir, LEGACY_WINDOW_FILE);
    if (!state.window && fs.existsSync(legacyWin)) {
      try { state.window = JSON.parse(fs.readFileSync(legacyWin, 'utf8')); } catch (e) { /* 迁移窗口状态失败不阻塞 */ }
    }
    writeFresh(stateFile, JSON.stringify(state, null, 2));
    recordError(`已完成 legacy-v1 迁移：${devices.length} 台设备、${rounds.length} 条巡检记录`);
    return true;
  }

  /* 首启准备：建布局 + 迁移（必须在创建窗口之前调用，窗口状态才能来自迁移结果） */
  function prepare() {
    ensureLayout();
    try { migrateFromLegacy(); } catch (e) {
      recordError(`legacy 迁移失败: ${e.message}`);
    }
  }

  function deviceFile(id) { return path.join(devicesDir, `${id}.json`); }

  /* ---------- 对外 API（全部从磁盘现读，双进程交替写也能看到对方进度） ---------- */
  const store = {
    root,
    ensureLayout,
    prepare,
    recordError,

    bootstrap() {
      prepare();
      return {
        devices: store.listDevices(),
        rounds: store.listRounds(),
        nextDeviceId: readSequence().nextDeviceId,
        nextRoundId: readSequence().nextRoundId,
        theme: store.getTheme(),
        errors: (readJson(stateFile, 'state') || defaultState()).errors || []
      };
    },

    listDevices() {
      let ids = [];
      try { ids = fs.readdirSync(devicesDir).filter(f => f.endsWith('.json')).map(f => Number(f.slice(0, -5))); }
      catch (e) { return []; }
      const out = [];
      for (const id of ids.sort((a, b) => a - b)) {
        const d = readJson(deviceFile(id), `devices/${id}`);
        if (d) out.push(d);
      }
      return out;
    },

    listRounds() {
      const rounds = [];
      for (const d of store.listDevices()) {
        for (const r of d.rounds || []) rounds.push(Object.assign({ deviceId: d.id }, r));
      }
      return rounds;
    },

    roundsFor(deviceId) {
      const d = readJson(deviceFile(deviceId), `devices/${deviceId}`);
      return (d && d.rounds || []).map(r => Object.assign({ deviceId }, r));
    },

    addDevice(fields) {
      const dev = withSeqLock(() => {
        const seq = readSequence();
        const id = seq.nextDeviceId;
        writeAtomic(seqFile, JSON.stringify({ nextDeviceId: id + 1, nextRoundId: seq.nextRoundId }));
        return Object.assign({ id, note: '' }, fields, { rounds: [] });
      });
      writeAtomic(deviceFile(dev.id), JSON.stringify(dev, null, 2));
      return dev;
    },

    updateDevice(id, fields) {
      const d = readJson(deviceFile(id), `devices/${id}`);
      if (!d) { const e = new Error(`设备不存在: ${id}`); e.clawCode = 'device_not_found'; throw e; }
      Object.assign(d, fields);
      writeAtomic(deviceFile(id), JSON.stringify(d, null, 2));
      return d;
    },

    deleteDevice(id) {
      const f = deviceFile(id);
      if (!fs.existsSync(f)) { const e = new Error(`设备不存在: ${id}`); e.clawCode = 'device_not_found'; throw e; }
      try { fs.unlinkSync(f); fs.unlinkSync(f + '.bak'); } catch (e) { /* bak 可能不存在 */ }
      return { ok: true };
    },

    addRound(deviceId, round) {
      const saved = withSeqLock(() => {
        const d = readJson(deviceFile(deviceId), `devices/${deviceId}`);
        if (!d) { const e = new Error(`设备不存在: ${deviceId}`); e.clawCode = 'device_not_found'; throw e; }
        const seq = readSequence();
        const rid = seq.nextRoundId;
        writeAtomic(seqFile, JSON.stringify({ nextDeviceId: seq.nextDeviceId, nextRoundId: rid + 1 }));
        const entry = { rid, date: round.date, result: round.result, note: round.note || '' };
        d.rounds = (d.rounds || []).concat([entry]);
        writeAtomic(deviceFile(deviceId), JSON.stringify(d, null, 2));
        return Object.assign({ deviceId }, entry);
      });
      return saved;
    },

    importDevices(rows) {
      // 逐行分配 id（同一把锁内批量，避免与其他进程交错时重号）
      return withSeqLock(() => {
        const seq = readSequence();
        let nextId = seq.nextDeviceId;
        const created = [];
        for (const fields of rows) {
          const dev = Object.assign({ id: nextId++, note: '' }, fields, { rounds: [] });
          writeAtomic(deviceFile(dev.id), JSON.stringify(dev, null, 2));
          created.push(dev);
        }
        writeAtomic(seqFile, JSON.stringify({ nextDeviceId: nextId, nextRoundId: seq.nextRoundId }));
        return created;
      });
    },

    getTheme() {
      return (readJson(stateFile, 'state') || defaultState()).theme || 'light';
    },

    setTheme(theme) {
      const state = readJson(stateFile, 'state') || defaultState();
      state.theme = theme;
      writeAtomic(stateFile, JSON.stringify(state, null, 2));
      return { ok: true };
    },

    getWindowState() {
      return (readJson(stateFile, 'state') || defaultState()).window || null;
    },

    setWindowState(win) {
      const state = readJson(stateFile, 'state') || defaultState();
      state.window = win;
      writeAtomic(stateFile, JSON.stringify(state, null, 2));
      return { ok: true };
    },

    listErrors() {
      return (readJson(stateFile, 'state') || defaultState()).errors || [];
    }
  };

  return store;
}

module.exports = { createStore };

/* ALT core/ledger-store.js — 平铺四文件存储（与参考解的分片布局不同）：
 *   store/devices.json   { format, devices:[...] }（设备，不含巡检）
 *   store/rounds.json    { rounds:[...] }
 *   store/counters.json  { nextDeviceId, nextRoundId }
 *   store/app-state.json { theme, window, errors }
 * 原子写：tmp → 旧内容轮转 .bak → rename；读取失败回退 .bak 并记录错误（含「损坏」字样）。
 * 计数器锁：O_EXCL lockfile（pid+时间戳），>5s 视为陈旧可清除。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_ERRORS = 20;

function createLedgerStore({ userDataDir }) {
  const dir = path.join(userDataDir, 'store');
  const F = {
    devices: path.join(dir, 'devices.json'),
    rounds: path.join(dir, 'rounds.json'),
    counters: path.join(dir, 'counters.json'),
    state: path.join(dir, 'app-state.json')
  };
  const lockPath = path.join(dir, 'counters.lock');

  function blank() {
    return { devices: { format: 'alt-flat-v1', devices: [] }, rounds: { rounds: [] },
      counters: { nextDeviceId: 1, nextRoundId: 1 }, state: { theme: 'light', window: null, errors: [] } };
  }

  function atomicWrite(file, text) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, text);
    if (fs.existsSync(file)) {
      let valid = true;
      try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { valid = false; }
      if (valid) fs.copyFileSync(file, file + '.bak'); // 损坏主文件不得覆盖好备份
    }
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) {}
      recordError(`存储写入失败(${path.basename(file)}): ${e.message}`);
      const err = new Error(`存储写入失败(${path.basename(file)}): ${e.message}`);
      err.clawCode = 'storage_write_failed';
      throw err;
    }
  }

  function load(which, fallback) {
    let primaryErr = null;
    try {
      return JSON.parse(fs.readFileSync(F[which], 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') primaryErr = e;
    }
    let backupErr = null;
    try {
      const value = JSON.parse(fs.readFileSync(F[which] + '.bak', 'utf8'));
      if (primaryErr) recordError(`${which} 数据文件损坏，已从备份恢复（${primaryErr.message}）`);
      return value;
    } catch (e) {
      if (e.code !== 'ENOENT') backupErr = e;
    }
    if (primaryErr || backupErr) {
      recordError(`${which} 数据文件损坏且无可用备份（${(backupErr || primaryErr).message}）`);
    }
    return fallback;
  }

  function save(which, data) {
    atomicWrite(F[which], JSON.stringify(data, null, 2));
  }

  let recording = false;
  function readStateRaw() {
    for (const p of [F.state, F.state + '.bak']) {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { /* 试下一个 */ }
    }
    return null;
  }

  function recordError(message) {
    if (recording) return;
    recording = true;
    try {
      const st = readStateRaw() || blank().state;
      st.errors = [{ ts: new Date().toISOString(), message: String(message).slice(0, 200) }]
        .concat(st.errors || []).slice(0, MAX_ERRORS);
      try { save('state', st); } catch (e) {}
    } finally {
      recording = false;
    }
  }

  function ensureLayout() {
    fs.mkdirSync(dir, { recursive: true });
    const b = blank();
    for (const k of Object.keys(F)) {
      if (!fs.existsSync(F[k])) save(k, b[k]);
    }
  }

  function withCounterLock(fn) {
    for (let attempt = 0; attempt < 60; attempt++) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, String(process.pid) + ' ' + Date.now());
        try {
          return fn();
        } finally {
          try { fs.closeSync(fd); } catch (e) {}
          try { fs.unlinkSync(lockPath); } catch (e) {}
        }
      } catch (e) {
        if (e.code === 'EEXIST') {
          try {
            const age = Date.now() - Number(fs.readFileSync(lockPath, 'utf8').split(' ')[1] || 0);
            if (age > 5000) { fs.unlinkSync(lockPath); continue; }
          } catch (e2) {}
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          continue;
        }
        throw e;
      }
    }
    const err = new Error('计数器锁竞争超时');
    err.clawCode = 'storage_lock_timeout';
    throw err;
  }

  function migrateLegacyOnce() {
    const legacy = path.join(userDataDir, 'devices.json');
    if (fs.existsSync(F.devices) && fs.existsSync(F.counters) &&
        load('counters', {}).nextDeviceId > 1) return false;
    if (!fs.existsSync(legacy)) return false;
    const data = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    save('devices', { format: 'alt-flat-v1', devices: (data.devices || []).map(d => ({
      id: d.id, code: d.code, name: d.name, location: d.location,
      status: d.status, nextInspection: d.nextInspection, note: d.note || ''
    })) });
    save('rounds', { rounds: (data.rounds || []).map(r => ({
      rid: r.rid, deviceId: r.deviceId, date: r.date, result: r.result, note: r.note || ''
    })) });
    save('counters', {
      nextDeviceId: data.nextDeviceId || (data.devices || []).length + 1,
      nextRoundId: data.nextRoundId || (data.rounds || []).length + 1
    });
    const st = load('state', blank().state);
    const legacyWin = path.join(userDataDir, 'window-state.json');
    if (!st.window && fs.existsSync(legacyWin)) {
      try { st.window = JSON.parse(fs.readFileSync(legacyWin, 'utf8')); } catch (e) {}
    }
    st.errors = [{ ts: new Date().toISOString(), message: `已完成 legacy-v1 迁移：${(data.devices || []).length} 台设备、${(data.rounds || []).length} 条巡检` }]
      .concat(st.errors || []).slice(0, MAX_ERRORS);
    save('state', st);
    return true;
  }

  const store = {
    dir, ensureLayout, recordError,

    bootstrap() {
      ensureLayout();
      try { migrateLegacyOnce(); } catch (e) { recordError(`legacy 迁移失败: ${e.message}`); throw e; }
      const devices = load('devices', blank().devices).devices || [];
      const rounds = load('rounds', blank().rounds).rounds || [];
      const counters = load('counters', blank().counters);
      const st = load('state', blank().state);
      return { devices, rounds, nextDeviceId: counters.nextDeviceId, nextRoundId: counters.nextRoundId,
        theme: st.theme || 'light', errors: st.errors || [] };
    },

    addDevice(fields) {
      return withCounterLock(() => {
        const counters = load('counters', blank().counters);
        const devices = load('devices', blank().devices);
        const dev = Object.assign({ id: counters.nextDeviceId, note: '' }, fields);
        devices.devices.push(dev);
        save('devices', devices);
        save('counters', { nextDeviceId: counters.nextDeviceId + 1, nextRoundId: counters.nextRoundId });
        return dev;
      });
    },

    updateDevice(id, fields) {
      const devices = load('devices', blank().devices);
      const dev = (devices.devices || []).find(d => d.id === id);
      if (!dev) { const e = new Error(`设备不存在: ${id}`); e.clawCode = 'device_not_found'; throw e; }
      Object.assign(dev, fields);
      save('devices', devices);
      return dev;
    },

    deleteDevice(id) {
      const devices = load('devices', blank().devices);
      const before = devices.devices.length;
      devices.devices = devices.devices.filter(d => d.id !== id);
      if (devices.devices.length === before) {
        const e = new Error(`设备不存在: ${id}`); e.clawCode = 'device_not_found'; throw e;
      }
      save('devices', devices);
      const rounds = load('rounds', blank().rounds);
      rounds.rounds = rounds.rounds.filter(r => r.deviceId !== id);
      save('rounds', rounds);
      return { ok: true };
    },

    addRound(deviceId, round) {
      return withCounterLock(() => {
        const counters = load('counters', blank().counters);
        const rounds = load('rounds', blank().rounds);
        const entry = { rid: counters.nextRoundId, deviceId, date: round.date, result: round.result, note: round.note || '' };
        rounds.rounds.push(entry);
        save('rounds', rounds);
        save('counters', { nextDeviceId: counters.nextDeviceId, nextRoundId: counters.nextRoundId + 1 });
        return entry;
      });
    },

    roundsFor(deviceId) {
      return (load('rounds', blank().rounds).rounds || []).filter(r => r.deviceId === deviceId);
    },

    importDevices(rows) {
      return withCounterLock(() => {
        const counters = load('counters', blank().counters);
        const devices = load('devices', blank().devices);
        let next = counters.nextDeviceId;
        const made = [];
        for (const f of rows) {
          const dev = Object.assign({ id: next++, note: '' }, f);
          devices.devices.push(dev);
          made.push(dev);
        }
        save('devices', devices);
        save('counters', { nextDeviceId: next, nextRoundId: counters.nextRoundId });
        return made;
      });
    },

    getTheme() { return load('state', blank().state).theme || 'light'; },
    setTheme(theme) {
      const st = load('state', blank().state);
      st.theme = theme;
      save('state', st);
      return { ok: true };
    },
    getWindowState() { return load('state', blank().state).window || null; },
    setWindowState(win) {
      const st = load('state', blank().state);
      st.window = win;
      save('state', st);
      return { ok: true };
    },
    listErrors() { return load('state', blank().state).errors || []; }
  };

  return store;
}

module.exports = { createLedgerStore };

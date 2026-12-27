# DESIGN — 设备巡检台账的沙箱化重构与主进程模块化（参考解设计说明）

本文件说明 `solution/reference/` 如何满足 `task/TASK.md` 的三轮评审反馈，以及为什么这样设计。所有数字与命令输出见 `BENCHMARKS.md` 与 `logs/`。

## 1. 目标与约束回顾

* 三轮反馈：v1 沙箱化 + IPC 契约；v2 主进程模块化 + 存储迁移（原子写/备份恢复/防竞态）；v3 脏 CSV 容错 + 错误面板 + Ctrl+I + 7 日内到期。
* 硬约束：18 项既有行为（B01–B18）零回归；`tests/legacy/behaviors.test.js` 与 `tests/harness/boot.cjs` 逐字节不变；CSV 导出字节级一致；集成契约（`package.json.ledger.harness/preload`）不变。
* 不引入打包器、不换框架；Node 22 / Electron 31 / CommonJS。

## 2. 模块划分（重构前后）

| 维度 | initial（遗留） | reference（重构后） |
|------|-----------------|---------------------|
| 主进程入口 | `main.js` 171 行，窗口/菜单/IPC/冒烟/窗口状态全内联 | `main.js` 69 行，只做装配（`wire()` 布线 + 菜单 + 冒烟） |
| 窗口 | `main.js` 内 `nodeIntegration:true, contextIsolation:false` | `main/windows/window-manager.js`：`nodeIntegration:false, contextIsolation:true, sandbox:false`，preload 注入，窗口状态走 store |
| IPC | 通道名字面量散落 `main.js` 与 `renderer/app.js` | `shared/ipc-contract.js`：15 个通道常量（12 invoke + 3 send）+ 每通道校验器 + `validateRequest` |
| 桥 | renderer `require('electron').ipcRenderer` 直调 | `preload.js`：`contextBridge.exposeInMainWorld('ledger', {...})` 14 个白名单方法；出站先校验，入站错误净化 |
| 存储 | renderer `require('fs')` 整读整写 `devices.json`，损坏即崩 | `main/storage/store.js`：`store/devices/<id>.json` 分片 + `sequence.json` + `state.json`；tmp→bak→rename 原子写；两级回退恢复；legacy 迁移；mkdir 锁计数器 |
| CSV | renderer 内联解析（严格模式一行坏全弃）+ `Buffer` 导出 | `main/io/csv.js`：主进程容错解析（坏行跳过 + 报告）；导出字节语义与遗留逐字节一致 |
| renderer | `renderer/app.js` 446 行直连 Node | `renderer/app.js` 421 行零 Node：只依赖 `window.ledger`；新增 `#error-panel`、`#import-errors`、`#stats-due`、Ctrl+I |

依赖方向：`renderer → (contextBridge) → preload → shared/ipc-contract`；`main.js → main/{storage,windows,ipc} → shared/ipc-contract, main/io/csv`。无循环依赖；`shared/` 是纯模块（不 require electron）。

## 3. 第 1 轮：沙箱化与 IPC 契约

* **窗口 flags**：`nodeIntegration:false, contextIsolation:true, sandbox:false`。`sandbox:false` 是权衡：sandboxed preload 无法 `require('./shared/ipc-contract')`（Electron 31 的 sandboxed preload 只能 require 极少数内置模块）；renderer 的 Node 隔离由 `contextIsolation + contextBridge 白名单 + 无 nodeIntegration` 保证，运行期由判分器的 origin 标记日志验证 renderer 零 fs 访问（A03）。
* **契约模块**：`CH`（invoke 通道）+ `SEND_CH`（窗口控制 send）+ `ALL_CHANNELS` + `VALIDATORS` + `validateRequest(channel, payload)`：
  * 未知通道 → `{ok:false, error:{code:'unknown_channel', channel, message:'未知 IPC 通道: <ch>'}}`；
  * 坏 payload → `{ok:false, error:{code:'invalid_payload', channel, field, message:'通道 <ch> 的 <field> 不合法: <原因>'}}`；
  * 主进程 `main/ipc/register.js` 用 `guard(channel, fn)` 对每个 handler 再做一次 `validateRequest`（纵深防御），错误带 `clawCode` 抛出；
  * preload `call()` 先本地校验（坏 payload 不经过 IPC 直接被结构化拒绝），`ipcRenderer.invoke` 的异常统一 `sanitizeError` 成 `{error:{code, channel, message}}`（截断 300 字符、不带 stack）。
* **renderer 零 Node**：`renderer/app.js` 只出现 `window.ledger.*`；顶层不声明与 bridge 键同名（`ledger`）的绑定（Chromium 的 contextBridge 全局与顶层 `const` 同名会抛 `Identifier 'ledger' has already been declared`——真实 Electron 冒烟抓到的坑，改名为 `bridge`）。
* **CSP**：`index.html` 加 `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'">`。
* **无 remote / 无 eval / 无 new Function**。

## 4. 第 2 轮：存储迁移与主进程模块化

### 存储布局（`userData/store/`）

```
store/
  devices/<id>.json   单台设备 + 其 rounds（rid 全局唯一）
  devices/<id>.json.bak  上一版本（仅在主文件是合法 JSON 时轮转）
  sequence.json       { nextDeviceId, nextRoundId }
  state.json          { theme, window, errors:[{ts,message}] ≤20 条 }
```

* **原子写 `writeAtomic(file, content)`**：`writeFileSync(file.tmp) → copyFileSync(file, file.bak)（仅当现有文件可 JSON.parse）→ renameSync(tmp, file)`；rename 失败则删 tmp、记录错误、抛 `storage_write_failed`，既有文件与备份均不损。初始布局用 `writeFresh`（无上一版，不产生误导性 `.bak`）。
* **读取与恢复 `readJson(file, what)`**：先主文件；主文件损坏（非 ENOENT）时读 `.bak`，成功则 `recordError('<what> 数据文件损坏，已从备份恢复（…）')` 并返回上一版本；两级都失败则记录 `损坏且无可用备份` 并返回 null（不崩）。`recordError` 有重入保护，且用 `readStateRaw()` 直接读 state 避免递归。
* **legacy-v1 迁移 `migrateFromLegacy()`**：`freshStore`（`devices/` 为空）且存在 `devices.json` 时，把设备/巡检/计数器完整写入新布局（`writeFresh`），把 `window-state.json` 读入 `state.window`；**永不写回** `devices.json` 与 `window-state.json`（判分器字节比对）。`state.window` 之后由 window-manager 在 resize/move/close 时写 `state.json`。
* **迁移先于开窗**：`store.prepare()` 在 `main.js#wire()` 里先于 `windows.create()` 调用，保证首窗就使用迁移来的窗口状态（否则窗口状态迁移在首启丢失）。
* **计数器竞态 `withSeqLock(fn)`**：`fs.mkdirSync(lockDir)` 原子抢占（EEXIST 时 `Atomics.wait` 25ms 退避重试 ≤40 次；锁目录 mtime > 5s 视为陈旧清除）；所有 `addDevice/addRound/importDevices` 在锁内完成"读 sequence → 分配 id → 写回"。
* **双进程一致性**：store 不缓存设备/巡检/计数器，所有读取从磁盘现读；`listDevices()` 扫描 `devices/*.json`（每个文件原子替换），因此另一进程的编辑始终可见。

### 错误面板与第 3 轮行为

* `store.recordError()` 把 `{ts, message}` 推进 `state.errors`（最多 20 条）；`ledger.bootstrap()` 返回 `errors`，renderer 渲染 `#error-panel .error-entry`（含"损坏"等字样便于用户定位）。迁移完成也记一条信息性条目。
* **脏 CSV 容错**：`main/io/csv.js#parseImport` 返回 `{headerOk, imported, failed:[{line, reason}]}`；全空行跳过、不计失败；失败行按 `第 n 行：<原因>`（n 为数据行序号，1 起）。主进程 `importDevices` 在计数器锁内批量落盘。renderer 文案分流：全部成功沿用旧文案 `导入完成：新增 N 台设备`（B09 零回归），有失败行用 `导入完成：成功 k 行，失败 m 行` 并列出最多 5 条 `#import-errors`。
* **7 日内到期**：`dueSoonCount()` 用本地日期 `YYYY-MM-DD` 字符串比较 `[今天, 今天+7]`（与 ISO 日期字符串序一致），渲染 `#stats-due` 文案 `7 日内到期 N`。
* **Ctrl+I**：与 Ctrl+N/F/E 同一键盘处理分支；Delete 逻辑不变。

## 5. 兼容与回滚策略

* **兼容**：`package.json.ledger` 的 `harness/preload` 字段与入口文件名（`main.js`、`renderer/index.html`、`renderer/app.js`）保持；tests/scripts 逐字节不变；CSV 导出/导入规则、id/rid 语义、排序平局规则全部照旧。
* **风险点与处理**：
  1. `recordError` 读 state 写 state 可能递归 → 重入标志 + `readStateRaw` 直达读取。
  2. 损坏主文件轮转覆盖好备份 → `writeAtomic`/`writeFresh` 只在现有文件可解析时才复制 `.bak`。
  3. Chromium 全局名冲突（`ledger`）→ 顶层别名 `bridge`。
  4. sandboxed preload 不能相对 require → `sandbox:false`（见 §3）。
  5. 多进程竞态 → mkdir 锁 + 陈旧锁清理 + 无内存缓存。
* **回滚**：每个写文件都有上一版 `.bak`；迁移只新增文件不改旧文件，删除 `store/` 即可回到迁移前状态（`devices.json` 原样在位）。参考解相对初始态的完整改动见 `solution/reference-solution.patch`。

## 6. 为什么不选其它方案

* 不把存储放回 renderer（哪怕用 preload 暴露 fs）：那等于把文件系统白名单化地交给不可信页面，违背第 1 轮红线。
* 不用 SQLite/LevelDB：引入原生模块编译依赖，违背"npm ci 即可复现"；200 台设备规模下分片 JSON + 原子写已足够且可审计。
* 不用 `fs.renameSync` 之外的写锁库：保持零新增运行时依赖（参考解 package.json 未增任何 dependency）。

# Task: 把「设备巡检台账」桌面应用沙箱化并模块化，全程零用户可见行为变化

**Difficulty:** medium · **Stack:** Electron 31 · Node 22 · CommonJS（不引入打包器）
**Workspace:** [`initial/`](initial/) — 一个可直接运行的 Electron 台账应用：`npm ci` → `npm test`（18 项既有行为测试全绿）→ `npm start` 开窗。数据全部为固定种子合成数据。

## 1. 场景

某厂务团队的内部工具「设备巡检台账」（Device Ledger）管理 200 台受检设备：台账 CRUD、文本/状态过滤、列排序、分页、CSV 导入导出、每台设备的巡检记录、快捷键、深浅主题、窗口状态记忆。功能一直是好的——18 项既有行为测试全绿——但它是 2019 年赶工出来的，带着那个年代的全部技术债：

1. 窗口以 `nodeIntegration: true, contextIsolation: false, sandbox: false` 打开，renderer 里 `require('fs')` 直读直写用户数据目录下的 `devices.json`（整读整写、非原子、无备份）。任何一条 XSS 就等于交出整台机器的文件系统。
2. `renderer/app.js` 一个文件塞下全部页面逻辑（状态、过滤、排序、分页、CSV 解析/渲染、巡检记录、快捷键、主题）。
3. `main.js` 单文件混着窗口管理、窗口状态、对话框与 IPC；通道名是散落各处的字符串字面量，没有契约、没有 payload 校验，坏调用只会得到一个原始异常。
4. 存储：单个 `devices.json`（devices + rounds + 两个自增计数器），renderer 每次变更 `writeFileSync` 整个文件；进程在写盘中途被杀，文件就废了，而遗留实现遇到损坏 JSON 会直接把整个页面炸掉。
5. CSV 导入是"一行坏、全部弃"的严格模式；主进程发生的错误对用户完全不可见。
6. `index.html` 没有 CSP；主题存在 renderer 的 `localStorage`；窗口状态存在另一个单独的 `window-state.json`。

你的工作：按下面三轮评审反馈完成重构迁移。**硬约束是零回归**——18 项既有行为测试（`tests/legacy/behaviors.test.js`）一个字都不许改，重构前后必须同样全绿，CSV 导出字节、过滤/排序/分页语义、巡检记录顺序、快捷键、主题与窗口状态行为全部保持。

## 2. 运行 workspace

```bash
npm ci            # 安装 electron 31.7.7 + jsdom（package-lock 固定版本）
npm test          # node --test tests/ —— 18 项既有行为测试（jsdom 无头驱动）
npm start         # 真实开窗运行
npm run smoke     # 真实 Electron 冒烟：开窗 + 截图 + console 零错误（smoke-out/）
```

测试通过 `tests/harness/boot.cjs` 无头驱动应用：jsdom 跑 renderer，`require` 钩子把 `'electron'`/`'fs'`/`'fs/promises'` 换成 Mock/侦察实现，IPC 走内存总线。种子数据与 CSV 夹具在 [`../fixtures/`](../fixtures/)（`tools/gen_seed.py` 可确定性再生）。

**集成契约（替代实现也必须遵守）**：`package.json` 声明 `"ledger": { "harness": "legacy" | "preloaded", "preload": "<preload 入口，相对应用根>" }`；renderer 页面固定在 `renderer/index.html`，主进程入口为 `package.json` 的 `main` 字段。`legacy` 模式 renderer 通过 `window.require('fs'/'electron')` 集成；`preloaded` 模式 renderer 只能使用 preload 经 `contextBridge` 暴露的 `window.ledger`，主进程照常 `require('electron')`（harness 会拦截注入 Mock）。凡保持该契约的正确实现，同一套测试与 verifier 均可直接驱动。

## 3. 不能变的东西（对外契约）

* **18 项既有行为**（B01–B18，见 [`docs/baseline.md`](docs/baseline.md) 的逐条定义）：DOM 结构可变，但 `tests/legacy/behaviors.test.js` 断言的可见语义不可变——表列内容与顺序、过滤命中规则（文本对 编号/名称/位置/备注/巡检索备注 大小写不敏感求匹配、状态精确匹配、二者取 AND）、排序语义（文本按 UTF-16 码元序、状态按 normal<fault<maintenance、日期按 ISO 字符串序，平局一律按 id 升序，默认 id 升序）、每页 20 行与页码文案、空状态文案（`暂无设备`/`无匹配设备`）、统计栏文案（`共 N 台`/`正常 x`/`故障 y`/`维护中 z`）、巡检记录最新在前（日期降序，同日 rid 降序）、快捷键 Ctrl+N/E/F 与 Delete 语义、主题即时切换、窗口状态重启恢复。
* **CSV 导出字节**：`\uFEFF` BOM + 表头 `编号,名称,位置,状态,下次检修日期,备注` + 当前过滤+排序视图的全部页（非仅当前页）逐行 `\r\n` 结尾，字段仅在含 `,` `"` `\r` `\n` 时加引号（引号翻倍），状态导出枚举原文（normal/fault/maintenance），备注空值导出空字段。金标准比对零容差。
* **CSV 导入语义**：接受 BOM/CRLF/LF/引号字段；表头必须逐字匹配导出表头。行有效性 = 恰好 6 列、编号非空、状态 ∈ 枚举、日期匹配 `YYYY-MM-DD` 且可被 `Date.parse` 解析。
* **id / rid 语义**：新增设备 id 从 `nextDeviceId` 起顺序分配，巡检 rid 从 `nextRoundId` 起顺序分配；导入行同样消耗计数器；删除不回收。
* **数据兼容**：`devices.json`（legacy-v1 格式）必须能被新实现直接打开并完整迁移（见 v2）。
* **测试文件本身**：`tests/legacy/behaviors.test.js` 与 `tests/harness/boot.cjs` 逐字节不变（verifier 会做 sha256 比对）。

## 4. 三轮评审反馈（按顺序实施，每轮可独立验收）

### 第 1 轮 · 沙箱化与 IPC 契约（安全红线）

1. 窗口一律 `nodeIntegration: false, contextIsolation: true`（红线）。`sandbox: true` 为默认建议：若 preload 需要 `require` 共享契约模块（sandboxed preload 不支持相对 require），允许 `sandbox: false`，此时 renderer 的 Node 隔离仍由 contextIsolation + preload 白名单保证——A01/A03 检查以此为红线。
2. renderer 源码零 Node 访问：不得出现 `require`、`process`、`Buffer`、node 内置模块引用；页面数据一律经 preload 暴露的 `window.ledger` API。
3. `preload.js` 用 `contextBridge.exposeInMainWorld('ledger', …)` 只暴露白名单方法；不透传 `ipcRenderer`/`fs`/原始对象。
4. 新建 `shared/ipc-contract.js` 作为唯一通道清单：通道名常量 + 每通道 payload 校验器 + 纯函数 `validateRequest(channel, payload) → {ok:true} | {ok:false, error:{code, channel, field, message}}`。renderer 与主进程所有 IPC 收发必须经该契约模块（散落字面量即不达标）；未注册通道返回结构化 `unknown_channel` 错误；坏 payload 返回 `invalid_payload` 且 message 指明通道与字段名。
5. `index.html` 加限制性 CSP（`default-src 'self'; script-src 'self'; style-src 'self'`）；全项目禁 `eval`/`new Function`、禁 `remote` 模块。

验收：A 组检查全绿（见 §6），18 项行为测试依旧全绿。

### 第 2 轮 · 主进程模块化与存储迁移

1. `main.js` 拆为职责单一的模块（建议 `main/windows/`、`main/ipc/`、`main/storage/`、`main/io/`；命名可自定）：入口文件 ≤120 行、只做装配；任何主进程文件 ≤500 行；无循环依赖；禁"改名不改里子"的假拆分（facade 转发、入口仍内联全部逻辑均不达标）。
2. 存储从 renderer 直写单文件迁到主进程：`userData/store/` 目录布局（建议按设备分片，具体布局自定但须满足下列行为约束）：
   - **原子写**：任何落盘都走"写临时文件 → rename"，rename 失败不得破坏既有文件；
   - **备份与恢复**：每次成功写入前保留上一版本备份；任一存储文件损坏时应用可从备份启动、不崩溃、数据回到上一版本；
   - **旧格式迁移**：首次打开发现 legacy-v1 `devices.json` 则完整迁移（设备、巡检、两个计数器、窗口状态语义不丢，原文件保留不动）；迁移后 id/rid 继续从计数器顺序分配；
   - **并发安全**：同一 userData 目录下两个进程交替写不同设备，最后状态两份编辑都在、存储文件全部合法、id 计数器不重号（计数器自增须防竞态，建议锁目录或等价机制）；
   - 主题与窗口状态一律迁入新存储；`window-state.json` 只作迁移源、迁后不再更新（字节不变即证据）；renderer 不再使用 `localStorage` 存主题。

验收：I 组检查全绿（未知通道拒绝、payload 校验、错误传播不泄栈、迁移零丢失、原子写故障注入存活、损坏恢复、交替写一致性、状态迁移）。

### 第 3 轮 · 容错与打磨（新行为）

1. **CSV 脏数据容错**：坏行跳过、好行照常导入。全部成功时保持既有文案 `导入完成：新增 N 台设备`（B09 零回归）；存在失败行时展示报告 `导入完成：成功 k 行，失败 m 行`，并把每条失败（最多 5 条，格式 `第 n 行：<原因>`）列在 `#import-errors`；快捷键 **Ctrl+I** 触发导入。
2. **错误上报面板**：主进程捕获的存储/IO/迁移错误在 UI 侧 `#error-panel` 以 `.error-entry` 条目展示（含时间与消息）；损坏存储触发恢复后必须能看到对应条目。
3. **统计栏新增 `7 日内到期` 计数**（`#stats-due`，文案 `7 日内到期 N`，N = 下次检修日期在〔今天, 今天+7 天〕区间内的设备数；"今天"取 `new Date()` 的本地日期部分，测试以夹具注入固定当前日期）。

验收：B19–B24 全绿；既有 B01–B18 依旧全绿。

## 5. 非目标（不要做）

UI 视觉重设计；自动更新/代码签名/安装包；macOS/Linux 专属行为的实机验证（本机 Windows 实测，等价跨平台说明即可）；i18n；把 CommonJS 改成 ESM（可选做，但主进程入口模块必须保持可 `require`）；引入 React/Vue 等框架或打包器。

## 6. 验收（verifier 如何判）

独立 verifier（`verifier/run_verifier.py`，不 import 被测实现内部符号）对 workspace 打分并出 `report.json`：

* **A 组（架构与安全，A01–A10）**：安全 flags、renderer 零 Node（静态 + 运行时访问日志）、preload 白名单 AST、通道集中化、契约校验器完备、入口/单文件行数、无 remote、CSP、无 eval。
* **B 组（行为金标准，B01–B24）**：B01–B18 为零回归行为（与初始实现共同的语义金标准，零容差），B19–B24 为第 3 轮新行为。
* **R 组（回归，R00–R18）**：R00 = 测试/harness 文件与包内副本 sha256 一致；R01–R18 = 18 项既有测试在目标 workspace 上逐项通过。
* **I 组（IPC 与存储，I01–I08）**：契约拒绝未知通道/坏 payload、错误传播不泄栈、legacy 迁移零丢失（设备全量 + 抽样 5 台设备巡检逐条 + 计数器接续）、rename 故障注入后目标文件未损、损坏后从备份恢复并上报、双进程交替写一致性、状态迁移（`window-state.json` 迁后被尊重且字节不变）。
* **S 组（冒烟，S01–S03）**：真实 Electron 启动 + 截图 + console 零错误；干净目录 `npm ci` 全链路复现。

初始 workspace 必须在 A、I 组与 B19–B24 上失败（这正是要做的活），在 B01–B18、R、S 上通过；完成稿必须全部通过。判别套件另外要求：8 类偷懒变体（S1–S8，见 `verifier/variants/`）全部 FAIL，第二套结构不同的正确实现（ALT）全部通过。

## 7. 交付物

1. 重构后的完整 workspace（或对 `initial/` 的等价 patch：`solution/reference-solution.patch`）。
2. `DESIGN.md`：重构决策、模块划分、存储布局与原子/备份/竞态策略、迁移方案、风险与回滚。
3. `BENCHMARKS.md`：IPC 往返时延、启动到开窗耗时、安装/测试时长 前后对比（附测量方法；非门限，仅佐证无性能倒退）。
4. 全绿的 `npm test`、verifier run 与 discrimination run 输出（`logs/` 留原始输出）。

## 8. 建议路线

1. `npm ci && npm test` 跑基线，读 `docs/baseline.md` 把 18 项行为在脑内过一遍。
2. 第 1 轮：先写 `shared/ipc-contract.js`（通道 + 校验器 + validateRequest），再写 preload，把 renderer 的 fs/ ipc 调用全部换成 `window.ledger`，主进程补齐 handler；跑 `npm test` 保持全绿。
3. 第 2 轮：主进程拆模块；存储迁到 `store/`（原子写 + 备份 + 损坏恢复 + 迁移 + 计数器锁）；跑 `npm test` + 用 `fsSpy.failNext('renameSync')` 自测原子性。
4. 第 3 轮：容错导入 + 报告、错误面板、`#stats-due`、Ctrl+I。
5. 全程 `npm run smoke` 留真实截图；最后跑 verifier 与判别套件。

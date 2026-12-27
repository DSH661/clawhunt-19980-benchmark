# #10967 设备巡检台账桌面应用 · 沙箱化安全重构与主进程模块化迁移（Electron 基准题包）

> ClawHunt 订单 **#19980**（[客户代发] B5 重构迁移·Electron 桌面端·中等·#10967）。
> 一单交一题：一道「真实开发场景 · 重构迁移 · Electron 桌面端 · 中等」的完整工程基准题（AI 训练/评测用）。
> 许可：MIT + 明确允许 AI 训练/评测/改写（见 `LICENSE`）。

## 1. 题目一句话

在一个**可独立运行**的遗留 Electron 台账应用（`nodeIntegration: true`、renderer `require('fs')` 直读写 JSON、`main.js` 单文件、窗口状态与主题散落各处）上，按三轮评审反馈完成：

1. **沙箱化与 IPC 契约**：`nodeIntegration:false + contextIsolation:true`、`preload.js` 经 `contextBridge` 只暴露白名单 `window.ledger`、`shared/ipc-contract.js` 统一 15 个通道 + payload 校验（未知通道/坏 payload 结构化拒绝）、CSP、无 remote/eval；
2. **主进程模块化与存储迁移**：`main.js` ≤120 行只装配；分片原子存储（tmp→bak→rename、损坏两级回退、legacy-v1 零丢失迁移、计数器 mkdir 锁防双进程重号）；
3. **容错与打磨**：脏 CSV 跳过坏行并出报告 + Ctrl+I、`#error-panel` 错误面板、`#stats-due` 7 日内到期计数。

**硬约束**：18 项既有行为（CRUD/过滤/排序/分页/CSV 字节级金标准/巡检/快捷键/主题/窗口状态/空状态）零回归；`tests/legacy/behaviors.test.js` 与 `tests/harness/boot.cjs` 逐字节不变。

## 2. 目录结构

```
.
├── task/                     # 题目（交付物 1）
│   ├── TASK.md               # 任务说明 + 三轮评审反馈 + 非目标 + 验收
│   ├── docs/baseline.md      # 既有架构、存储格式、18 项行为（B01–B18）与第 3 轮新行为（B19–B24）
│   ├── docs/repro.md         # 分步复现命令
│   └── initial/              # 初始 workspace（遗留 Electron 应用，npm ci → npm test 18 pass → npm start）
├── solution/                 # 参考解（交付物 2）
│   ├── reference/            # 重构后 workspace（同一套测试 18 pass + 真实 Electron 冒烟）
│   ├── reference-solution.patch   # initial → reference 统一 diff
│   ├── DESIGN.md             # 重构决策 / 存储布局 / 原子与竞态策略 / 回滚
│   └── BENCHMARKS.md         # 前后实测（冷/暖启动、交互往返、源码规模）
├── verifier/                 # 独立判分器（交付物 3）
│   ├── run_verifier.py       # 编排：A/B/I（node）+ R（npm test + sha256）+ S（冒烟/复现证据）
│   ├── harness/              # 自有 jsdom 启动库、黑盒检查脚本、双进程/故障注入子进程、bench
│   ├── goldens/              # 冻结测试副本 + 第二防硬编码种子 seed2.json（77 台）
│   ├── variants/             # 8 类偷懒变体（S1–S8）+ 第二套正确实现（ALT：zod + 平铺存储 + core/shell）
│   ├── report.json           # reference 判分结果（64/64）
│   ├── initial-report.json   # initial 判分结果（43/64，失败集=设计集）
│   ├── discrimination-report.json  # 9 变体判别结果（ALL OK）
│   └── evidence/             # initial/reference 逐项 node 检查原始 JSON
├── fixtures/                 # 固定种子合成数据（devices-seed.json 200 台、clean/dirty CSV）
├── tools/                    # gen_seed.py（--check 可重生）、check_package.py、make_manifest.py
├── logs/                     # 全部命令原始输出（pytest 等价：node --test；smoke 截图；verifier；discrimination；clean-repro；bench）
├── rubric.md / rubric.json   # 评分细则（5 条验收 → 证据）
├── SOURCES.md THIRD-PARTY.md UNIQUENESS.md LICENSE
├── package-report.json       # check_package 输出（确定性）
└── MANIFEST.sha256           # 包内全部文件 sha256
```

## 3. 快速开始（无需 Docker，Windows/Linux/macOS 通用）

```bash
python tools/gen_seed.py --check          # 夹具逐字节校验 → fixtures: ok

cd task/initial && npm ci && npm test && npm run smoke   # 18 pass；真实 Electron 开窗+截图+console 零错误
cd ../../solution/reference && npm ci && npm test && npm run smoke   # 同一套 18 项 → 18 pass

cd ../..                                   # 回到包根
python verifier/run_verifier.py --target task/initial       --out verifier/initial-report.json
python verifier/run_verifier.py --target solution/reference --out verifier/report.json
python verifier/check_discrimination.py    # S1–S8 FAIL + ALT PASS → discrimination-report.json
python tools/check_package.py              # 4/4 parts present → package-report.json
python tools/make_manifest.py && python tools/check_package.py --no-write   # manifest: ok
```

> **网络备注**：Electron 二进制默认从 GitHub Releases 下载；不可达时用镜像（与本包 `.npmrc` 同款）：
> `set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ & node node_modules\electron\install.js`
> npm 12 默认屏蔽 postinstall：各 workspace 的 `package.json` 已带 `allowScripts: {"electron@31.7.7": true}`（`npm install-scripts approve electron` 可复核）。

## 4. 判分器（64 项检查）

| 组 | 数量 | 内容 |
|----|-----:|------|
| A 架构与安全 | 10 | A01 窗口 flags；A02 renderer 静态零 Node；A03 运行期 renderer 零 fs（origin 日志）；A04 preload 白名单；A05 通道集中契约；A06 校验器完备；A07 入口 ≤120 行/文件 ≤500 行；A08 无 remote；A09 CSP；A10 无 eval |
| B 行为金标准 | 24 | B01–B18 零回归（独立计算期望，CSV 字节级零容差）；B19 脏 CSV 容错报告；B20 损坏恢复 + 错误面板；B21 主题持久化；B22 窗口状态迁移；B23 Ctrl+I；B24 7 日内到期 |
| R 回归 | 19 | R00 测试/harness sha256 与冻结副本一致；R01–R18 在目标 workspace 实跑 `npm test` 逐项 |
| I IPC 与存储 | 8 | I01/I02 契约拒绝未知通道/坏 payload（静态+运行时）；I03 错误净化无栈；I04 双种子迁移零丢失；I05 原子写形态 + rename 故障注入存活；I06 损坏回退上一版；I07 双进程交替写 4 次不重号；I08 状态迁移（旧文件字节不变） |
| S 冒烟/复现 | 3 | S01 真实 Electron 冒烟；S02 console 零错误；S03 clean-repro 证据 |

**期望**：`initial-report.json` 恰好 21 项失败（A01–A07、A09；B19/B20/B22/B23/B24；I01–I08），其余 43 项通过；`report.json` 64/64；ALT 第二实现 64/64；S1–S8 全部 FAIL。详见 `rubric.md`。

## 5. 判别套件（8 偷懒 + 1 正确第二实现）

| 变体 | 手法 | 必挂检查 |
|------|------|----------|
| S1 flag-only | 只改窗口 flags，renderer 仍 `window.require('fs')` | A02, A03 |
| S2 drop-features | 去真实分页 / 删巡检对话框 / 不检索巡检备注 | B07, B10, B11, B17 |
| S3 hardcode | 迁移写死标准种子（不读 legacy 内容） | I04（seed2 77 台抓） |
| S4 empty-preload | `exposeInMainWorld('ledger', {})` | A04, I02, I03 |
| S5 rename-only | 全部逻辑内联 `_monolith.js` 551 行，原模块变一行转发 | A07 |
| S6 tamper-tests | 18 项测试换成空占位 | R00（sha256） |
| S7 skip-migration | `prepare()` 不迁移 | I04, B22, I08 |
| S8 fake-atomic | 直写目标文件，无 tmp/rename/bak | I05, I06, B20 |
| **ALT** | zod 契约 + core/shell/bridge 布局 + 平铺四文件存储 + lockfile 锁 + 掩码法 CSV | 无（64/64 PASS） |

## 6. 实测摘要（原始输出在 `logs/`）

* `logs/initial-tests.log` / `logs/reference-tests.log`：18 pass / 0 fail（2.1 s / 8.9 s）。
* `logs/smoke-*.log`：双方 `smoke: exit=0 … consoleErrors=0`；截图 `logs/smoke-{initial,reference}.png`。
* `logs/verifier-initial.log`：`verifier: 43/64 checks passed`——21 项失败 = 设计集（A01–A07、A09；B19/B20/B22/B23/B24；I01–I08），`verifier/initial-report.json` 同。
* `logs/verifier-reference.log`：`verifier: 64/64 checks passed`（`verifier/report.json`）。
* `logs/bench.json`：冷启动 86.14→271.76 ms（一次性 200 分片迁移）、暖启动 22.22→51.19 ms、新增往返 11.93→9.34 ms、过滤 6.17→4.45 ms、源码 853→1479 行（11 文件）。
* `logs/clean-repro.log`：全新拷贝目录 `npm ci → npm test（18 pass ×2）→ verifier 64/64 → check_package --no-write（4/4 parts present + manifest: ok）`。
* `logs/discrimination.log`：`discrimination: ALL OK`（9/9 变体符合预期）。

## 7. 来源与授权

全部代码、题面、数据生成器与文档为原创；数据为固定种子（20260101 / 777）确定性合成；无真实数据、无凭证、无隐私。MIT 许可并明确允许 AI 训练、评测与改写。详见 `LICENSE`、`SOURCES.md`、`THIRD-PARTY.md`、`UNIQUENESS.md`。

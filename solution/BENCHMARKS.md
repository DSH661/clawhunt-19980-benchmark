# BENCHMARKS — 重构前后实测对比（非门限，仅佐证无性能回退）

测量环境：Windows 11（win32 x64）· Node v22.23.2 · Electron 31.7.7 · 单进程无头 jsdom（`verifier/harness/bench.cjs`）。原始输出见 `logs/bench.json`；真实 Electron 冒烟见 `logs/smoke-*.log`。

## 1. 无头交互往返（jsdom + 内存 IPC 总线，单次测量）

方法：`node verifier/harness/bench.cjs task/initial solution/reference` —— 各用标准种子（200 台设备）启动，随后：

* `cold_boot_ms`：首次启动到 `boot()` 完成（legacy：读 `devices.json`；reference：迁移 200 台设备分片 + 注册 IPC）；
* `warm_boot_ms`：迁移/首次落盘完成后的第二次启动（同一 userData 目录，`relaunch()`）；
* `add_device_ms`：经 UI 表单新增设备 10 次（表单 → 持久化 → 重渲染），median / P90；
* `filter_ms`：切换文本过滤 10 次，median / P90；
* `export_csv_ms`：导出当前过滤视图 3 次（写文件），median / P90。

| 指标 (ms) | initial（遗留） | reference（重构后） | 说明 |
|-----------|----------------:|-------------------:|------|
| cold_boot_ms | 86.14 | 271.76 | reference 首次启动含 legacy→分片迁移（200 次分片原子写 + 错误条目），一次性成本 |
| warm_boot_ms | 22.22 | 51.19 | 稳态启动；reference 仍需读 200+ 分片文件 + 经 IPC 回传 bootstrap，约 +29ms |
| add_device median / P90 | 11.93 / 15.43 | 9.34 / 14.06 | 交互往返持平（异步 IPC 与同步直写差异被 DOM 重渲染摊平） |
| filter median / P90 | 6.17 / 10.76 | 4.45 / 6.57 | reference 持内存态数组（bootstrap 一次性拉取），过滤更快 |
| export_csv median / P90 | 0.83 / 1.68 | 0.92 / 1.91 | 持平（0.1ms 量级差异） |

**解读**：一次性的首次迁移成本（≈ +0.19s）换来 renderer 零 Node 与主进程原子存储；稳态下交互往返与遗留实现同量级，过滤更快。本项**不设门槛**（TASK.md 明示非目标），只作为"无性能回退"的证据。数字随机器负载波动，复测命令：`node verifier/harness/bench.cjs task/initial solution/reference`。

## 2. 真实 Electron 启动冒烟（`npm run smoke`，`logs/smoke-*.log`）

| | initial | reference |
|---|---|---|
| 开窗到 did-finish-load + 截图 + 退出 | `smoke: exit=0 secs=1.2 marker=true shot=true consoleErrors=0` | `smoke: exit=0 secs=1.2 marker=true shot=true consoleErrors=0` |
| 截图 | `logs/smoke-initial.png`（24,000 B） | `logs/smoke-reference.png`（25,028 B） |

> 冒烟脚本在 `did-finish-load` 后轮询 `capturePage()` 直至 PNG 非空（首帧绘制需要数百 ms；直接截图会得到 0 字节——实测踩坑后修正）。

## 3. 测试耗时（`npm test`，18 项 node:test + jsdom）

| | initial | reference |
|---|---|---|
| 18 项用例全跑（墙钟，含进程启动） | 2.1 s（`logs/initial-tests.log`） | 8.9 s（`logs/reference-tests.log`） |
| 结果 | 18 pass / 0 fail | 18 pass / 0 fail |

reference 每个用例的每次交互都经异步 IPC（Promise 跨 jsdom↔主进程总线），单用例从 ~20–100ms 升到 ~300–600ms；绝对耗时仍为秒级。

## 4. 源码规模（`bench.cjs` source 段，仅应用源码 .js/.cjs/.html/.css，不含测试）

| | initial | reference |
|---|---:|---:|
| 应用源文件数 | 5 | 11 |
| 源码行数 | 853 | 1,479 |
| 源码字节 | 32,100 | 57,752 |
| 最大文件 | `renderer/app.js` 446 行 | `renderer/app.js` 421 行（主进程最大 `main/storage/store.js` 328 行） |
| 主进程入口 | `main.js` 171 行 | `main.js` 69 行（≤120 达标） |

## 5. 判分摘要（`verifier/report.json`、`verifier/initial-report.json`）

* initial：64 项中 43 项通过（A 组安全/架构 8 项失败、B 组第 3 轮新行为 5 项失败、I 组 8 项失败；R 组 19 项全过——既有 18 项行为零回归成立）。
* reference：64/64 全部通过；ALT 第二实现 64/64 通过；8 个偷懒变体全部按预期 FAIL（见 `verifier/discrimination-report.json`）。

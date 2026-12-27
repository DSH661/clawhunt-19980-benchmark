# Rubric — #10967「设备巡检台账」Electron 沙箱化与模块化重构题包

本 rubric 把客户 5 条验收标准翻译为可逐项核对的证据；每一条都指向包内可复跑的命令与 `logs/` 原始输出。机器可读版见 `rubric.json`。

## 一、五条验收标准 → 证据

| # | 验收标准 | 如何满足 | 如何验证（命令 / 证据） |
|---|----------|----------|--------------------------|
| 1 | 一道完整的「Electron 桌面端·重构迁移·中等」题：任务说明、初始 workspace、参考解、verifier 齐全 | `task/TASK.md`（三轮评审反馈 + 非目标 + 交付物）、`task/docs/baseline.md`（18 项行为契约）、`task/docs/repro.md`；`task/initial/` 可 `npm ci && npm test && npm start`；`solution/reference/` + `reference-solution.patch` + `DESIGN.md`；`verifier/` 独立判分器 64 项 | `python tools/check_package.py --no-write` → `4/4 parts present` + `manifest: ok`；`logs/verifier-reference.log` 64/64 |
| 2 | 环境能独立启动并稳定复现 | 原生 Node 22 + Electron 31.7.7（`package-lock.json` 固定版本，`allowScripts` 放行 postinstall，`.npmrc` 指向 npmmirror 镜像解决 GitHub Releases 不可达）；固定种子 `tools/gen_seed.py --check`；`logs/clean-repro.log` 记录全新目录 `npm ci → npm test → 4/4 parts present` 全链路 | `python tools/gen_seed.py --check` → `fixtures: ok`；`logs/clean-repro.log`；`npm run smoke` → `smoke: exit=0 … consoleErrors=0`；真实 Electron 截图 `logs/smoke-{initial,reference}.png` |
| 3 | verifier 由工程师独立设计复核，覆盖功能与回归，含正确性检查，适用时含性能/交互 | `verifier/run_verifier.py` + `verifier/harness/*`（自有 jsdom 启动库，黑盒加载 package.json main，不 import 被测内部符号）；A 架构安全 10 项、B 行为金标准 24 项（独立计算期望值，CSV 导出字节级零容差）、R 回归 19 项（sha256 冻结测试 + 18 项实跑）、I IPC/存储 8 项（含 rename 故障注入、双进程交替写、双种子防硬编码）、S 冒烟/复现 3 项；交互/性能：`bench.cjs` 前后对比（`solution/BENCHMARKS.md`、`logs/bench.json`） | `python verifier/run_verifier.py --target task/initial --out verifier/initial-report.json` → 43/64（21 项定向失败：A 组 8 + B 组 5 + I 组 8）；`--target solution/reference --out verifier/report.json` → 64/64；`verifier/evidence/*.json` 逐项 id/ok/evidence |
| 4 | 不完整实现与规避测试不通过；不同正确实现均通过 | 9 个判别变体：S1 只关 flag（renderer 仍 require）/ S2 删功能 / S3 罐头迁移（写死标准种子，seed2 抓）/ S4 空 preload / S5 假拆分（_monolith 551 行）/ S6 篡改测试（R00 sha256 抓）/ S7 跳过迁移 / S8 假原子写；ALT 第二套正确实现（zod 契约、core/shell/bridge 布局、平铺四文件存储 + lockfile 锁、掩码法 CSV 解析） | `python verifier/check_discrimination.py` → S1–S8 全部 FAIL（命中各自 `must_fail`）、ALT 64/64 PASS；`verifier/discrimination-report.json`、`verifier/discrimination.log` |
| 5 | 附来源与授权说明 | `SOURCES.md`（全部原创 + 固定种子合成数据 + 生成脚本）、`LICENSE`（MIT + 明确允许 AI 训练/评测/改写）、`THIRD-PARTY.md`（依赖许可证清单）、`UNIQUENESS.md`（查重与独特性） | `python tools/check_package.py --no-write` 的 provenance 部分；`LICENSE` 文本含 train/eval/rewrite 授权句 |

## 二、评分（供验收参考，满分 100）

* 完整题（四件齐全、check_package 4/4）：20
* 独立可复现（clean-repro + 真实冒烟 + 夹具可重生）：15
* verifier 独立性与覆盖面（功能/回归/正确性/交互/性能证据）：25
* 判别强度（8 类偷懒变体全 FAIL + ALT 全 PASS，双种子防硬编码，零容差字节比较）：25
* 来源与授权（LICENSE/SOURCES/THIRD-PARTY/UNIQUENESS）：10
* 文档质量（TASK 三轮反馈清晰、非目标明确、DESIGN/BENCHMARKS 实测数字）：5

## 三、判定规则

* **通过**：5 条全部满足——`check_package.py --no-write` 输出 `4/4 parts present` 且 `manifest: ok`；`verifier/report.json` 64/64；`initial-report.json` 失败集等于设计集；`discrimination-report.json.ok == true`。
* **不通过**：任一条验收缺失，或任何偷懒变体被误判为通过，或 ALT 出现失败，或存在编造数字（所有数字须能在 `logs/` 找到原始输出）。
* 次要瑕疵（不阻断验收，记录在案）：Windows 本机无 Docker，已按 TASK 非目标声明以原生 Node/Electron 为唯一运行路径；跨平台说明为文档级（`docs/repro.md`）。

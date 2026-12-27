# SOURCES — 来源、可追溯性与素材说明

本包 100% 原创：没有复制任何第三方代码、题面、数据集或图片。下表逐项给出每个组成部分的来源、生成方式与授权。

## 1. 题面与文档

| 文件 | 来源 | 生成方式 | 授权 |
|------|------|----------|------|
| `task/TASK.md` | 原创 | 手写（场景 + 三轮评审反馈 + 非目标 + 验收） | MIT（含 AI 训练/评测/改写） |
| `task/docs/baseline.md` | 原创 | 手写（既有架构、存储格式、B01–B18 与 B19–B24 定义） | 同上 |
| `task/docs/repro.md` | 原创 | 手写（命令级复现步骤） | 同上 |
| `rubric.md` / `rubric.json` | 原创 | 手写 + 机器可读版 | 同上 |
| `solution/DESIGN.md`、`BENCHMARKS.md`、`README.md`、`SOURCES.md`、`THIRD-PARTY.md`、`UNIQUENESS.md` | 原创 | 手写；数字来自 `logs/` 原始输出 | 同上 |

## 2. 代码

| 组件 | 来源 | 说明 |
|------|------|------|
| `task/initial/**`（遗留 Electron 应用：`main.js`、`renderer/*`、`scripts/smoke.js`、`tests/**`） | 原创 | 为本题专门编写的可运行遗留应用（2019 年风格技术债：nodeIntegration、renderer 直连 fs、单文件 main、单文件 JSON 存储、严格 CSV 导入）。 |
| `solution/reference/**` | 原创 | 同一应用的参考重构（沙箱化 + IPC 契约 + 模块化 + 分片原子存储 + 容错）。与 initial 共享逐字节一致的 `tests/**` 与 `scripts/smoke.js`。 |
| `solution/reference-solution.patch` | 原创 | 由 `initial → reference` 文件差异程序化生成（统一 diff，略去逐字节相同的文件）。 |
| `verifier/**` | 原创 | 独立判分器：自有 jsdom 启动库（`harness/lib.cjs`）、黑盒检查（`runtime_checks.cjs`）、子进程驱动（`main_proc.cjs`、`fault_child.cjs`）、基准（`bench.cjs`）、编排（`run_verifier.py`）、判别（`check_discrimination.py`）、8 个偷懒变体与 ALT 第二实现。判分器不引用被测实现内部符号。 |
| `tools/gen_seed.py`、`check_package.py`、`make_manifest.py` | 原创 | 夹具再生（`--check`）、包自检、清单生成/校验。 |

## 3. 数据（全部合成）

| 文件 | 来源 | 生成方式 | 内容 |
|------|------|----------|------|
| `fixtures/devices-seed.json` | 原创合成 | `python tools/gen_seed.py`，`random.Random(20260101)` | 200 台设备（编号 SB-0001…SB-0200；名称/位置取自虚构的厂务词表；状态 normal 163 / fault 27 / maintenance 10；日期 2025-07 起 12–18 个月；巡检记录 0–4 条/台；`nextDeviceId=201`, `nextRoundId=317`） |
| `fixtures/clean-import.csv` | 原创合成 | 同上（固定模板） | UTF-8 BOM + CRLF，表头 `编号,名称,位置,状态,下次检修日期,备注`，12 行干净数据 |
| `fixtures/dirty-import.csv` | 原创合成 | 同上 | 同 12 行好数据（含 2 个引号/逗号字段）+ 3 行坏数据（列数不足、状态非法、日期非法）+ 1 个空行（应跳过） |
| `verifier/goldens/seed2.json` | 原创合成 | `random.Random(777)`，77 台设备 | 仅判分器使用：防"写死标准种子"的迁移实现（见 S3 变体） |

* 人物/组织/设备名均为虚构通用词（空压机、配电柜、一号车间等），无真实企业、无真实个人、无真实编号体系。
* 不含任何真实生产数据、邮箱、电话、地址、凭证、Token、密钥或第三方机密。
* 所有文件不含时间戳型随机性：`python tools/gen_seed.py --check` 可逐字节复现并校验。

## 4. 日志与证据

`logs/**` 全部由本包作者在本机（Windows 11 · Node v22.23.2 · Electron 31.7.7）真实运行后保存的原始输出（`npm test`、`npm run smoke`、`run_verifier.py`、`check_discrimination.py`、`bench.cjs`、clean-repro 全链路），无手工编辑数字。`logs/smoke-*.png` 为真实 Electron 窗口截图。

## 5. 第三方软件（不随包分发，仅运行时安装）

见 `THIRD-PARTY.md`：Electron 31.7.7（MIT）、Node.js 22（MIT）、jsdom 24.1.3（MIT）、zod 3.23.8（MIT，仅 ALT 变体使用）。全部为 MIT 许可，允许商用、修改、再分发与用于 AI 训练/评测。

## 6. 授权总结

* 本包全部原创内容（代码/文档/数据/验证器/变体）以 **MIT License** 发布，并**明确允许用于 AI 模型训练、评测与改写加工**；唯一条件是保留版权与许可声明（见 `LICENSE`）。
* 第三方依赖各自按其许可证（均 MIT）在运行时安装使用，不再分发。

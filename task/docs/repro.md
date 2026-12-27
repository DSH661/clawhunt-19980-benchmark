# Repro — 分步复现（初始 workspace / 参考解 / verifier / 判别）

全部命令在包根（含本 `task/docs/` 的上两级目录）执行；Windows 用 `python`/`npm.cmd`，Linux/macOS 同理。环境要求：Node 22+、Python 3.10+；无需 Docker、无需数据库。

## 0. 固定件再生（可选自证）

```bash
python tools/gen_seed.py --check     # 四个夹具逐字节校验（固定种子，无时间戳）
```

## 1. 初始 workspace（重构前基线）

```bash
cd task/initial
npm ci                               # electron 31.7.7 + jsdom 24.1.3（package-lock 固定）
npm test                             # 18 项既有行为测试 → 18 pass（B01–B18 全绿）
npm run smoke                        # 真实 Electron 开窗 + 截图 + console 零错误 → smoke-out/
npm start                            # 手动开窗体验（可选）
```

预期：`18 pass`；`smoke: exit=0 ... consoleErrors=0`；`smoke-out/smoke-page.png` 生成。

## 2. 参考解（重构后）

```bash
cd ../../solution/reference
npm ci
npm test                             # 同一套 18 项测试（逐字节一致）→ 18 pass，零回归
npm run smoke                        # 真实开窗冒烟
```

## 3. verifier（独立判分）

```bash
python verifier/run_verifier.py --target task/initial    --out verifier/initial-report.json
python verifier/run_verifier.py --target solution/reference --out verifier/report.json
```

预期：initial 在 A 组、I 组、B19–B24 上 FAIL（这正是待做的活），在 B01–B18、R 组、S 组上 PASS；
reference 全部 64 项 PASS。`--with-smoke` 额外重跑真实 Electron 冒烟（较慢）。

## 4. 判别套件（偷懒变体 + 第二实现）

```bash
python verifier/check_discrimination.py
```

预期：S1–S8 八类偷懒变体全部 FAIL（各自命中目标检查），ALT 第二套正确实现全部 PASS；
输出 `verifier/discrimination-report.json`。

## 5. 包自检

```bash
python tools/check_package.py            # 4/4 parts present + package-report.json
python tools/make_manifest.py            # 生成 MANIFEST.sha256
python tools/check_package.py --no-write # manifest: ok
```

## 6. 干净机复现记录

`logs/clean-repro.log` 记录了在全新拷贝目录上从 `npm ci` 到 verifier 的完整原始输出（含版本号）。

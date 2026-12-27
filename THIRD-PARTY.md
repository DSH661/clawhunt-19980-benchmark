# THIRD-PARTY — 第三方依赖与许可证

本包**不随包分发**任何第三方源代码或二进制；下列依赖仅通过 `package.json` / `package-lock.json` 固定在运行时由 `npm ci` 安装。全部为 MIT 许可（允许使用、复制、修改、合并、发布、分发、再许可与销售，须保留版权与许可声明）。

| 名称 | 版本 | 用途 | 许可证 | 项目主页 |
|------|------|------|--------|----------|
| Electron | 31.7.7 | 桌面应用运行时（`task/initial`、`solution/reference`、ALT 变体的 devDependency） | MIT | https://github.com/electron/electron |
| Node.js | 22 LTS（实测 v22.23.2） | 测试运行器 `node --test`、脚本与判分器宿主 | MIT | https://nodejs.org |
| jsdom | 24.1.3 | 判分器与测试 harness 的无头 DOM 驱动（devDependency / verifier dependency） | MIT | https://github.com/jsdom/jsdom |
| zod | 3.23.8 | 仅 ALT 第二实现（`verifier/variants/ALT-zod-flatstore`）的 IPC 契约校验 | MIT | https://github.com/colinhacks/zod |

说明：

* `npm ci` 安装的 jsdom 会带入其传递依赖（如 `whatwg-url`、`parse5`、`cssstyle` 等），均为 MIT / ISC / BSD 类宽松许可，详见安装后的 `node_modules/*/LICENSE`；本包不重新分发它们。
* Electron 的发布二进制从官方 GitHub Releases（或等价镜像 `npmmirror.com/mirrors/electron/`，二进制同源）下载，受 Electron MIT 许可约束。
* 本包不包含、不依赖任何 GPL/AGPL/商业许可组件；不包含任何需要署名以外义务的素材（无字体文件、无图片素材、无音视频）。
* 本包自有代码/文档/数据的许可见 `LICENSE`（MIT + 明确允许 AI 训练/评测/改写）。

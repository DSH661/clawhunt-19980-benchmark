# Baseline — 既有架构与 18 项行为契约

本文是重构前的"事实标准"：初始 workspace（`initial/`）的架构现状、存储格式、以及 18 项既有用户可见行为的精确定义。重构必须保持这些行为逐项不变（`tests/legacy/behaviors.test.js` 为可执行版本，本文为其语义说明）。

## 1. 既有架构（重构对象）

```
initial/
  main.js                 # 单文件主进程 ≈200 行：窗口创建（nodeIntegration:true）、
                          # window-state.json 读写、菜单、win:*/dlg:*/app:info/paths:userData IPC
  renderer/
    index.html            # 无 CSP；工具栏 / 表格 / 分页 / 统计栏 / 三个对话框
    app.js                # 单文件 renderer ≈450 行：require('fs') 直读直写 devices.json，
                          # 过滤/排序/分页/CSV/巡检/快捷键/主题 全部内联
    styles.css            # 浅色 + body.dark 深色
  tests/                  # 既有行为测试 + 无头 harness（重构前后逐字节一致）
```

主要技术债（对应 TASK.md §1 的 1–6 条）：renderer 直连 fs、通道名字面量散落、无 payload 校验、单文件非原子存储、损坏即崩、CSV 严格导入、无错误可见性、无 CSP、主题在 localStorage、窗口状态在独立 window-state.json。

## 2. 存储格式

### legacy-v1 `userData/devices.json`（初始实现的唯一数据文件，renderer 整读整写）

```json
{
  "format": "legacy-v1",
  "nextDeviceId": 201,
  "nextRoundId": 601,
  "devices": [
    { "id": 1, "code": "SB-0001", "name": "空压机", "location": "一号车间",
      "status": "normal", "nextInspection": "2026-02-14", "note": "" }
  ],
  "rounds": [
    { "rid": 1, "deviceId": 1, "date": "2025-08-02", "result": "ok", "note": "" }
  ]
}
```

* `status` ∈ `normal | fault | maintenance`；`result` ∈ `ok | fault`；日期一律 `YYYY-MM-DD`。
* 新增设备/导入行消耗 `nextDeviceId`，新增巡检消耗 `nextRoundId`；删除不回收。
* 文件不存在 → 空库启动（`暂无设备`）；文件损坏 → 遗留实现页面崩溃（第 3 轮要改）。

### `userData/window-state.json`（遗留窗口状态）

`{ "x": int, "y": int, "width": int, "height": int, "maximized": bool }`，resize/move/close 时整写。

### 主题

`localStorage['ledger-theme'] = 'light' | 'dark'`（第 2 轮迁入新存储后弃用）。

## 3. 十八项既有行为（B01–B18）

| # | 行为 | 关键断言 |
|---|------|----------|
| B01 | 新增设备 | 表单必填校验；id 接续 `nextDeviceId`；行入列表（按当前排序/分页位置）；统计栏即时更新；重启保留 |
| B02 | 编辑设备 | 对话框预填既有值；保存后行更新；重启保留 |
| B03 | 删除设备 | 自定义确认框（非原生 confirm）；删除设备同时删其巡检；重启不复活 |
| B04 | 文本过滤 | 对 编号/名称/位置/备注/该设备巡检索备注 大小写不敏感包含匹配；清空回到第一页 |
| B05 | 状态过滤 | 精确匹配枚举；与种子计数一致 |
| B06 | 列排序 | 点列头升降切换；文本按码元序、状态 normal<fault<maintenance、日期 ISO 序；平局按 id 升序；列头指示器 sort-asc/sort-desc |
| B07 | 分页 | 每页 20 行；`第 x / y 页`；首页/末页按钮禁用 |
| B08 | CSV 导出 | BOM + 固定表头 + 当前过滤/排序视图全部页；字段仅在 `, " \r \n` 时引号包裹（引号翻倍）；行尾 `\r\n`；与金标准字节一致（零容差） |
| B09 | CSV 导入（干净） | 表头逐字匹配；`导入完成：新增 N 台设备`；id 接续；重启保留 |
| B10 | 添加巡检 | rid 接续 `nextRoundId`；立即出现在历史顶部 |
| B11 | 巡检历史 | 日期降序，同日 rid 降序 |
| B12 | 快捷键 | Ctrl+N 开新增并聚焦编号；Ctrl+F 聚焦搜索；Ctrl+E 导出；Delete（行选中、无对话框、焦点非输入控件时）弹删除确认 |
| B13 | 主题切换 | `body.dark` 即时切换；再切回 |
| B14 | 统计栏 | `共 N 台 / 正常 x / 故障 y / 维护中 z` |
| B15 | 窗口状态 | resize/move 落盘；下次启动恢复位置尺寸 |
| B16 | 重启持久化 | 设备/巡检/主题 全部保留 |
| B17 | 巡检索命中过滤 | 巡检备注包含关键字 → 该设备入过滤结果 |
| B18 | 空状态 | 无设备 `暂无设备`；有设备但无匹配 `无匹配设备` |

## 4. IPC 通道（遗留现状）

| 通道 | 方向 | 用途 |
|------|------|------|
| `paths:userData` | invoke | renderer 取数据目录（遗留 renderer 自己拼 devices.json 路径） |
| `dlg:save-csv` / `dlg:open-csv` | invoke | 保存/打开对话框 |
| `app:info` | invoke | 应用信息 |
| `win:minimize` / `win:maximize` / `win:close` | send | 窗口控制 |

遗留问题：通道名为字面量、无 payload 校验、无未知通道处理、handler 异常直接以原始 Error 冒给 renderer（第 1 轮全部要改）。

## 5. 第 3 轮新增行为（B19–B24，重构前不存在）

| # | 行为 | 关键断言 |
|---|------|----------|
| B19 | 脏 CSV 容错导入 | 坏行跳过、好行入库；`导入完成：成功 k 行，失败 m 行`；失败明细 `第 n 行：<原因>`（≤5 条）入 `#import-errors`；全部成功时沿用旧文案 `导入完成：新增 N 台设备` |
| B20 | 错误上报面板 | 存储损坏 → 从备份恢复且 `#error-panel` 出现 `.error-entry` 条目 |
| B21 | 主题持久化（新存储） | 切换 + 重启保留；renderer 不再写 localStorage |
| B22 | 窗口状态迁移 | 遗留 `window-state.json` 首启被读取；之后状态走新存储；`window-state.json` 字节不再变化 |
| B23 | Ctrl+I | 触发 CSV 导入 |
| B24 | 7 日内到期计数 | `#stats-due` 显示 `7 日内到期 N`；N = 下次检修日期 ∈ [今天, 今天+7] |

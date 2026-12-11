# Penguin Go 额度与每日签到插件 (`@penguinharness/penguin-go-dashboard`)

为 PenguinHarness 提供实时显示 **Penguin Go** 账户余额与消耗详情的工作台（Workbench）插件，支持：

1. **通用余额（General Balance）实时显示**：
   - 自动通过当前项目已配置的 `[providers.penguin-go]` 密钥调用本地余额接口（`/api/projects/<project>/models/balance?provider=penguin-go&force=1`）或上游 `/api/me/balance`（`accountUnits / 1e12`），实时展示人民币余额与折合美元金额。
2. **Google 专用余额（Google Dedicated Balance）实时显示**：
   - 连接 `https://go.penguin.ooo` 网页会话后实时读取 `googleCreditUnits / 1e12`，展示永久有效、优先抵扣 Google 模型的专用额度。
3. **今日消耗额度（Today's Consumed Quota）与明细分析**：
   - 实时汇总今日消耗金额（CNY）、今日请求数、今日 Token 总量，以及缓存读取（Cache Read）、缓存写入（Cache Write）、输出生成（Output）三部分费用占比、分模型明细与近 7 日消耗趋势。
4. **每日签到（Daily Check-in）按钮**：
   - 顶部工具栏、Google 专用余额卡片及签到中心均提供一键「每日签到」按钮。
   - 支持通过 **PenguinHarness 内置浏览器** 一键打开 `https://go.penguin.ooo` 登录并自动提取会话 Cookie 完成签到（调用 `POST /api/me/daily-checkin` 并附带 `x-csrf-token`），或在面板中直接配置 `go.penguin.ooo` Session Cookie。

## 目录结构

- `package.json` / `src/index.ts` / `dist/index.js`：PenguinHarness 插件包清单与入口
- `workbenches/penguin-go/`：Workbench 核心实现（已同步部署并热加载至 `agents/default_agent/agent_state/workbenches/penguin-go/`）
  - `package.json`：Workbench 模块与标签页声明（`penguin-go.main`）
  - `index.ts`：Workbench 服务端处理器（提供 `/state`、`/sync`、`/config`、`/checkin` 接口及 `1e12` picoyuan 精度换算）
  - `ui/index.html`、`ui/style.css`、`ui/app.js`、`ui/strings.js`、`ui/icon.svg`：自适应亮色/纯黑暗色主题的前端实时监控面板

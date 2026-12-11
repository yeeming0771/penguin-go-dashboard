# Penguin Go 额度与每日签到插件 (`@penguinharness/penguin-go-dashboard`)

为 **PenguinHarness** 提供实时监控 **Penguin Go** 账户余额、消耗明细与每日签到的工作台（Workbench）插件。

---

## 功能特性

1. **通用余额（General Balance）实时显示**
   - 自动复用当前项目已配置的 `penguin-go` 模型密钥或网页登录态，实时展示人民币余额（精确到小数点后 4 位）及折合美元金额，并提供一键跳转充值入口。
2. **Google 专用余额（Google Dedicated Balance）实时显示**
   - 连接 `go.penguin.ooo` 网页会话后实时同步 `googleCreditUnits`，直观展示仅限 Google 模型使用、永久有效且优先抵扣的专用额度。
3. **今日消耗额度（Today's Consumed Quota）与多维明细**
   - 实时统计北京时间今日 00:00 起的消耗金额（CNY）、请求次数、Token 总量、近 7 日消耗及累计总消耗。
   - 提供今日费用构成可视化进度条（缓存读取 `Cache Read` / 缓存写入 `Cache Write` / 输出生成 `Output`）、分模型消耗明细表与近 7 日每日消耗趋势表。
4. **每日签到与自动每日签到（Auto & Manual Daily Check-in）**
   - **默认开启「自动每日签到」**：每日北京时间（`UTC+8`）`00:00` 刷新资格后，由服务端后台守护定时器（每 10 分钟巡检）与面板实时同步双通道自动完成签到并领取通用额度或 Google 专用额度，支持随时一键开启或关闭。
   - 同时在顶部工具栏、Google 专用余额卡片及右侧签到中心提供手动 **「每日签到」** 按钮，签到成功后自动刷新余额，并在最近签到记录中区分标识 **「自动签到」** 与 **「手动签到」**。

---

## 安装说明

### 1. 安装插件到 PenguinHarness 服务端

#### 方式一：直接通过 GitHub 仓库地址安装（推荐）

在 PenguinHarness 终端或系统命令行中运行：

```bash
penguin plugin install https://github.com/yeeming0771/penguin-go-dashboard
```

#### 方式二：克隆源码到本地安装

```bash
git clone https://github.com/yeeming0771/penguin-go-dashboard.git
cd penguin-go-dashboard
penguin plugin install .
```

> 若此前已安装过旧版本，可添加 `--overwrite` 参数覆盖更新：
> ```bash
> penguin plugin install --overwrite .
> ```

#### 查看已安装插件状态

```bash
penguin plugin list
```

---

### 2. 为智能体（Agent）启用工作台面板

插件安装到服务端插件库后，可通过以下任一方式挂载到智能体：

- **图形界面启用**：打开 PenguinHarness 的 **插件（Plugins）** 页面，找到 **「Penguin Go 额度与每日签到」**，点击 **「安装到智能体（Install on Agent）」** 并选择目标智能体（如 `default_agent`）。
- **命令行启用**（在 PenguinHarness 会话内执行）：
  ```bash
  curl -X POST -H "Authorization: Bearer $PENGUIN_API_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"names":["penguin-go-dashboard"]}' \
    "$PENGUIN_API_URL/api/projects/$PENGUIN_PROJECT_ID/agents/default_agent/plugins"
  ```

---

## 使用说明

### 1. 打开面板

在 PenguinHarness 界面左侧边栏的 **「应用中心」** 或 **「应用 -> Penguin Go 额度面板」** 点击即可打开监控面板。

### 2. 查看通用余额与今日消耗（零配置开箱即用）

- 只要当前 PenguinHarness 项目已配置 Penguin Go 模型，打开面板后无需额外配置即可自动读取项目的 `penguin-go` 密钥，实时展示：
  - **通用余额**与折合美元金额
  - **今日消耗额度**、今日请求次数与今日 Token 总量
  - **今日费用构成**（缓存读取、缓存写入、输出生成）
  - **Penguin Go 模型消耗明细**与**近 7 日每日消耗趋势**

### 3. 连接网页登录态（同步 Google 专用余额 & 每日签到）

由于 Penguin Go 的 **Google 专用余额**（`/api/me/balance`）与 **每日签到**（`POST /api/me/daily-checkin`）需要 `go.penguin.ooo` 的网页登录会话，插件提供三种便捷连接方式：

1. **方式一：通过面板内嵌「内置浏览器一键登录」弹窗（推荐）**
   - 点击面板右侧的 **「在内置浏览器打开 go.penguin.ooo」**、**「内置浏览器登录并签到」** 或 Google 专用余额卡片上的 **「登录同步 Google 余额」** 按钮。
   - 面板内会直接弹出 **「Penguin Go 内置浏览器一键登录」** 窗口（带导航栏、地址栏与「跳转登录页」快捷按钮），无需切换标签页即可在窗口内完成 `go.penguin.ooo` 登录（支持验证码、密码、GitHub、观猹等）。
   - 登录成功后，弹窗将自动提取会话与 Cookie、同步 **Google 专用余额**、自动关闭窗口，并在点击「内置浏览器登录并签到」时自动执行每日签到。
2. **方式二：从本机浏览器导入登录态（含诊断与免关浏览器快速导入）**
   - 点击 **「从本机浏览器导入登录态」** 会打开导入向导弹窗，自动扫描本机 Edge / Chrome / Firefox 及其扩展中的 `go.penguin.ooo` 与 `qying.site`（OAuth 认证中心）登录态并同步到当前项目分区。
   - 若因 Windows 下 Edge/Chrome 正在运行锁定了 Cookie 数据库（`EBUSY`）或启用了 Windows App-Bound Encryption (`v20`)，弹窗会展示具体原因，并提供：
     1. 一键切换到 **内置浏览器窗口直接登录**；
     2. 关闭浏览器后点击 **「重新扫描并尝试导入」**；
     3. **免关闭浏览器快速粘贴**：在已登录的浏览器按 `F12` → `网络 (Network)` → 右键任意请求选择 **「复制 › 复制为 cURL」**，直接粘贴到弹窗输入框即可自动解析并导入登录态。
3. **方式三：手动粘贴 Session Cookie / cURL 或自定义 API Key**
   - 在面板右下角「Penguin Go 网页会话与密钥配置」表单中：
     - **Session Cookie / cURL**：支持直接粘贴浏览器开发者工具「复制为 cURL (cmd / bash)」、「复制为 fetch」、「复制为 PowerShell」或原始 `Cookie` 请求头，点击 **「验证并保存配置」**，即可长期在服务端后台自动同步 Google 专用余额与执行每日签到。
     - **自定义 API Key（可选）**：如需监控其他 Penguin Go 密钥的通用余额，可填入 `ep_...` 格式的 API Key；留空则默认使用当前项目配置的密钥。
   - 点击 **「清除已存凭证」** 可随时移除手动保存的 Cookie 或 API Key。

### 4. 自动每日签到与手动签到

- **自动每日签到（默认开启）**：
  - 在右侧「每日签到与奖励记录」卡片中提供 **「自动每日签到」** 状态栏与一键开关（`开启自动签到` / `关闭自动签到`）。
  - 只要已连接 `go.penguin.ooo` 网页会话（通过内置浏览器一键登录或保存了 Session Cookie），每日北京时间 `00:00` 后：
    1. **服务端后台守护巡检**：即使未打开面板，Workbench 服务端后台每 10 分钟自动检测一次当日签到状态并自动领取；
    2. **面板打开/轮询即触发**：打开面板或轮询同步时，若检测到当日尚未签到，立即通过服务端会话或内置浏览器标签页自动完成签到。
- **手动每日签到**：
  - 也可随时点击顶部导航栏、Google 专用余额卡片或签到中心的 **「每日签到 / 立即签到」** 按钮手动领取当日额度。
- **签到记录与状态**：
  - 签到成功后，按钮状态会更新为 **「今日已签到 ✓」**，底部表格会记录本次领取的通用额度、Google 专用额度及签到方式（`自动签到` / `手动签到` / `已领取`）。
  - 每日签到资格于 **北京时间（UTC+8）00:00** 自动重置。

### 5. 调整实时刷新频率

- 在顶部工具栏右上角的下拉菜单中可随时切换自动刷新周期：**每 5 秒 / 每 15 秒（默认） / 每 30 秒 / 每 60 秒 / 仅手动刷新**。
- 当面板检测到当前账号有正在进行的模型请求（`pendingRequestCount > 0`）时，会自动将刷新间隔提速至 **3 秒**，请求结束后恢复设定频率。
- 也可随时点击 **「↻ 立即刷新」** 按钮手动强制拉取最新余额。

---

## 目录结构

```text
.
├── package.json                      # 插件包元数据与发布清单
├── ifaces.json                       # PenguinHarness 插件接口与组件贡献表
├── src/
│   └── index.ts                      # 插件入口组件声明
├── icon.svg                          # 插件图标
├── README.md                         # 安装与使用说明文档
└── workbenches/
    └── penguin-go/                   # Penguin Go 额度面板 Workbench
        ├── package.json              # Workbench 模块与会话标签页声明
        ├── index.ts                  # Workbench 后端服务（状态持久化、1e12 精度换算、签到代理）
        └── ui/
            ├── index.html            # 面板页面结构
            ├── style.css             # 响应式亮色/纯黑暗色双主题样式
            ├── app.js                # 实时轮询、内置浏览器探针与交互逻辑
            ├── strings.js            # 中英文双语文案
            └── icon.svg              # 工作台图标
```

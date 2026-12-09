# NOTE4 Agent Board · 多 AI Agent 桌面墨水屏状态板

面向 **ZECTRIX NOTE4（4.2 英寸 · 400×300 · 16 灰阶墨水屏）** 的多 AI Agent 实时桌面状态面板与语音提醒服务。

把电脑上正在运行的 **Claude Code**、**Antigravity**（以及任意支持 Hook 的 Agent，如 Codex / Cursor / Gemini CLI）的实时工作状态、工具调用轨迹、套餐剩余配额、DeepSeek 官方消费与余额，以 **16 灰阶自适应卡片布局** 实时推送到桌面墨水屏，并搭配清脆的 **钟琴 + 自然神经语音提示音**，无需切窗口即可一眼掌握所有 Agent 进度。

---

## 面板界面预览

### 1. 自适应 Agent 总控台（首页）

首页会根据当前活跃 Agent 数量自动切换最合适的排版，并利用 16 灰阶建立视觉层次（同时保留描边与矢量符号，兼容 1bit 云端回退）：

| 单 Agent 全宽焦点视图（1/2） | 多 Agent 并行卡片矩阵 · 3 会话（1/3） |
| :---: | :---: |
| ![单 Agent 焦点视图](assets/single-agent.png) | ![3 Agent 并行矩阵](assets/multi-agents-3.png) |
| **全宽展示当前动作与命令 + 最近 4 步轨迹** | **`[CC]` 等待授权整卡黑底反白置顶、`[AGY]` 浅灰底运行态、已完成态自动弱化** |

| 多 Agent 紧凑矩阵 · 4+ 会话（1/3） | 多 Agent 焦点详情页（2/3） |
| :---: | :---: |
| ![4+ Agent 紧凑矩阵](assets/multi-agents-4.png) | ![焦点详情页](assets/detail-page.png) |
| **支持 `[CC]` / `[AGY]` / `[CDX]` 等身份徽标，超出 4 个底栏提示 `+N更多`** | **仅在多 Agent 并行时显示，按确认键循环切换焦点查看 5 步完整轨迹** |

### 2. 动态套餐配额与精准费用页

底栏与用量页会根据当前活跃的 Agent 和模型自动匹配对应套餐，绝不张冠李戴；在该页短按**确认键**可手动在「Gemini 套餐」与「DeepSeek 用量」间切换：

| Google AI Pro · Gemini 套餐配额（AGY） | DeepSeek 费用与官方余额核算（Claude Code） |
| :---: | :---: |
| ![Gemini 套餐配额](assets/gemini-quota.png) | ![DeepSeek 费用与余额](assets/deepseek-cost.png) |
| **5H / 7D 实时剩余进度条 + 重置倒计时 + AGY 近 7 日请求趋势** | **基于官方 `/user/balance` 差值账本精确到分核算 + 充/赠余额拆分** |

<details>
<summary>点击查看：全部空闲时的待机概览页</summary>

![待机概览页](assets/idle-dashboard.png)

</details>

---

## 核心特性

### 1. 多 Agent 统一管理与身份识别
- **内置适配器**：开箱支持 **Claude Code（`[CC]`）** 与 **Antigravity（`[AGY]`）**，并内置 `Codex (CDX)`、`Cursor (CUR)`、`Gemini (GEM)`、`OpenCode (OC)` 徽标映射。
- **零改造开放接入**：任意外部 Agent 或脚本只需向 `POST http://127.0.0.1:8790/hook?event=<事件>&agent=<标识>` 上报 JSON，即可自动获得身份胶囊并纳入总控台。
- **动态页数去重**：
  - **单 Agent / 空闲时（2 页：`1/2` ↔ `2/2`）**：自动隐藏冗余的焦点详情页，上下键直达套餐与用量页；
  - **多 Agent 并行时（3 页：`1/3` → `2/3` → `3/3`）**：总览矩阵 / 焦点详情 / 套餐用量三页各司其职。
- **并发完成不抢屏**：多个 Agent 并行时，其中一个完成（`Stop` / `SessionEnd`）会**保留完成提示音**，但不会切天气屏保盖掉其他仍在运行的 Agent。
- **Antigravity 防刷屏去重**：将 `PreInvocation` 映射为 `AgentThinking` 并按指令去重，避免多步工具调用期间反复被「收到新指令」覆盖真实工具动作。

### 2. 精准套餐配额与费用核算
- **Gemini 套餐实时配额（`agy-quota.mjs`）**：只读解析本机 `AntigravityContextMeter` 的非敏感配额快照，实时显示 `5小时` / `7天` 剩余百分比与重置倒计时。
- **DeepSeek 官方余额差值账本（`balance.mjs`）**：
  - 直接通过 DeepSeek 官方 `/user/balance` 接口实时获取总余额、充值余额与赠送余额；
  - 按自然日（`Asia/Shanghai`）记录余额变动差值，精确核算每日真实消费金额（充值/赠金自动过滤，误差 ≤ ¥0.01），并支持 `POST /balance/calibrate` 一键校准。
- **Claude Code 模型热检测**：按 `mtime` 自动监听 `~/.claude/settings.json`，切换非 DeepSeek 模型时自动停止展示 DeepSeek 余额。

### 3. 美团外卖接单风格自然语音提示音
- 内置重新制作的 16kHz 单声道 16-bit PCM 提示音（`sounds/done.wav`、`sounds/question.wav`、`sounds/needs-you.wav`）：多泛音钟琴前奏 + 微软 Edge 神经语音（`zh-CN-XiaoxiaoNeural`）+ 120Hz 高通去闷与软限幅，专为 NOTE4 小喇叭调校，彻底告别机械电子音。
- 支持自定义替换：将任意 16kHz WAV 放入 `sounds/` 目录即刻生效，无需重启；附带 `mp3-to-wav.mjs` 转换工具。

### 4. 配置化追问交互与权限队列
- **默认不抢屏（配置化开关）**：`askOnPanel` 默认为 `false`，Agent 发起追问（`AskUserQuestion`）时仅播放提示音提醒，0 阻塞直接回 Agent 原生界面回复；如需在面板上用实体键作答，可在 `config.json` 中开启 `"askOnPanel": true`。
- **权限请求串行队列**：支持多会话并发权限确认排队，顶栏明确标注 `[Agent] 项目名`，支持允许 / 总是允许 / 拒绝。

### 5. 高可靠传输与空闲交还
- **双引擎局域网直连（`localpush.mjs` / 官方 Rust SDK `sdkpush.mjs`）**：
  - 默认内置纯 Node.js ZECTRIX LAN v1 UDP 客户端，零 Rust 依赖开箱即用；
  - 可选切换至 **官方 Rust SDK `v0.2.0`**（`sdk-bridge/` + `sdkpush.mjs`），完整支持 3.7.5 固件的设备色板误差扩散抖色、原生 Opus 语音编解码与 **UDP 32343 设备主动连入监听**；
  - 支持局域网不可达时自动降级极趣云推送。
- **工业级稳定性**：修复 UDP 断链竞态导致的悬空 Promise、推图期间防半路断链、空闲释放防重连死循环及全局未捕获异常兜底。
- **空闲自动交还设备**：无活跃 Agent 超过阈值后主动释放远程管理权，让设备回到本地墨卡页，新事件到来时自动秒级接管。

---

## 系统架构

```mermaid
flowchart LR
    CC["Claude Code<br/>(hook.mjs)"] -->|HTTP POST /hook?agent=claude-code| SRV["note4-board 服务<br/>server.mjs (:8790)"]
    AGY["Antigravity<br/>(hook-antigravity.mjs)"] -->|HTTP POST /hook?agent=antigravity| SRV
    EXT["其他 Agent<br/>(Codex / Cursor / 自定义)"] -->|HTTP POST /hook?agent=...| SRV

    SRV -->|状态 JSON| R["render.py<br/>(400x300 16灰阶)"]
    R -->|board.png| PACK["pack.py<br/>(gray16 压缩)"]
    PACK -->|UDP LAN v1 / Opus| NOTE4["ZECTRIX NOTE4<br/>桌面墨水屏"]
    SRV -.->|不可达降级| CLOUD["极趣云 OpenAPI"]
    SRV -->|只读配额| Q["agy-quota.mjs<br/>Gemini 5H/7D"]
    SRV -->|官方余额+差值账本| BAL["balance.mjs<br/>DeepSeek /user/balance"]
```

---

## 快速开始

### 1. 环境要求
- **Node.js** >= 18（推荐 20+）
- **Python** >= 3.9，安装 `Pillow`（`pip install pillow`）
- **ZECTRIX NOTE4**（开启局域网本地推送固件，或准备极趣云 API Key & Device ID）

### 2. 安装与配置

```bash
git clone https://github.com/YyangshuaiS/note4-agent-board.git
cd note4-agent-board
npm install
copy config.example.json config.json
```

编辑 `config.json`，按需填写：
- `deviceIp`：NOTE4 局域网 IP（留空则自动广播发现）
- `localEngine`：局域网推送引擎，`node`（默认，零 Rust 依赖）或 `sdk`（官方 Rust SDK v0.2.0，需先编译 `sdk-bridge/`）
- `apiKey` / `deviceId`：极趣云凭证（可选，仅云端兜底/云端天气需要）
- `python`：安装了 `Pillow` 的 Python 可执行路径（默认 `python`）
- `balance.apiKey`：DeepSeek API Key（可选，用于实时查余额与每日差值记账）

#### 可选：启用官方 Rust SDK（适配 3.7.5+ 固件与 UDP 32343 主动连入）

```bash
cd sdk-bridge
cargo build --release
```

Windows 下若使用 CMake 4.x 编译 `audiopus_sys`，请先设置环境变量 `CMAKE_POLICY_VERSION_MINIMUM=3.5`。编译完成后将 `config.json` 中的 `"localEngine"` 改为 `"sdk"` 并重启服务即可。

### 3. 启动后台常驻服务

Windows 下推荐使用无黑窗后台启动脚本：

```powershell
# 启动或重启常驻服务并检查健康状态
powershell -ExecutionPolicy Bypass -File .\restart.ps1
```

或前台调试运行：

```bash
node server.mjs
```

访问 `http://127.0.0.1:8790/health` 返回 `{"ok":true,...}` 即启动成功。

### 4. 接入 AI Agent

#### 接入 Claude Code
运行自动注入脚本（会自动备份原 `~/.claude/settings.json`）：

```bash
node patch-hooks.mjs
```

#### 接入 Antigravity
在 Antigravity Hooks 配置中，将 `SessionStart`、`PreInvocation`、`PreToolUse`、`PostToolUse`、`Stop` 指向 `hook-antigravity.mjs <EventName>`。

#### 接入任意自定义 Agent
向 `http://127.0.0.1:8790/hook?event=<事件名>&agent=<你的Agent名>` 发送 POST JSON：

```json
{
  "session_id": "my-session-1",
  "cwd": "C:/workspace/my-project",
  "tool_name": "Bash",
  "tool_input": { "command": "npm test" }
}
```
支持事件：`SessionStart` / `UserPromptSubmit` / `AgentThinking` / `PreToolUse` / `PostToolUse` / `Notification` / `PermissionRequest` / `Stop` / `SessionEnd`。

---

## 实体按键与 HTTP 接口

### 实体按键（短按）
| 页面 | 上 / 下键 | 确认键 |
| --- | --- | --- |
| **总控台 / 状态页** | 翻页 | 刷新余额、配额与画面 |
| **焦点详情页（多 Agent）** | 翻页 | 循环切换当前聚焦的 Agent |
| **套餐与用量页** | 翻页 | 切换「Gemini 套餐」↔「DeepSeek 用量」并刷新 |
| **权限/选择覆盖层** | 移动反白光标 | 提交选中项（多选为勾选） |

### 常用 HTTP 控制接口（`http://127.0.0.1:8790`）
- `GET /health`：服务健康检查
- `GET /state`：查看当前完整聚合状态（会话列表、配额、余额、费用、页码）
- `GET /preview`：实时渲染并返回最新 `400×300` PNG 画面
- `POST /push`：立即强制推屏一次
- `POST /page`：`{"index": 0}` 远程切换页面
- `POST /balance/calibrate`：`{"todaySpent": 2.81}` 按官网控制台校准当日消费基线
- `POST /timer` / `DELETE /timer`：`{"minutes": 25, "label": "专注"}` 启动/取消桌面倒计时

---

## 目录说明

```text
note4-agent-board/
├── server.mjs            # 主服务：HTTP 接口、多 Agent 状态机、空闲管理、推屏调度
├── localpush.mjs         # ZECTRIX LAN v1 纯 Node.js UDP 客户端（默认零依赖）
├── sdkpush.mjs           # 官方 Rust SDK 0.2.0 桥接适配器（支持 3.7.5 UDP 32343 主动连入）
├── sdk-bridge/           # Rust NDJSON 桥接源码（封装 zectrix-local-push-sdk）
├── render.py             # 400x300 16 灰阶自适应渲染引擎
├── pack.py               # PNG 转 NOTE4 灰阶压缩打包
├── hook.mjs              # Claude Code Hook 转发器
├── hook-antigravity.mjs  # Antigravity Hook 转发器
├── agy-quota.mjs         # Antigravity Gemini 套餐配额读取器
├── balance.mjs           # DeepSeek 官方余额查询 + 每日余额差值精确账本
├── cost.mjs              # 本地花费统计入口
├── scripts/cost.py       # cc-switch SQLite 按来源/模型精准拆分统计
├── sounds.mjs            # 提示音加载、重采样与内置合成兜底
├── sounds/               # 16kHz 神经语音提示音（done.wav / question.wav）
├── assets/               # README 面板界面预览图
├── config.example.json   # 脱敏配置模板
├── patch-hooks.mjs       # Claude Code Hook 一键注入工具
├── restart.ps1           # Windows 无窗口常驻重启脚本
└── README.md
```

---

## License

MIT

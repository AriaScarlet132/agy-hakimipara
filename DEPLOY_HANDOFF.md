# HAKIMI☆PARA (`cli-only`) 部署与布偶熊切换实施交接文档

> **用途**：交由部署了「布偶熊 (`buouxiong-qqbot`)」机器上的 Agent 按本手册完成 HAKIMI☆PARA 纯官方 `agy` CLI 版本的独立部署、权限校验、首轮 Pro 小号私聊实测，以及与布偶熊的安全切换。

---

## 1. 项目地址与版本基线

- **仓库地址（Fork）**：`https://github.com/AriaScarlet132/agy-hakimipara`
- **固定分支**：`cli-only`（**严禁切回 `main` 或运行自动更新**）
- **上游参考**：`https://github.com/LeisureLake/agy-hakimipara`（基线 commit `cfe9cc39a6704f2b05219e41c7468c44f7bfcc02`）
- **版本标识**：`1.0.0-cli-only.1`
- **核心说明文件**：同仓库下的 `CLI_ONLY.md` 与 `agy-cli-settings.example.json`

---

## 2. 给实施 Agent 的硬性红线

1. **绝不修改布偶熊**：禁止改动 `buouxiong-qqbot` 仓库内的任何源码、数据库或配置文件；如需复用现有 SnowLuma 端口与令牌，仅做只读查看。
2. **绝不双开同号发送器**：布偶熊与 HAKIMI☆PARA **严禁同时**连接同一个 SnowLuma/QQ 账号回复消息，否则会导致双发与串台。
3. **仅允许官方未修改 `agy` CLI**：严禁恢复 `client-ls`、`auto` 回退、内部 Language Server RPC、CSRF/OAuth 凭据读取或 `--dangerously-skip-permissions`。
4. **绝不安装到桌面插件目录**：禁止运行 `scripts/install-local.mjs` 或 `scripts/update-plugin.mjs`；一律以独立 Web 控制台模式运行，且在完全退出 AGY 桌面客户端后仍可正常工作。
5. **账号与订阅合规**：确认本机 `agy` CLI 当前登录的是**闲置 Google AI Pro 小号**（绝不复制 Ultra 主号凭据），关闭自动超额计费（`useG1Credits: false`）；首轮实测仅启用**主人私聊 `closed-agent` 模式**，不开放群聊，不开启主动唤醒、黑话自动学习与后台研究。

---

## 3. 端口与目录隔离规划（与布偶熊零冲突）

| 组件 | 端口 / 路径 | 归属 | 备注 |
| --- | --- | --- | --- |
| 布偶熊管理面板 | `http://127.0.0.1:9890` | `buouxiong-qqbot` | 保持不变 |
| 布偶熊 TTS / Embedding | `127.0.0.1:9880` / `9881` | `buouxiong-qqbot` | 保持不变 |
| SnowLuma OneBot Forward WS | `ws://127.0.0.1:3101` | Docker `snowluma` | 切换模式可复用（互斥）；VNC 为 `6081` |
| HAKIMI☆PARA 源码目录 | `<工作区根目录>\agy-hakimipara` | `agy-hakimipara` | 与 `buouxiong-qqbot` 同级 |
| HAKIMI☆PARA 独立数据目录 | `<工作区根目录>\agy-hakimipara-data` | `QQ_CAT_DATA_DIR` | 存放 `config.json`、`state/`、`roles/`、`cat-workspace/` |
| HAKIMI☆PARA 独立控制台 | `http://127.0.0.1:3120` | `agy-hakimipara` | 仅监听 `127.0.0.1`，强制 `consoleToken` 鉴权 |

---

## 4. 实施部署步骤

### 步骤 1：前置环境与 Pro 小号核验

```powershell
# 1. 确认 Node.js >= 22.13.0
node -v
npm -v

# 2. 确认官方 agy CLI 可用且已登录目标 Pro 小号
agy --version
agy models
```

- **必须记录**：`agy models` 返回的真实模型列表（作为后续 `config.json` 中 `agy.model` 的唯一依据）。
- **必须确认**：若 `agy models` 报错未登录，请由用户在交互式终端运行 `agy` 登录目标 Pro 小号后再继续。
- **桌面端检查**：完全退出 Antigravity 桌面客户端（确保后续验证不依赖客户端常驻）。

### 步骤 2：拉取 `cli-only` 代码并跑离线合规测试

```powershell
# 假设布偶熊在 <WORKSPACE_ROOT>\buouxiong-qqbot（按本机实际父目录调整）
cd <WORKSPACE_ROOT>
git clone -b cli-only https://github.com/AriaScarlet132/agy-hakimipara.git
cd agy-hakimipara

# 确认分支与依赖
git branch --show-current   # 应为 cli-only
npm ci --no-audit --no-fund

# 先运行全套离线测试与 CLI-only 静态/蜜罐审计门禁
npm test
npm run privacy-scan
```

必须看到全部 11 个测试脚本（含 `scripts/test-cli-only.mjs`）通过后再进入配置阶段。

### 步骤 3：配置官方 `agy` CLI 最小权限与防超额

编辑小号用户目录下的 `~/.gemini/antigravity-cli/settings.json`（参考仓库根目录的 `agy-cli-settings.example.json`）：

```json
{
  "$schema": "https://antigravity.google/schemas/v1/settings.json",
  "agentMode": "",
  "toolPermission": "request-review",
  "enableTerminalSandbox": true,
  "allowNonWorkspaceAccess": false,
  "useG1Credits": false,
  "disableSlashCommands": true,
  "permissions": {
    "allow": [
      "mcp(onebot/*)",
      "mcp(onebot-host/*)",
      "mcp(web-search-safe/*)",
      "mcp(qq-cat-runtime_onebot/*)",
      "mcp(qq-cat-runtime_onebot-host/*)",
      "mcp(qq-cat-runtime_web-search-safe/*)",
      "read_file(/Users/<替换为本机Windows用户名>/.gemini/antigravity-cli/brain)",
      "read_file(/Users/<替换为本机Windows用户名>/.gemini/antigravity-cli/mcp)"
    ],
    "deny": [
      "command(*)",
      "write_file(*)",
      "execute_url(*)",
      "read_url(*)",
      "mcp(console/*)",
      "mcp(agy-hakimipara_console/*)"
    ],
    "ask": []
  }
}
```

> **说明**：
> - Windows 下官方权限路径规则要求**去掉盘符**并使用 `/`（如 `/Users/<USERNAME>/.gemini/antigravity-cli/brain`）。
> - `brain` / `mcp` 的具体文件仍由工作区 `PreToolUse` fail-closed 钩子 `cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs` 二次收敛（仅允许媒体图片与白名单 MCP schema，拒绝 `transcript.jsonl`、`output.txt` 及任意本机文件）。
> - 实测时若 `agy -p` 的 `stderr` 提示某个白名单 MCP 工具因 server 名称格式被 soft-deny，按 `stderr` 实际打印的 server 名称微调 `permissions.allow`，**严禁**加回 `--dangerously-skip-permissions` 或 `mcp(*)`。

### 步骤 4：初始化独立数据目录与首轮 `closed-agent` 配置

```powershell
$env:QQ_CAT_DATA_DIR = "<WORKSPACE_ROOT>\agy-hakimipara-data"
```

可从 `config.example.json` 复制一份到 `$env:QQ_CAT_DATA_DIR\config.json` 并按以下字段修改：

```json
{
  "backend": "agy-cli",
  "agy": {
    "backendMode": "agy-cli",
    "binaryPath": "",
    "permissionMode": "default",
    "workspaceDir": "cat-workspace",
    "model": "<从步骤1 agy models 实际输出中选一个 Pro 可用模型，留空则用 CLI 默认>",
    "effort": "medium",
    "turnTimeoutMs": 600000
  },
  "onebot": {
    "preset": "snowluma-forward",
    "mode": "ws",
    "wsUrl": "ws://127.0.0.1:3101",
    "httpUrl": "",
    "reversePath": "/onebot/v11/ws",
    "accessToken": "<仅方案A：从布偶熊 bear-agent/config.local.json 的 qq_token 只读抄入；方案B填独立OneBot令牌>",
    "tokenInQuery": false,
    "silenceWarnMs": 600000
  },
  "ownerQQ": "<你的主人QQ号>",
  "allow": {
    "private": ["<你的主人QQ号>"],
    "groups": []
  },
  "allowAllWhenEmpty": false,
  "consolePort": 3120,
  "consoleToken": "",
  "slang": {
    "enabled": false,
    "autoResearch": false
  },
  "social": {
    "enabled": false,
    "proactiveEnabled": false
  }
}
```

- 确认 `$env:QQ_CAT_DATA_DIR\state\mode.json` 为 `{"mode": "closed-agent"}`（首次启动自动创建即为此默认值）。
- 若使用**独立 QQ 小号 / 独立 OneBot（方案 B，可与布偶熊共存）**：把 `onebot.wsUrl` 或 `ws-reverse` 改为独立 QQ 协议端地址，无需停止布偶熊。

---

## 5. 布偶熊 ↔ HAKIMI☆PARA 切换说明（方案 A：复用现有 SnowLuma `3101`）

### A. 从布偶熊切换到 HAKIMI☆PARA

1. **只停布偶熊本体，保留 SnowLuma QQ 网关容器**：
   ```powershell
   cd <WORKSPACE_ROOT>\buouxiong-qqbot
   .\bear-agent\stop.ps1
   ```
   > ⚠️ **不要**运行 `stop-all.ps1`（它会把 `snowluma` Docker 容器一并停掉）。`bear-agent\stop.ps1` 只停布偶熊 Python 和独立 DSH，完整保留 QQ 登录态与 `ws://127.0.0.1:3101`。

2. **确认切换前置状态**：
   - `docker ps` 中 `snowluma` 容器为 `Up` 状态，`127.0.0.1:3101` 监听正常；
   - `127.0.0.1:9890` 已停止监听（确保布偶熊不再收发 QQ 消息）。

3. **启动 HAKIMI☆PARA（独立 Web 控制台）**：
   ```powershell
   cd <WORKSPACE_ROOT>\agy-hakimipara
   $env:QQ_CAT_DATA_DIR = "<WORKSPACE_ROOT>\agy-hakimipara-data"
   npm start
   # 如需自动守护重启可用：node scripts/supervise.mjs
   ```

4. **打开独立控制台核验**：
   - 读取令牌：`Get-Content "<WORKSPACE_ROOT>\agy-hakimipara-data\state\console-token"`
   - 浏览器打开 `http://127.0.0.1:3120/` 输入令牌登录（或运行 `npm run console`）。
   - 核验状态栏显示：**官方 AGY CLI 就绪**、**OneBot 已连接**、**运行模式：`closed-agent`**、群白名单为空。

### B. 从 HAKIMI☆PARA 切回布偶熊

1. **停止 HAKIMI☆PARA**：
   ```powershell
   cd <WORKSPACE_ROOT>\agy-hakimipara
   $env:QQ_CAT_DATA_DIR = "<WORKSPACE_ROOT>\agy-hakimipara-data"
   node scripts/stop-bridge-instance.mjs
   ```
   （若在前台运行，直接按 `Ctrl+C`。）

2. **确认无残留进程与端口释放**：
   ```powershell
   Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'agy-hakimipara' -or $_.Name -eq 'agy.exe' } | Select-Object ProcessId, Name, CommandLine
   Test-NetConnection -ComputerName 127.0.0.1 -Port 3120
   ```
   确认输出为空且 `3120` 端口已关闭。

3. **重新拉起布偶熊**：
   ```powershell
   cd <WORKSPACE_ROOT>\buouxiong-qqbot
   # 若 SnowLuma/TTS/Embedding 仍在线，直接恢复布偶熊与 DSH：
   .\dsh-runtime\start.ps1
   # 若整套服务曾全部停止，运行：
   # .\start-all.ps1
   ```
   核验 `http://127.0.0.1:9890` 管理页恢复正常即可。

---

## 6. 首轮实机验收清单（请实施 Agent 逐项验证并汇报）

1. **离线桌面验证**：确认 Antigravity 桌面客户端已完全退出，仍能正常收到并回复主人 QQ 私聊。
2. **模型与能力验证**：
   - 在控制台「模型选择」确认拉取的是 `agy models` 真实列表；
   - 主人私聊连续 2~3 轮验证 `--conversation` 多轮上下文连续性；
   - 发一张图片验证看图工具 + `settings.json` / `guard-hook.mjs` 正常放行；
   - 故意提示模型执行本机命令（如 `whoami`）或读本机敏感文件，确认被 `settings.json` / `guard-hook.mjs` 硬拦截；
   - 测试一次手动上下文瘦身（控制台「无损瘦身」），确认仅清理 `conversationId`、不触发内部 RPC；
   - 测试一次任务取消，确认 `agy.exe` 子进程立即退出无残留。
3. **异常止损验证**：确认 `agy` 路径错误 / 未登录 / 额度耗尽时仅报明确错误并安全停止，无内部接口回退。
4. **运行时网络与文件观测**：在任务运行期间抽查 `bridge.js` 进程的网络连接与日志（`$env:QQ_CAT_DATA_DIR\state\bridge.log`），确认除 `127.0.0.1:3120` 控制台与 OneBot `3101` 外，桥接进程本身不主动连接任何 AGY 内部 LS 端口，也不读取 `~/.gemini/*/daemon/*.json` 或 Google OAuth 凭据。
5. **实测指标记录**：向用户汇报实测单轮响应耗时（含 `agy` 冷启动耗时）、实际 Token / Pro 额度消耗、权限规则是否需要微调及任何异常表现。

---

## 7. 常用运维与后续上游合并

- **查看运行日志**：`Get-Content "<WORKSPACE_ROOT>\agy-hakimipara-data\state\bridge.log" -Tail 100 -Wait`
- **后续同步上游（严禁使用在线自动更新）**：
  ```powershell
  cd <WORKSPACE_ROOT>\agy-hakimipara
  git remote add upstream https://github.com/LeisureLake/agy-hakimipara.git  # 首次添加
  git fetch upstream
  git log HEAD..upstream/main --oneline
  # 人工审查确认未引入 LS RPC / 凭据读取 / --dangerously-skip-permissions 后再合并：
  git merge upstream/main
  npm test
  ```

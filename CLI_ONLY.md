# HAKIMI☆PARA — 纯官方 `agy` CLI 合规分支 (`cli-only`)

本分支基于上游 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara) commit `cfe9cc39a6704f2b05219e41c7468c44f7bfcc02` 进行最小必要改造，仅通过官方未修改的 `agy` CLI headless print 模式调用完整 Antigravity Harness。

## 核心硬性边界

- **仅官方 CLI**：彻底删除 `src/client-ls-runner.js` 及所有 `client-ls` / `auto` 引擎与回退路径；CLI 缺失、未登录或额度耗尽时直接报错止损。
- **零内部 RPC / 凭据读取**：不访问任何 `LanguageServerService` / `ConversationService` / `RefreshMcpServers` RPC，不读取桌面客户端 `daemon/*.json`、`csrfToken`、`transcript_full.jsonl` 或 Google OAuth 凭据。
- **真实模型列表**：仅通过 `agy models` 获取当前账号实际可用模型，获取失败时明确提示不可用，不再回退内置假名单。
- **权限与安全守卫**：移除 `--dangerously-skip-permissions`，改用官方 `settings.json` 细粒度 `permissions.allow` / `permissions.deny` 与工作区 `PreToolUse` fail-closed 钩子（`cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs`）。
- **禁用未经审核的自动更新**：固定 `cli-only` 分支，禁用控制台和脚本的一键覆盖更新。
- **独立 Web 控制台**：默认仅监听 `127.0.0.1` 并强制 `consoleToken` 鉴权，不依赖 AGY 桌面客户端常驻。

## 首次部署与权限配置（在已登录 Pro 小号的机器上）

1. **确认官方 `agy` CLI 已安装且已登录目标 Pro 小号**
   ```powershell
   agy --version
   agy models
   ```
2. **配置小号专属 `~/.gemini/antigravity-cli/settings.json`**
   - 参考仓库根目录的 [agy-cli-settings.example.json](./agy-cli-settings.example.json)。
   - 保持 `"useG1Credits": false`（关闭 AI Credits 超额计费）。
   - 如需在 headless 模式下读取会话下载的 QQ 图片或 MCP Schema，请按官方路径规范（Windows 去掉盘符并将 `\` 改为 `/`）把以下只读规则加入 `permissions.allow`（具体文件白名单仍由 `guard-hook.mjs` 强制限制为图片与白名单 schema，拦截日志与任意本机文件）：
     - `read_file(/Users/<你的用户名>/.gemini/antigravity-cli/brain)`
     - `read_file(/Users/<你的用户名>/.gemini/antigravity-cli/mcp)`
3. **准备独立数据目录与安全配置**
   ```powershell
   $env:QQ_CAT_DATA_DIR = "D:\hakimipara-pro-data"
   ```
   首次启动会自动初始化 `config.json` 与 `state/mode.json`（默认 `closed-agent` 模式，关闭主动唤醒、黑话自动学习与后台研究）。请在 `config.json` 中填入：
   - `ownerQQ`: 你的主人 QQ 号
   - `allow.private`: `[你的主人 QQ 号]`，`allow.groups`: `[]`
   - `consolePort`: 独立本地端口（如 `3120` 或自定义未占用端口）
   - `agy.model`: 从 `agy models` 实际输出中选择一个 Pro 小号可用模型（留空则使用 CLI 默认模型）
   - `onebot`: 对接你的 OneBot v11 协议端

## 启动、停止与查看日志

- **启动（独立 Web 控制台 + 桥接）**：
  ```powershell
  $env:QQ_CAT_DATA_DIR = "D:\hakimipara-pro-data"
  npm start
  ```
  或使用内置守护脚本：
  ```powershell
  $env:QQ_CAT_DATA_DIR = "D:\hakimipara-pro-data"
  node scripts/supervise.mjs
  ```
- **打开独立 Web 控制台**：
  控制台令牌自动保存在 `$env:QQ_CAT_DATA_DIR\state\console-token`，浏览器访问 `http://127.0.0.1:<consolePort>/` 并输入令牌（或运行 `npm run console`）。
- **停止**：
  在前台按 `Ctrl+C`，或执行：
  ```powershell
  $env:QQ_CAT_DATA_DIR = "D:\hakimipara-pro-data"
  node scripts/stop-bridge-instance.mjs
  ```
- **查看日志**：
  查看 `$env:QQ_CAT_DATA_DIR\state\bridge.log`（或标准输出日志）以及控制台的「实时围观」与「Token 用量」页。

## 后续合并上游更新方式

```powershell
git fetch upstream
git log HEAD..upstream/main --oneline
# 人工审查变更，确认无新增内部 LS RPC、凭据读取或自动更新后：
git merge upstream/main
npm test
```
必须确保 `npm test`（含 `scripts/test-cli-only.mjs` 全仓静态与运行时合规门禁测试）全部通过后再上线。

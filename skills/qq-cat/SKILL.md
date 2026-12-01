---
name: qq-cat
description: 打开和管理 AGY哈基米控制台 插件（作者：Bilibili 陆嘉静；支持 NapCat / SnowLuma / OpenQQ / Lagrange / LLOneBot 等 OneBot v11 协议机器人的客户端内置管理台、群聊白名单、角色卡与实时围观面板）。当用户提到打开 AGY哈基米控制台、在反重力养猫、打开 QQ 猫猫面板、配置 OneBot 机器人、检查 QQ 桥接状态时激活此技能。
---

# AGY哈基米控制台 指南（作者：Bilibili 陆嘉静）

本插件通过内置常驻 Sidecar (`antigravity-qq-cat/cat_studio`) 在后台运行 OneBot v11 ↔ Antigravity CLI 桥接服务，并在客户端右侧辅助面板（Aux Pane）直接渲染完整的可视化管理界面。

## 1. 在客户端内一键打开面板（三种永不失联入口）

1. **客户端左侧主导航栏全屏入口（最推荐）**：启用插件后，客户端最左侧主栏直接常驻 **「QQ 猫猫控制台」** 图标，点击即可全屏打开完整控制台（不依赖任何聊天窗口状态）。
2. **在对话中直接唤起面板**：调用 `antigravity-qq-cat_console` MCP 服务的 `open_qq_cat_console` 工具，或在回复中向用户提供胶囊链接：
   ```markdown
   [QQ 猫猫控制台](sidecar://antigravity-qq-cat/cat_studio/)
   ```
3. **系统浏览器免密全屏打开**：点击面板右上角的 `🌐` 按钮，或运行仓库根目录的 `打开猫猫控制台.bat`（`npm run console`）。

## 2. 运行时数据与配置位置

- **插件用户数据目录**：`~/.gemini/antigravity-qq-cat/`
  - `config.json`：OneBot 连接模式（`ws-reverse` / `ws` / `hybrid`）、端口、白名单与仿真参数（注意：不要在公开对话或提交中回显 `accessToken` 或 `consoleToken` 明文）。
  - `roles/`：自定义猫猫人格卡 Markdown。
  - `cat-workspace/`：带 `PreToolUse` 安全守卫的隔离聊天工作区。
  - `state/`：会话映射、黑话库、表情收藏与用量账本。
- **默认反向 WebSocket 接入地址**：`ws://127.0.0.1:3120/onebot/v11/ws`（具体端口以 `config.json` 的 `consolePort` 为准）。

## 3. 常见接入指引

1. 点击 `[QQ 猫猫控制台](sidecar://antigravity-qq-cat/cat_studio/)` 打开右侧面板，切到 **「🔌 机器人接入」** 页。
2. 选择对应的 OneBot v11 框架预设卡片（推荐 **NapCatQQ · 反向 WebSocket** 或 **LLOneBot / Lagrange**）。
3. 复制面板显示的反向 WebSocket 地址填入机器人框架的网络配置中，保存后在面板内一键勾选要开启的 QQ 群与管理员 QQ 即可开始养猫！

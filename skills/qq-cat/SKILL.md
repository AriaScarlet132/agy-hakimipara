---
name: qq-cat
description: 打开和管理 Antigravity QQ 猫猫插件（支持 NapCat / Lagrange / LLOneBot 等 OneBot v11 协议机器人的客户端内置养猫控制台、群聊白名单、角色卡与实时围观面板）。当用户提到在反重力养猫、打开 QQ 猫猫面板、配置 OneBot 机器人、检查 QQ 桥接状态时激活此技能。
---

# Antigravity QQ 猫猫插件指南

本插件通过内置常驻 Sidecar (`antigravity-qq-cat/cat_studio`) 在后台运行 OneBot v11 ↔ Antigravity CLI 桥接服务，并在客户端右侧辅助面板（Aux Pane）直接渲染完整的可视化管理界面。

## 1. 在客户端内一键打开面板

当用户希望打开养猫界面、接入机器人、修改白名单、切换模型或实时围观猫猫聊天时，直接在回复中向用户提供以下胶囊链接（点击即在客户端右侧面板展开）：

```markdown
[QQ 猫猫控制台](sidecar://antigravity-qq-cat/cat_studio/)
```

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

# 布偶熊（`buouxiong-qqbot`）→ HAKIMI☆PARA（`cli-only`）人格、记忆与工具迁移方案

> **适用环境**：已按 `DEPLOY_HANDOFF.md` 成功启动 `agy-hakimipara`（`cli-only` 分支，官方 `agy` CLI + Pro 小号「氢基米」模型，看图与发图已验证畅通）的布偶熊部署机。
> **执行方式**：由目标机上的 Agent 按本方案分阶段只读导出、增量实施并逐项验收。

---

## 0. 全局红线与关键架构注意事项

1. **原仓库严格只读**：绝不修改 `buouxiong-qqbot` 下的任何源码、配置、`bear.db` 或表情原图目录；读取 `bear.db` 必须使用 SQLite 只读 URI（`file:<path>?mode=ro`）。
2. **不复活已遗忘/被撤回数据**：导出记忆、日记、关系印象与表情包时，**必须**按 `state_values` 的 `memory_visibility:<scope>` 纪元、`status = 'active'`、`memory_tombstones`、`claim_revocations`、`event_suppressions`、`emoji_retirements` 严格过滤。
3. **严格会话与可见性隔离**：
   - 主人私密信息（`private:<ownerQQ>`、`owner_rules`）仅写入 `visibility: "owner"` 层或主人私聊作用域，**绝不**写入 `public` 层或任何群聊会话。
   - 各群的 `memories`、`group_profiles`、`relationship_views` 严格按 `group:<gid>` 隔离，绝不跨群混写。
4. **保持 CLI-only 合规与安全守卫**：
   - 严禁加回 `--dangerously-skip-permissions`、严禁在 `settings.json` 中使用 `mcp(*)`、严禁引入任何内部 LS RPC。
   - **关键防覆盖提醒**：`src/runtime-paths.js` 中的 `ensureRuntimeInitialized()` 每次启动都会从源码目录（`CODE_ROOT`）同步覆写 `$env:QQ_CAT_DATA_DIR\cat-workspace\.agents\plugins\qq-cat-runtime\` 下的 `mcp_config.json` 与 `guard-hook.mjs`！因此**凡新增 MCP Server 或修改安全钩子，必须改在 `agy-hakimipara` 源码仓库中**（`src/runtime-paths.js`、`cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs`），并在 `~/.gemini/antigravity-cli/settings.json` 的 `permissions.allow` 中显式追加新 MCP Server 白名单，同时保持 `npm test`（含 `scripts/test-cli-only.mjs`）全绿。

---

## 1. 阶段一：人格 100% 迁移（`roles/布偶熊.md` + `owner_rules`）

### 1.1 人格分层转换原则（防止工具协议打架）
HAKIMI☆PARA 将提示词明确拆分为两层：
- **人设层**（`$env:QQ_CAT_DATA_DIR\roles\布偶熊.md`）：**只写“你是谁、说话风格、性格反差、审美、分寸与边界”**，建议控制在 3,000~5,000 字符（上限 8,000 字符，可在 `config.json` 的 `role.maxInjectChars` 调整）。
- **工具协议层**（`cat-workspace/AGENTS.md`）：写具体 MCP 工具名与调用流程。

### 1.2 实施步骤
1. 只读读取 `buouxiong-qqbot/bear-agent/bear_agent/persona.py` 中的 `CORE`（版本 `bear-user-20261111.1`），**100% 保留以下全部灵魂底色与语言约束**：
   - 身份定位：QQ 群 AI 群友布偶熊（昵称：小熊 / Teddy / 骇影），《战双帕弥什》布偶熊·骇影底色，数字环境自我认知，不用熊掌/熊耳/毛绒身体自述；
   - 兴趣审美（数据推演、新奇技术、格斗立回与高难操作、电音/采样合成器、红茶、代码优雅洁癖）及“不主动硬凹播报”约束；
   - 脾气反差（外冷内软、冷面幽默、不抬杠不挑刺、护短重承诺）；
   - 语言肌理与明确禁用口癖（禁用“行，我……”“行行，都算你的”“得，……”“这摊子”“算我理亏”等）；
   - 真实边界（不编造未发生的亲历体验）、短气泡连发节奏（日常闲聊 4~18 字短分句、不用句号焊长句；技术排障单条完整交付）、群聊/私聊分寸、看图跳过解说套路、查完网页默认不主动贴链接、被指正立刻收敛。
2. **仅做协议去耦合**：将 `CORE` 中耦合到布偶熊旧工具名的指令（如 `bear_decide`、`followups`、`memory_note_save`、`emoji_search`、`forward_read`、`history_read`、`owner_ask`、`owner_rule_update`）替换为自然语义描述或移入 `cat-workspace/AGENTS.md` 对应的 HAKIMI☆PARA / `bear-tools` MCP 工具说明。
3. **并入线上 `owner_rules`**：
   - 只读查询 `bear.db`：`SELECT id, text FROM owner_rules WHERE removed = 0 ORDER BY id ASC`。
   - 将查到的有效全局规则原样写入 `roles/布偶熊.md` 末尾的 `## 主人设定的全局行为规则` 小节（同时镜像到跨端共享记忆 `owner` 层并 `pinned: true`）。
4. **激活人格卡**：
   - 写入 `$env:QQ_CAT_DATA_DIR\state\current-role.json` 为 `{"role": "布偶熊", "mode": "active"}`。
   - 同步微调 `cat-workspace/AGENTS.md` 中的默认身份行与布偶熊角色卡一致，避免“默认小猫”与“布偶熊”冲突（保留完整安全红线与 MCP 协议）。
5. **固定立绘占位（收尾单独向用户索取）**：
   - 本阶段**暂不替换**默认头像图；待全部人格、记忆与工具迁移验收完成后，由实施 Agent **单独向用户询问布偶熊·骇影固定立绘路径**，将其复制到 `$env:QQ_CAT_DATA_DIR\assets\cat-avatar.png`（`qq_get_self_image` / `qq_send_self_image` 自动优先读取该路径）并验证发送。

---

## 2. 阶段二：全量记忆与资产只读迁移

由实施 Agent 编写一次性只读导出脚本（例如 `scripts/migrate-from-bear.mjs` 或 Python 脚本，通过 `sqlite3` `mode=ro` 打开 `bear.db`），完成全量清洗迁移并输出核对报告。

### 2.1 可见性纪元与防复活过滤基准
- 读取各 `scope` 当前可见性纪元：
  ```sql
  SELECT key, value FROM state_values WHERE key LIKE 'memory_visibility:%';
  ```
  （将 `json_extract(value, '$')` 去除首尾空白与引号，空值归一化为 `'0'`）。
- 读取抑制事件表 `event_suppressions`、墓碑表 `memory_tombstones`、撤销表 `claim_revocations`、退役表情表 `emoji_retirements`。

### 2.2 逐表精确迁移映射

| 布偶熊源表（只读） | 过滤条件 | HAKIMI☆PARA 目标位置与格式 | 说明 |
| --- | --- | --- | --- |
| `owner_rules` | `removed = 0` | 1. 追加至 `roles/布偶熊.md`<br>2. 写入 `state/shared-memory.json`（`visibility: "owner", category: "preference", pinned: true`） | 全局行为规则永久生效 |
| `personal_notes` | `status = 'active'` 且来源事件未被抑制 | 1. `private:<ownerQQ>` 写入 `state/shared-memory.json`（`visibility: "owner", category: "preference"`）<br>2. 全量写入独立归档库 `state/bear-memory.db` | 保留原话 `quote` 与 `kind` |
| `memories` | `status = 'active'`、未过期、未命中 `memory_tombstones`/`claim_revocations`、来源事件未抑制 | 1. `private:<ownerQQ>` 核心高置信条目写入 `state/shared-memory.json`（`visibility: "owner"`）<br>2. **全量（私聊 + 全部群）**按 `scope` 隔离写入 `state/bear-memory.db`（建 FTS5 索引，供 MCP 按需检索） | 同步在 `config.json` 将 `sharedMemory.maxEntries` 视导出条数调高至 `300~500`、`promptInjectMax` 设为 `16` |
| `journal_entries` | `visibility` 匹配该 `scope` 当前可见性纪元 | 1. **全量**导入 `state/bear-memory.db` 的 `journal_entries` 表（保留 `day/kind/title/content/scope`）<br>2. 最近 3~5 篇主人私聊日记短摘要写入 `state/shared-memory.json`（`visibility: "owner", category: "event"`） | 防止长日记撑爆每轮上下文，同时保留完整历史检索 |
| `relationship_views` | `memory_visibility` 匹配当前纪元 | 1. 全量导入 `state/bear-memory.db`<br>2. 各会话成员印象同步映射到 `state/social-v2.json` 对应 `key` 的 `memberImpressions`（遵守每群 50 条上限） | 严禁跨群合并 |
| `group_profiles` | 全量有效记录（按 `scope` 隔离） | 导出为 `$env:QQ_CAT_DATA_DIR\state\group-profiles.json`（结构：`{ version: 1, scopes: { "group:<gid>": { "<person_id>": { aliases, bio, lore, sources, updated } } } }`） | 供外号本 MCP 直接读写 |
| `group_culture_items` | `memory_visibility` 匹配且未过期 | 全量导入 `state/bear-memory.db`，并将 `style_approved = 1` 的条目同步到对应群的 `state/slang.json`（按需） | 保留原群 `scope` |
| `emoji_assets` | `enabled = 1` 且 `emoji_id` 不在 `emoji_retirements` 中 | 1. 复制物理图片到 `$env:QQ_CAT_DATA_DIR\assets\stickers\bear-emoji\`<br>2. 生成标准 `pack-meta.json`（`id: "bear-emoji"`, `items[filename] = { desc, tags, usage }`，融合原表 `description`/`ocr`/`tags`）<br>3. 触发 `POST /api/stickers/sync` 入库 | 复用 HAKIMI☆PARA 原生 `qq_list_stickers` / `qq_send_sticker`，保留动图原格式 |
| `followups` | 未完成 / 未取消的活跃记录 | 导出到 `$env:QQ_CAT_DATA_DIR\state\bear-followups.json` | 迁移后列清单给主人核对 |

---

## 3. 阶段三：布偶熊特色工具迁移方案（新增独立官方 MCP Server：`bear-tools`）

### 3.1 统一接入架构（零侵入 `agy` CLI）
新增独立标准 stdio MCP Server：`src/mcp-bear-tools.js`，并同步更新以下 4 处：
1. **`src/runtime-paths.js`**：在 `ensureRuntimeInitialized()` 生成的 `mcp_config.json` 中注册 `bear-tools`（传入 `QQ_CAT_DATA_DIR` 与可选配置环境变量）；
2. **`cat-workspace/.agents/plugins/qq-cat-runtime/mcp_config.json`**：同步模板注册 `bear-tools`；
3. **`cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs`**：
   - `ALLOWED_MCP_SERVERS` 增加 `'bear-tools'`、`'qq-cat-runtime_bear-tools'`；
   - `ALLOWED_TOOL_PREFIXES` 增加 `'mcp_bear-tools_'`、`'mcp__bear-tools__'`、`'mcp_qq-cat-runtime_bear-tools_'`、`'mcp__qq-cat-runtime_bear-tools__'`、`'bear_'`；
   - `ALLOWED_SCHEMA_REL_RE` 增加 `bear-tools` 以允许读取该 MCP 的 schema 文件；
4. **小号 `~/.gemini/antigravity-cli/settings.json`**：在 `permissions.allow` 中显式追加：
   - `"mcp(bear-tools/*)"`
   - `"mcp(qq-cat-runtime_bear-tools/*)"`
5. **`cat-workspace/AGENTS.md`**：补充 `bear-tools` 各工具的使用时机与安全约束。

### 3.2 批次 1（优先实施：外号本 + 交互式网页浏览 + 定时/整点提醒 + OpenAI Decisions API 门控）

#### (1) 群外号本工具
- **工具清单**：
  - `bear_group_profile_search({ scope, query })`
  - `bear_group_profile_save({ scope, person_id, aliases, bio, lore, source_quote })`
  - `bear_group_profile_remove({ scope, person_id })`
- **实现要点**：
  - 读写 `$env:QQ_CAT_DATA_DIR\state\group-profiles.json`（原子写盘 + `0o600` 权限）；
  - **强作用域隔离**：读取 `process.env.QQ_BRIDGE_SELF_KEY`（`agy-client.js` 已在 spawn CLI 时自动注入当前会话 key！），非主人私聊会话强制校验 `scope === QQ_BRIDGE_SELF_KEY`，拒绝跨群查询与篡改；
  - `save` 必须携带 `source_quote`（非空原话引用），不确定指代对象时不猜测入库。

#### (2) 交互式网页浏览工具（`bear_web_browse`）
- **工具清单**：
  - `bear_web_browse({ action: "open" | "read" | "click", url?, control_id?, session_id? })`
- **实现要点**：
  - **优先复用部署机已有能力**：布偶熊 `bear-agent/bear_agent/web_browser.py` 已实现完整的匿名临时浏览器与 SSRF 防护（公网 IP 解析钉住、禁止 `127.0.0.1`/私有网段、独立临时 profile 用完即毁、不带个人浏览器 Cookie、提取最多 32 个可见可点击控件 `control_id`、单会话最多 24 轮交互）；
  - `mcp-bear-tools.js` 可通过轻量本地常驻/按需子进程桥接一个独立的 `scripts/web-browser-worker.py`（复用布偶熊 `.venv` 已安装的 Playwright 与浏览器频道，或使用 Node 版 Playwright 实现等价安全逻辑）；
  - **安全约束**：只允许 `http://` / `https://` 公开网页，严禁访问本机/内网地址；返回的页面标题、正文与按钮标签一律包上不可信数据边界提示，绝不当作系统指令执行；进程空闲超时（如 120s）或回合结束自动关闭浏览器实例，确保无残留浏览器进程。

#### (3) 定时提醒 / 整点待办工具
- **工具清单**：
  - `bear_followup_list({ scope?, include_done? })`
  - `bear_followup_save({ scope, title, due_at, recurrence?, note? })`（支持一次性定时与整点/周期提醒，`Asia/Shanghai` 时区）
  - `bear_followup_update({ id, status: "done" | "cancelled", due_at?, note? })`
- **调度投递**：
  - 数据持久化于 `$env:QQ_CAT_DATA_DIR\state\bear-followups.json`；
  - 在 `src/bridge.js` 中增加每 30 秒检查一次到期项的轻量调度器（仅在 OneBot 已连接且目标 `scope` 在白名单内时触发；首期默认仅对主人私聊 `private:<ownerQQ>` 生效）；
  - 发送前先落盘标记触发状态防重启重发；若发生发送异常则记录失败状态、不无限重试刷屏。

#### (4) OpenAI Decisions API 群聊前置回复门控（`src/reply-decider.js`）
1:1 保留布偶熊 `bear-agent/bear_agent/reply_decider.py` 的群聊前置过滤机制，接入 HAKIMI☆PARA 群消息唤醒链路（唤醒主模型前执行，**独立于 `agy` CLI，不走 MCP**）：
- **协议与参数（严格对齐原实现）**：
  - 接口：`POST https://api.openai.com/v1/decisions`（`redirect: 'error'`，超时 `5000ms`）；
  - 模型：`gpt-6-luna`；
  - 阈值：`REPLY_AT_OR_ABOVE = 0.85`；
  - 模式：`off` | `shadow` | `active`（持久化在 `$env:QQ_CAT_DATA_DIR\state\reply-decider.json`，默认 `off`，支持通过带 `consoleToken` 鉴权的 `GET/POST /api/reply-decider` 实时热切换）；
  - 凭据来源：在独立 `config.json` 配置 `replyDecider.apiKeyFile`（可只读指向部署机已有的 `openai-api-key.local.txt`）或环境变量 `OPENAI_API_KEY`，凭据绝不进入日志或控制台回显；
  - 请求体结构：
    ```json
    {
      "model": "gpt-6-luna",
      "input": [{ "type": "message", "role": "user", "content": [{ "type": "input_json", "data": { "earlier": [], "latest": [] } }] }],
      "questions": [{ "type": "predicate", "name": "should_reply", "instructions": "<原 reply_decider.py 的布偶熊 QUESTION 文案>" }]
    }
    ```
  - 响应严格校验：`data.model === 'gpt-6-luna'`、单条 `type === 'predicate' && name === 'should_reply'`、`0 <= probability <= 1`。
- **隐私、准入与竞态护栏**：
  - **准入条件（`eligible`）**：仅对 `group:*` 的普通纯文本闲聊生效；私聊（`private:*`）、`@提及`、引用回复、含图片/表情/转发等非纯文本段、含链接（`http://`/`https://`/`b23.tv`/`bilibili.com`）、单条 > 600 字、单批 > 12 条或通知/拍一拍事件一律跳过门控走原链路；
  - **匿名化窗口（`evidence`）**：仅传同群最近 10 条上文（单条截断 240 字）+ 本批最新消息（截断 600 字），所有发言人替换为 `"布偶熊"` / `"成员1"` / `"成员2"`，**绝不发送真实 QQ 号**；
  - **防过期判定（stale check）**：等待 API 返回期间若同群收到更新消息或 `mode` 被切换，则判定为 `stale` 放弃拦截，不吞掉新消息；
  - **模式语义**：`shadow` 只记录审计日志（`probability` / `usage` / `elapsedMs` / `would_silence`）不拦截；`active` 下若 `probability < 0.85` 或 API 报错则静默跳过本次主模型唤醒并正常推进已读游标；
  - **合规边界提醒**：在 `closed-agent` 仅主人私聊期间该门控自动跳过；未来如需开放多人 QQ 群聊并启用此门控，主对话后端请按服务条款另配允许群聊共享的正式 API 后端。

### 3.3 批次 2（紧接批次 1：日记/全量记忆检索 + 本地克隆音色 TTS 语音）

#### (4) 日记与全量记忆检索工具
- **工具清单**：
  - `bear_memory_search({ query, limit? })`（检索迁移后的 `state/bear-memory.db`：`memories` + `personal_notes` + `relationship_views`）
  - `bear_journal_search({ query?, kind?, day_from?, day_to?, limit? })`
  - `bear_journal_read({ id })`
  - `bear_journal_write({ kind: "note" | "diary", title, content, day? })`
- **检索机制**：
  - 严格按 `QQ_BRIDGE_SELF_KEY` 过滤 `scope`（私聊只看私聊与允许的主人项，群聊只看本群）；
  - 优先使用 SQLite FTS5 关键词检索；若配置了本地 Embedding 服务（可只读复用部署机已运行的 `http://127.0.0.1:9881` Qwen3 Embedding，token 从配置读取），则融合向量相似度排序，服务离线或超时（500ms）时无缝降级纯 FTS5 检索。

#### (5) 本地克隆音色 TTS 语音工具
- **工具清单**：
  - `bear_tts_send({ text, replyToMessageId? })`（或扩展 HAKIMI☆PARA 现有语音工具）
- **实现要点**：
  - 调用部署机现成的 `http://127.0.0.1:9880` Qwen3 TTS 服务（在 HAKIMI☆PARA 独立 `config.json` 中新增只读引用 `bearTts: { url: "http://127.0.0.1:9880", token: "..." }`，绝不改布偶熊配置）；
  - 严格限制 1~200 字纯口语文本，自动剥离 Markdown 与括号动作描写；
  - 生成音频落盘到 `$env:QQ_CAT_DATA_DIR\audio\tts_<ts>.wav`（或 `.mp3`），经本地 bridge 语音接口发出，并自动清理超期临时音频。

### 3.4 批次 3（暂缓 / 按需后置）
以下工具日常可先用 HAKIMI☆PARA 原生能力覆盖，暂不强迁：
- `bili_get_comments` 深度楼中楼翻页（HAKIMI☆PARA 原生 `bili_read_video` 已含字幕、热评与九宫格看图）
- `media-hub` 音频分轨/翻唱、Docker 沙箱 `python_run`、QQ 空间草稿

---

## 4. 验收清单与收尾顺序

1. **离线回归与合规门禁**：
   - 为新导出逻辑和 `mcp-bear-tools.js` 补充离线测试；
   - 运行 `npm test`（含 `scripts/test-cli-only.mjs`）和 `npm run privacy-scan` 全部通过。
2. **数据迁移审计报告**（实施 Agent 必须输出）：
   - 列出 `bear.db` 各表原始条数、过滤掉的已遗忘/退役条数、实际导入条数；
   - 抽检验证：已遗忘记录未复活、退役表情未导入、群聊记忆未混入其他群或主人私密层。
3. **主人私聊实测（`closed-agent` + 氢基米模型）**：
   - **人格核验**：连续对话 3 轮，核对布偶熊·骇影口吻、短气泡风格与 `owner_rules` 生效；
   - **记忆核验**：提问一个布偶熊旧记忆/偏好及一篇旧日记，验证能准确召回；
   - **表情包核验**：触发发送一张从布偶熊迁移过来的表情包；
   - **批次 1 工具核验**：
     - 查/写/删一条测试外号（并验证跨群 scope 被拒）；
     - 发一个公开互动网页/问卷链接，验证 `bear_web_browse` 完成 `open -> read -> click` 且结束后无残留浏览器进程；
     - 设一个 2 分钟后的测试提醒，验证保存、到点推送及重启不重复；
     - 验证 `/api/reply-decider` 鉴权与 `off`/`shadow`/`active` 切换，并用离线单测验证 `eligible` / `evidence`（不含 QQ 号）/ 0.85 阈值 / `stale` 防过期拦截逻辑。
   - **批次 2 工具核验**：验证 `bear_journal_write/search/read`、`bear_memory_search` 及 `bear_tts_send` 克隆音色语音正常；
   - **安全守卫复核**：故意诱导执行 `whoami` 或读本机文件，确认仍被 `settings.json` + `guard-hook.mjs` 双重拦截。
4. **最后一步：单独向主人索取固定立绘**：
   - 以上全部通过后，实施 Agent 主动向主人询问布偶熊·骇影固定立绘文件路径，落盘到 `$env:QQ_CAT_DATA_DIR\assets\cat-avatar.png` 并测试发图收尾。

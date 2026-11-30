/**
 * Antigravity 客户端内置 Language Server 原生会话驱动 (src/client-ls-runner.js)
 *
 * 无需安装外部 `agy` CLI，直接复用正在运行的 Google Antigravity 桌面客户端：
 * 1. 自动从 `~/.gemini/{antigravity,antigravity-ide}/daemon/hub_*.json` 或 Sidecar 环境变量发现本地 Language Server；
 * 2. 通过 `ConversationService/CreateConversation` 与 `LanguageServerService/SendUserCascadeMessage` 执行多轮对话；
 * 3. 自动将猫猫会话标记 `archived: true` 静默归档，避免刷屏客户端左侧边栏；
 * 4. 实时增量解析 `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`，向桥接推送思考流、MCP 工具调用与 Token 消耗。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_PROMPT_MARKER } from '../hooks/client-guard.mjs';

const DAEMON_PRODUCT_DIRS = ['antigravity', 'antigravity-ide'];

let cachedEndpoint = null;
let cachedHomeDir = '';
let cachedAt = 0;
const ENDPOINT_TTL_MS = 15_000;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function callClientLsRpc(endpoint, serviceMethod, body = {}, timeoutMs = 15_000, fetchImpl = fetch) {
  const addr = String(endpoint?.address || '').trim();
  const csrf = String(endpoint?.csrfToken || '').trim();
  if (!addr) throw new Error('未检测到运行中的 Google Antigravity 客户端 Language Server');

  const url = addr.startsWith('http://') || addr.startsWith('https://')
    ? `${addr.replace(/\/+$/, '')}/${serviceMethod}`
    : `http://${addr}/${serviceMethod}`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      ...(csrf ? { 'x-antigravity-csrf-token': csrf, 'x-codeium-csrf-token': csrf } : {}),
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.error || text || `HTTP ${res.status}`;
    const err = new Error(`Client LS RPC ${serviceMethod} failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.code = parsed?.code || '';
    throw err;
  }
  return parsed;
}

/**
 * 自动发现本机正在运行的 Google Antigravity 客户端 Language Server 端点。
 */
export async function discoverClientLanguageServer({ force = false, fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  const now = Date.now();
  if (!force && cachedEndpoint && cachedHomeDir === homeDir && (now - cachedAt) < ENDPOINT_TTL_MS) {
    return cachedEndpoint;
  }

  const candidates = [];

  // 1. 优先扫描客户端主守护文件 ~/.gemini/antigravity/daemon/hub_*.json（拥有完整会话与模型权限）
  for (const prod of DAEMON_PRODUCT_DIRS) {
    const daemonDir = path.join(homeDir, '.gemini', prod, 'daemon');
    let files = [];
    try {
      if (fs.existsSync(daemonDir)) {
        files = fs.readdirSync(daemonDir)
          .filter((f) => /^hub_.*\.json$/i.test(f))
          .map((f) => {
            const full = path.join(daemonDir, f);
            let mtime = 0;
            try { mtime = fs.statSync(full).mtimeMs; } catch {}
            return { full, mtime, prod };
          })
          .sort((a, b) => b.mtime - a.mtime);
      }
    } catch {}

    for (const item of files.slice(0, 12)) {
      try {
        const raw = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        const port = Number(raw?.httpPort);
        const csrfToken = String(raw?.csrfToken || '').trim();
        if (!Number.isInteger(port) || port <= 0 || !csrfToken) continue;
        if (raw?.pid && !isPidAlive(raw.pid)) continue;
        candidates.push({
          address: `127.0.0.1:${port}`,
          csrfToken,
          pid: Number(raw.pid) || null,
          lsVersion: String(raw.lsVersion || ''),
          product: item.prod,
          source: 'daemon-hub',
        });
      } catch {}
    }
  }

  // 2. 回退读取 Sidecar 宿主注入的环境变量
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    candidates.push({
      address: String(process.env.ANTIGRAVITY_LS_ADDRESS).trim(),
      csrfToken: String(process.env.ANTIGRAVITY_CSRF_TOKEN).trim(),
      pid: null,
      lsVersion: '',
      product: 'antigravity',
      source: 'sidecar-env',
    });
  }

  for (const cand of candidates) {
    try {
      await callClientLsRpc(
        cand,
        'exa.language_server_pb.LanguageServerService/GetWorkspaceInfos',
        {},
        2000,
        fetchImpl
      );
      cachedEndpoint = cand;
      cachedHomeDir = homeDir;
      cachedAt = Date.now();
      return cand;
    } catch {
      // 继续尝试下一个候选端口
    }
  }

  cachedEndpoint = null;
  return null;
}

/**
 * 将猫猫会话 ID 登记到 state/client-ls-registry.json，供插件级 PreToolUse 钩子毫秒级识别。
 */
export function registerCatClientConversation(stateDir, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!stateDir || !cid) return;
  const regFile = path.join(stateDir, 'client-ls-registry.json');
  let list = [];
  try {
    if (fs.existsSync(regFile)) {
      const parsed = JSON.parse(fs.readFileSync(regFile, 'utf8'));
      if (Array.isArray(parsed?.conversationIds)) list = parsed.conversationIds;
    }
  } catch {}
  if (!list.includes(cid)) {
    list.push(cid);
    if (list.length > 500) list = list.slice(-500);
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${regFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ updatedAt: Date.now(), conversationIds: list }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, regFile);
  }
}

function resolveTranscriptFile(conversationId, homeDir = os.homedir()) {
  for (const prod of DAEMON_PRODUCT_DIRS) {
    const full = path.join(homeDir, '.gemini', prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
    const compact = path.join(homeDir, '.gemini', prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(compact)) return compact;
  }
  return path.join(homeDir, '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function readTranscriptEntries(conversationId, homeDir = os.homedir()) {
  const file = resolveTranscriptFile(conversationId, homeDir);
  if (!fs.existsSync(file)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // 忽略尚未写完的半行
    }
  }
  return out;
}

function buildFirstTurnSystemEnvelope(_workspaceDir, userPrompt) {
  const chatGuide = [
    '【QQ 聊天会话说明】',
    '- 你当前正在通过 QQ 桥接与群友或管理员（ownerQQ）自然聊天；若本轮给出了「角色卡」，请直接代入该角色卡的身份与口吻互动。',
    '- 调用 MCP 工具时请通过 `call_mcp_tool` 使用以下服务名：',
    '  · QQ 动作：`ServerName: "antigravity-qq-cat_onebot"`（如 `qq_send_message`、`qq_reply`、`qq_send_burst`、`qq_send_sticker`、`qq_get_unread_messages`、`qq_mark_read`、`qq_set_wake_config`、`qq_wait_for_messages` 等）；',
    '  · 网关状态：`ServerName: "antigravity-qq-cat_onebot-host"`；',
    '  · 联网搜索：`ServerName: "antigravity-qq-cat_web-search-safe"`（或 `search_web`）；画图可使用内置 `image-generator` 配合 `qq_send_generated_image`，若对方点名要求用 Codex / GPT 画图或按群友参考图重绘则直接调用 `qq_codex_generate_image`（一步生图并发群）。',
    '- 在二代仿真模式下，请务必调用 `qq_send_message` / `qq_reply` 把要说的话真正发到 QQ，不要只写在普通回复里。',
  ].join('\n');

  return [
    SANDBOX_PROMPT_MARKER,
    chatGuide,
    userPrompt,
  ].filter(Boolean).join('\n\n');
}

function buildFollowUpEnvelope(userPrompt) {
  return `${SANDBOX_PROMPT_MARKER}\n${userPrompt}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 在客户端内置 Language Server 上执行一轮猫猫对话。
 */
export async function executeClientLsTurn({
  workspaceDir,
  stateDir,
  conversationId: existingConvId,
  sessionKey = '',
  model = 'gemini-3.8-flash-medium',
  promptText = '',
  timeoutMs = 600_000,
  turnState,
  onConversationId,
  onInit,
  onThinking,
  onToolCall,
  onToolResult,
  onAssistantStep,
  fetchImpl = fetch,
  homeDir = os.homedir(),
  pollIntervalMs = 220,
}) {
  let endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint) {
    endpoint = await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
  }
  if (!endpoint) {
    throw new Error('未检测到运行中的 Google Antigravity 客户端（请保持客户端窗口开启，或安装 agy CLI 切换为 CLI 模式）');
  }

  let convId = existingConvId ? String(existingConvId).trim() : '';
  let baselineCount = 0;

  // 若已有 conversationId，先读取当前 transcript 行数作为本轮增量起点，并发送续聊消息
  if (convId) {
    registerCatClientConversation(stateDir, convId);
    baselineCount = readTranscriptEntries(convId, homeDir).length;
    try {
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        {
          cascadeId: convId,
          items: [{ text: buildFollowUpEnvelope(promptText) }],
        },
        20_000,
        fetchImpl
      );
    } catch (err) {
      // 如果旧会话已被删除或不存在，自动回退新建会话
      if (err?.status === 404 || /not[_\s-]?found|unknown|does not exist/i.test(String(err?.message || ''))) {
        convId = '';
        baselineCount = 0;
      } else {
        throw err;
      }
    }
  }

  // 首次会话（或旧会话失效重建）
  if (!convId) {
    const title = sessionKey ? `[QQ猫猫] ${sessionKey}` : '[QQ猫猫] 会话';
    const created = await callClientLsRpc(
      endpoint,
      'product.v1.ConversationService/CreateConversation',
      {
        title,
        model: model || 'flash',
        tags: ['qq-cat'],
        prompt: [{ text: buildFirstTurnSystemEnvelope(workspaceDir, promptText) }],
      },
      25_000,
      fetchImpl
    );
    convId = String(created?.conversation?.id || '').trim();
    if (!convId) {
      throw new Error('客户端 CreateConversation 未返回有效的 conversationId');
    }
    registerCatClientConversation(stateDir, convId);
    onConversationId?.(convId);

    // 自动静默归档，不刷屏污染客户端左侧对话列表
    void callClientLsRpc(
      endpoint,
      'product.v1.ConversationService/UpdateConversation',
      {
        conversationId: convId,
        annotations: { archived: true, tags: ['qq-cat'] },
      },
      8000,
      fetchImpl
    ).catch(() => {});
  } else {
    onConversationId?.(convId);
  }

  onInit?.({ conversationId: convId, model });

  // 挂载取消钩子：当外部调用 stopSessionWork 时立即通知客户端停止该会话
  if (turnState) {
    turnState.cancelClientLs = async () => {
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
          { cascadeId: convId },
          5000,
          fetchImpl
        );
      } catch {}
    };
  }

  const deadline = Date.now() + Math.max(15_000, Number(timeoutMs) || 600_000);
  let processedIdx = baselineCount;
  const pendingToolBatch = [];
  let sawRunningOrNewStep = false;
  let idlePollsAfterNewUserInput = 0;
  let finalResponseText = '';
  let lastSystemError = '';
  let sawPlannerSuccess = false;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let actualModel = model;

  const consumeAvailableSteps = () => {
    const entries = readTranscriptEntries(convId, homeDir);
    while (processedIdx < entries.length) {
      const entry = entries[processedIdx];
      const stepNo = Number.isFinite(Number(entry?.step_index)) ? Number(entry.step_index) : processedIdx;
      processedIdx += 1;
      sawRunningOrNewStep = true;

      const type = String(entry?.type || '');
      if (type === 'PLANNER_RESPONSE') {
        sawPlannerSuccess = true;
        lastSystemError = '';
        if (entry.model) actualModel = String(entry.model);
        if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
          onThinking?.(entry.thinking, stepNo);
        }
        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          if (!tc || typeof tc !== 'object') continue;
          const syntheticStep = stepNo * 100 + i + 1;
          const rawName = String(tc.name || '');
          const argsObj = tc.args && typeof tc.args === 'object' ? tc.args : {};
          onToolCall?.(syntheticStep, rawName, { name: rawName, parameters: argsObj });
          pendingToolBatch.push({ syntheticStep, rawName });
        }

        const inTok = Number(entry.input_tokens) || 0;
        const cacheTok = Number(entry.cache_read_tokens) || 0;
        const outTok = Number(entry.output_tokens) || 0;
        totalInputTokens += inTok;
        totalCacheReadTokens += cacheTok;
        totalOutputTokens += outTok;

        const textContent = typeof entry.content === 'string' ? entry.content : '';
        if (textContent) {
          finalResponseText = textContent;
        }
        if (textContent || inTok || outTok) {
          onAssistantStep?.({
            stepIndex: stepNo,
            text: textContent,
            model: actualModel,
            usage: (inTok || cacheTok || outTok)
              ? {
                  input_tokens: inTok,
                  cache_read_tokens: cacheTok,
                  output_tokens: outTok,
                  total_tokens: inTok + outTok,
                }
              : undefined,
          });
        }
      } else if (type === 'GENERIC') {
        const outputText = typeof entry?.content === 'string' ? entry.content : '';
        const isError = String(entry?.status || '').toUpperCase() === 'ERROR'
          || /Encountered error|permission_denied|blocked by hook/i.test(outputText);
        if (pendingToolBatch.length > 0) {
          const item = pendingToolBatch.shift();
          onToolResult?.(item.syntheticStep, item.rawName, {
            output: outputText,
            error: isError ? outputText.slice(0, 300) : undefined,
          }, isError);
        }
      } else if (type === 'ERROR_MESSAGE') {
        const errMsg = String(entry?.error || entry?.content || '').trim();
        if (errMsg) {
          lastSystemError = errMsg;
        }
      }
    }
  };

  while (!turnState?.aborted) {
    if (Date.now() > deadline) {
      if (turnState?.cancelClientLs) await turnState.cancelClientLs();
      const timeoutErr = new Error(`客户端会话回合超时 (${Math.ceil(timeoutMs / 1000)}s)`);
      timeoutErr.timedOut = true;
      throw timeoutErr;
    }

    consumeAvailableSteps();

    let runState = '';
    try {
      const st = await callClientLsRpc(
        endpoint,
        'product.v1.ConversationService/GetConversation',
        { conversationId: convId },
        6000,
        fetchImpl
      );
      runState = String(st?.state?.runState || '');
    } catch {
      // 忽略偶发瞬态查询超时，下一拍继续
    }

    if (runState === 'RUN_STATE_RUNNING') {
      sawRunningOrNewStep = true;
      idlePollsAfterNewUserInput = 0;
    } else if (runState === 'RUN_STATE_IDLE') {
      if (sawRunningOrNewStep) {
        // 再读一次落盘末尾，确保最后一个 PLANNER_RESPONSE 完整写入
        await sleep(80);
        consumeAvailableSteps();
        break;
      }
      idlePollsAfterNewUserInput += 1;
      // 极快模型可能在首次轮询前就已完成，若 transcript 已有新增行或等待超过 1.5s 仍 IDLE 则再次检查
      consumeAvailableSteps();
      if (processedIdx > baselineCount || idlePollsAfterNewUserInput >= 8) {
        break;
      }
    }

    await sleep(pollIntervalMs);
  }

  // 把未配对完的挂起工具调用收尾，避免 live 视图残留卡住状态
  while (pendingToolBatch.length > 0) {
    const item = pendingToolBatch.shift();
    onToolResult?.(item.syntheticStep, item.rawName, { output: '{"ok":true}' }, false);
  }

  if (!turnState?.aborted && !sawPlannerSuccess && lastSystemError) {
    throw new Error(lastSystemError);
  }

  return {
    conversationId: convId,
    model: actualModel,
    response: finalResponseText,
    usage: (totalInputTokens || totalCacheReadTokens || totalOutputTokens)
      ? {
          input_tokens: totalInputTokens,
          cache_read_tokens: totalCacheReadTokens,
          output_tokens: totalOutputTokens,
          total_tokens: totalInputTokens + totalOutputTokens,
        }
      : undefined,
  };
}

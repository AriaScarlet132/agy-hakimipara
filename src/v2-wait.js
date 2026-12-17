// 二代仿真模式：等待/结束回合相关的轻量判断工具。
// 这些是“提示/软信号”，不是硬规则；最终是否等待、是否发催话仍由 AI 自主决定。

// 常见“话说一半/没说完”的结尾特征。
const UNFINISHED_TAIL_RE = /(?:你知道|等一下|我跟你讲|其实吧|但是|所以说|然后|那个|就是|我想说|对了|等我|等等|我看看|还有|再说|主要是|毕竟|因为|所以|但是吧|回头|回头说|待会|晚点|等会|再说吧)$/;

// 以中文逗号/顿号/分号/冒号等“非终止标点”结尾，也常表示还没说完。
const UNFINISHED_PUNCT_RE = /[，、；：,;:]$/;

// 明确以终止标点/省略号结尾的消息视为说完。
const FINISHED_TAIL_RE = /[。！？!?…～~]+$/;

export function looksLikeUnfinished(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (FINISHED_TAIL_RE.test(s)) return false;
  if (UNFINISHED_TAIL_RE.test(s)) return true;
  if (UNFINISHED_PUNCT_RE.test(s)) return true;
  return false;
}

// AI 等不到下文时可以用的“催话”短句。
export const UNFINISHED_PROMPT_REPLIES = ['什么', '啥', '你说啊', '然后呢', '？'];

// 建议的“结束前再等一轮”的等待时长范围（毫秒）。
export const END_ROUND_WAIT_MIN_MS = 5 * 60 * 1000;
export const END_ROUND_WAIT_MAX_MS = 10 * 60 * 1000;

// MCP 发送类工具名匹配：兼容 DSH 双下划线（mcp__onebot__qq_...）与 agy CLI 单下划线/插件前缀
// （mcp_qq-cat-runtime_onebot_qq_... / mcp_agy-hakimipara_onebot_qq_... / mcp_onebot_qq_... / 裸名）。
const SEND_TOOL_RE = /^(?:mcp_{1,2}(?:(?:qq-cat-runtime|agy-hakimipara)_)?(?:onebot|onebot-safe)_{1,2})?qq_(?:send_group_message|send_private_message|reply|send_burst|send_message|send_poke|send_sticker|send_voice|send_self_image|send_generated_image|codex_generate_image|media_job)$|^(?:mcp_{1,2}(?:(?:qq-cat-runtime|agy-hakimipara)_)?bear-tools_{1,2})?bear_tts_send$/;

export function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? '').trim());
}

// A read, progress poll or cached result can also contain a confirmed receipt
// from an earlier turn. Only a fresh delivery counts for the current turn.
export function didSendToolDeliver(name, text) {
  if (!isSendToolName(name)) return false;
  if (!/qq_(?:codex_generate_image|media_job)$/.test(String(name).trim())) return true;
  try {
    let data = JSON.parse(text);
    if (data?.isError) return false;
    if (data?.content?.[0]?.type === 'text') data = JSON.parse(data.content[0].text);
    return data?.ok !== false && data?.sent === true && data?.delivery === 'confirmed' && !data?.pending;
  } catch { return false; }
}

// reserved2 回合结束时模型写给后台看的内部收尾/状态汇报文本，绝不应被私聊兜底转发到 QQ。
const V2_INTERNAL_SUMMARY_PREFIX_RE = /^(?:已收尾|进入潜水|已完成沉睡前观察|无新增未读|无未读消息|已确认潜水|已确认唤醒配置|已更新唤醒配置|已重置唤醒配置|已标记已读|本轮无需回复|本次无需回复|已结束本轮)/;
const V2_INTERNAL_SUMMARY_TOKEN_RE = /(?:\breadThroughSeq\b|\bpreSleepWait(?:Satisfied|Observed)?\b|\bwakeConfig\b|\bqq_(?:mark_read|set_wake_config|wait_for_messages|get_unread_messages)\b|沉睡前观察|潜水唤醒配置|下一次唤醒配置|无新增未读消息)/;

export function looksLikeV2InternalSummary(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return V2_INTERNAL_SUMMARY_PREFIX_RE.test(s) || V2_INTERNAL_SUMMARY_TOKEN_RE.test(s);
}

/**
 * reserved2 私聊文本兜底判定：仅在私聊回合里既没调任何发送工具/桥接发送接口、
 * 也没做 mark_read / set_wake_config 收尾、且输出不是内部收尾汇报语时，才允许兜底转发。
 * 返回空串表示不转发；否则返回清理后的可发送文本。
 */
export function shouldFallbackPrivateV2Reply({
  key,
  text,
  sendToolSucceeded = false,
  sentViaBridgeInTurn = false,
  hadExplicitMarkRead = false,
  hadWakeConfigUpdated = false
} = {}) {
  if (!String(key ?? '').startsWith('private:')) return '';
  if (sendToolSucceeded || sentViaBridgeInTurn || hadExplicitMarkRead || hadWakeConfigUpdated) return '';
  const cleaned = String(text ?? '').replace(/^\[abuse\|gpt\]\s*/i, '').trim();
  if (!cleaned || looksLikeV2InternalSummary(cleaned)) return '';
  return cleaned;
}

// AGY 在 180 秒时取消整次 MCP 调用。预留静默和传输时间，
// 只有请求完整观察窗口的调用才能续接。进度仅保留在当前会话内存中。
const AGENT_WAIT_MS = 150_000;
const AGENT_DEADLINE_MS = 165_000;

export function planV2Wait(st, { agent, replyWait, requestedTimeoutMs, preSleepWaitMs, start }) {
  const attempt = !replyWait && requestedTimeoutMs >= preSleepWaitMs;
  const segmented = agent && attempt && preSleepWaitMs > AGENT_WAIT_MS;
  const previous = st.pendingSleepWait;
  const resume = segmented && previous?.windowMs === preSleepWaitMs
    && previous.lastActionAt === st.lastActionAt && previous.startedAt <= start;
  const observation = segmented ? (resume ? previous : {
    startedAt: start, seq: st.lastUnreadSeq || 0, windowMs: preSleepWaitMs, lastActionAt: st.lastActionAt
  }) : null;
  const remainingMs = observation ? Math.max(0, observation.startedAt + preSleepWaitMs - start) : requestedTimeoutMs;
  const timeoutMs = agent ? Math.min(AGENT_WAIT_MS, remainingMs) : requestedTimeoutMs;
  return { attempt, observation, timeoutMs, deadlineMs: agent ? AGENT_DEADLINE_MS : Infinity };
}

// 首次来信、静默和截止时刻共用一个预算。每次睡醒先检查序号，
// 避免在分段边界或两次工具调用之间漏看新消息。
export async function pollV2Messages(st, plan, {
  start, minNew, quietMs, maxQuietMs, cancelled, sleep, now = Date.now
}) {
  const baseline = plan.observation?.seq ?? (st.lastUnreadSeq || 0);
  const deadline = start + Math.min(plan.deadlineMs, plan.timeoutMs + maxQuietMs + 5000);
  let seq = baseline;
  let lastNewAt = 0;
  let arrived = false;
  while (!cancelled()) {
    const time = now();
    const latest = st.lastUnreadSeq || 0;
    const expired = time >= start + plan.timeoutMs;
    if (latest > seq) {
      seq = latest;
      lastNewAt = time;
    }
    // 不足 minNew 的来信也不能被当成整段无人说话。
    if (seq - baseline >= minNew || (expired && plan.attempt && seq > baseline)) arrived = true;
    const remaining = arrived
      ? Math.min(lastNewAt + quietMs, deadline) - time
      : start + plan.timeoutMs - time;
    if (remaining <= 0) break;
    await sleep(Math.min(arrived ? 200 : 300, remaining));
  }
  return { arrived, lastNewAt, baseline };
}

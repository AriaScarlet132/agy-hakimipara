// 二代“对面没说完 / 结束前等待”逻辑测试。
// 验证：
// 1. looksLikeUnfinished 能识别常见“话说一半”的结尾；
// 2. 已说完的句子不会被误判；
// 3. 配置允许 5~10 分钟的长等待（maxMs >= 600000）；
// 4. 提供了可用的催话短句。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  looksLikeUnfinished,
  UNFINISHED_PROMPT_REPLIES,
  END_ROUND_WAIT_MIN_MS,
  END_ROUND_WAIT_MAX_MS,
  isSendToolName,
  didSendToolDeliver,
  looksLikeV2InternalSummary,
  shouldFallbackPrivateV2Reply
} from '../src/v2-wait.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, label) {
  if (cond) {
    console.log(`✅ ${label}`);
  } else {
    console.error(`❌ ${label}`);
    failed = 1;
  }
}

// 1. 未说完特征
const unfinishedCases = [
  '你知道',
  '等一下',
  '我跟你讲',
  '但是',
  '所以说',
  '然后',
  '那个',
  '就是',
  '我想说',
  '对了',
  '等我',
  '等等',
  '我看看',
  '还有',
  '再说',
  '主要是',
  '回头说',
  '待会',
  '再说吧',
  '你听我说，'
];
for (const text of unfinishedCases) {
  assert(looksLikeUnfinished(text) === true, `未说完判定 true: ${JSON.stringify(text)}`);
}

// 2. 已说完/普通消息不应误判
const finishedCases = [
  '',
  '好的',
  '今天好累',
  'B站搜猫踩奶视频 解压一绝',
  '那去看跳伞第一视角视频',
  '你再说一遍试试',
  '？',
  '哦牛批',
  '这么刺激',
  '你说完了。'
];
for (const text of finishedCases) {
  assert(looksLikeUnfinished(text) === false, `已说完/普通判定 false: ${JSON.stringify(text)}`);
}

// 3. 配置允许长等待
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const maxMs = Number(cfg.socialV2?.wait?.maxMs) || 0;
  assert(maxMs >= END_ROUND_WAIT_MAX_MS, `wait.maxMs=${maxMs} >= 600000`);
} catch (error) {
  console.error('❌ 读取 config.example.json 失败:', error.message);
  failed = 1;
}

// 4. 催话短句
assert(Array.isArray(UNFINISHED_PROMPT_REPLIES) && UNFINISHED_PROMPT_REPLIES.length > 0, '提供催话短句');
assert(END_ROUND_WAIT_MIN_MS >= 5 * 60 * 1000 && END_ROUND_WAIT_MAX_MS >= END_ROUND_WAIT_MIN_MS, '结束前等待 5~10 分钟常量正确');

// 5. MCP 发送类工具名匹配（兼容 DSH 与 agy CLI 插件/直连单双下划线）
const sendTools = [
  'mcp__onebot__qq_send_message',
  'mcp__onebot-safe__qq_reply',
  'mcp_onebot_qq_send_message',
  'mcp_qq-cat-runtime_onebot_qq_send_message',
  'mcp_agy-hakimipara_onebot_qq_send_poke',
  'mcp_qq-cat-runtime_onebot_qq_send_voice',
  'mcp_qq-cat-runtime_onebot_qq_send_sticker',
  'mcp_qq-cat-runtime_onebot_qq_send_self_image',
  'mcp_qq-cat-runtime_onebot_qq_send_generated_image',
  'mcp_qq-cat-runtime_onebot_qq_codex_generate_image',
  'qq_send_message',
  'mcp_qq-cat-runtime_bear-tools_bear_tts_send',
  'mcp__bear-tools__bear_tts_send',
  'bear_tts_send'
];
for (const name of sendTools) {
  assert(isSendToolName(name) === true, `发送工具名识别 true: ${name}`);
}
for (const name of ['mcp__onebot__qq_media_job', 'mcp_onebot_qq_codex_generate_image']) {
  const receipt = { ok: true, delivery: 'confirmed', sent: true };
  const confirmed = JSON.stringify(receipt);
  assert(didSendToolDeliver(name, confirmed), '媒体本轮投递成功 ' + name);
  assert(didSendToolDeliver(name, JSON.stringify({ content: [{ type: 'text', text: confirmed }] })), '媒体回执封装 ' + name);
  for (const patch of [{ pending: true }, { sent: false }, { sent: undefined }, { delivery: 'unknown' }, { ok: false }]) {
    assert(!didSendToolDeliver(name, JSON.stringify({ ...receipt, ...patch })), '查询、排队或失败不能算已发送 ' + name);
  }
}
assert(didSendToolDeliver('qq_reply', 'ok'), '保留普通回复成功判定');
const nonSendTools = [
  '',
  'mcp_qq-cat-runtime_onebot_qq_mark_read',
  'mcp_qq-cat-runtime_onebot_qq_set_wake_config',
  'mcp_qq-cat-runtime_onebot_qq_get_unread_messages',
  'mcp_qq-cat-runtime_bear-tools_bear_memory_search',
  'run_command',
  'read_file'
];
for (const name of nonSendTools) {
  assert(isSendToolName(name) === false, `非发送工具名识别 false: ${JSON.stringify(name)}`);
}

// 6. reserved2 内部收尾汇报语拦截与私聊兜底判定
const internalSummaries = [
  '已完成沉睡前观察并确认潜水唤醒配置（readThroughSeq: 6）。',
  '无新增未读消息，已确认潜水唤醒配置（readThroughSeq: 9）。',
  '已收尾，进入潜水。',
  '进入潜水模式',
  '已确认唤醒配置，等待下次唤醒。',
  '本轮无需回复',
  '已通过 qq_set_wake_config 确认下一次唤醒配置'
];
for (const msg of internalSummaries) {
  assert(looksLikeV2InternalSummary(msg) === true, `内部收尾语识别 true: ${msg}`);
  assert(
    shouldFallbackPrivateV2Reply({ key: 'private:10001', text: msg }) === '',
    `私聊兜底拦截内部收尾语: ${msg}`
  );
}

const normalChat = [
  '当然可以',
  '没事闲聊我也在',
  '好吧，有事再叫我',
  '今天有点困先睡了',
  '我在群里潜水呢'
];
for (const msg of normalChat) {
  assert(looksLikeV2InternalSummary(msg) === false, `普通聊天不误判内部收尾语: ${msg}`);
}

assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '当然可以' }) === '当然可以',
  '私聊未调任何发送/收尾工具时允许正常正文兜底'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '[abuse|gpt] 没事闲聊我也在' }) === '没事闲聊我也在',
  '私聊兜底会清理 [abuse|gpt] 前缀'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '当然可以', sendToolSucceeded: true }) === '',
  '已调发送工具时禁止私聊兜底重复发'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '当然可以', sentViaBridgeInTurn: true }) === '',
  '本轮桥接已发送消息时禁止私聊兜底重复发'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '当然可以', hadExplicitMarkRead: true }) === '',
  '已显式 mark_read 时禁止私聊兜底'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'private:10001', text: '当然可以', hadWakeConfigUpdated: true }) === '',
  '已更新 wakeConfig 时禁止私聊兜底'
);
assert(
  shouldFallbackPrivateV2Reply({ key: 'group:100001', text: '当然可以' }) === '',
  '群聊永不触发私聊兜底'
);

if (failed) {
  console.error('\n❌ 测试失败');
  process.exit(1);
}
console.log('\n🎉 二代等待/结束回合逻辑测试通过');

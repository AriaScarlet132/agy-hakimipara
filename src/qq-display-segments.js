// 不同 OneBot 版本分别使用 data.content 和 data.text。
export function markdownText(segment, fallback = '[Markdown]') {
  const { text, content } = segment?.data ?? {};
  return (typeof text === 'string' && text) || (typeof content === 'string' && content) || fallback;
}

function sameBody(markdown, plain) {
  const text = plain.data?.text;
  if (typeof text !== 'string' || !text.trim()) return false;
  const body = markdownText(markdown, '');
  return body === text || body.trim().replace(/\r\n?/g, '\n') === text.trim().replace(/\r\n?/g, '\n');
}

// 仅供显示。部分网关为机器人 Markdown 附带相同的纯文本副本。
// 逐对消费相邻段，保留原始消息供指令、发言证据和媒体校验使用。
export function* displaySegments(segments) {
  if (!Array.isArray(segments)) return;
  for (let i = 0; i < segments.length; i++) {
    const current = segments[i];
    const next = segments[i + 1];
    if (current?.type === 'markdown' && next?.type === 'text' && sameBody(current, next)) {
      yield next;
      i++;
    } else if (current?.type === 'text' && next?.type === 'markdown' && sameBody(next, current)) {
      yield current;
      i++;
    } else {
      yield current;
    }
  }
}

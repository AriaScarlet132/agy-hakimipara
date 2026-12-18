import { truncateText } from './md-to-plain.js';
import { sanitizeUntrustedText } from './qq-model-view.js';

const CARD_TYPES = new Set(['json', 'xml', 'share']);
const URL_FIELDS = ['jumpUrl', 'jump_url', 'qqdocurl', 'url'];
const MAX_CARD_LENGTH = 32768;
const MAX_URL_LENGTH = 140;
const BILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const BILI_SHORT_HOSTS = new Set(['b23.tv', 'www.b23.tv']);
const TRACKING_PARAM_RE = /^(?:utm_|spm|share_|vd_source$|unique_from$|buvid$|from$|isappinstalled$|chksm$|mpshare$|scene$|srcid$|sharer_shareinfo|apptime$|xhsshare$|xsec_|bbid$|ts$)/i;
const LOCAL_HOST_RE = /\.(?:localhost|local|internal|lan|home\.arpa)$/i;

function decodeEntities(input) {
  return String(input ?? '').replace(/&(?:amp|quot|apos|lt|gt|#39|#34|#38|#x26|#60|#62);/gi, (code) => ({
    '&amp;': '&',
    '&quot;': '"',
    '&apos;': "'",
    '&lt;': '<',
    '&gt;': '>',
    '&#39;': "'",
    '&#34;': '"',
    '&#38;': '&',
    '&#x26;': '&',
    '&#60;': '<',
    '&#62;': '>'
  })[code.toLowerCase()]);
}

function cleanText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  const cleaned = sanitizeUntrustedText(decodeEntities(value.slice(0, 480)))
    .replace(/[\[\]\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? truncateText(cleaned, maxLen) : '';
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const input = decodeEntities(value.trim());
  let url;
  try { url = new URL(input); } catch { return null; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) return null;
  return url;
}

function parseBiliVideoUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const input = decodeEntities(value.trim());
  if (/^(BV[0-9A-Za-z]{10}|av[0-9]+)$/.test(input)) {
    return { url: 'https://www.bilibili.com/video/' + input, canonical: true };
  }
  const url = parseHttpUrl(input);
  if (!url) return null;
  const page = url.searchParams.get('p');
  const suffix = /^[1-9]\d{0,2}$/.test(page ?? '') ? '?p=' + page : '';
  const video = /^\/video\/(BV[0-9A-Za-z]{10}|av[0-9]+)\/?$/.exec(url.pathname);
  if (BILI_HOSTS.has(url.hostname) && video) {
    return { url: 'https://www.bilibili.com/video/' + video[1] + suffix, canonical: true };
  }
  if (BILI_SHORT_HOSTS.has(url.hostname) && /^\/[0-9A-Za-z]+\/?$/.test(url.pathname)) {
    return { url: 'https://b23.tv' + url.pathname.replace(/\/$/, '') + suffix, canonical: false };
  }
  return null;
}

function parseSafePublicUrl(value) {
  const url = parseHttpUrl(value);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || LOCAL_HOST_RE.test(host)) {
    return null;
  }
  const kept = new URLSearchParams();
  for (const [k, v] of url.searchParams) {
    if (!TRACKING_PARAM_RE.test(k)) kept.append(k, v);
  }
  const query = kept.toString();
  const hash = url.hash.startsWith('#/') && url.hash.length <= 64 ? url.hash : '';
  const full = url.origin + url.pathname + (query ? '?' + query : '') + hash;
  const candidate = full.length <= MAX_URL_LENGTH
    ? full
    : (url.origin + url.pathname).length <= MAX_URL_LENGTH
      ? url.origin + url.pathname
      : null;
  if (!candidate || /[\s\[\]\x00-\x1f\x7f]/.test(candidate)) return null;
  return candidate;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickUrls(candidates) {
  let bili = null;
  let publicUrl = '';
  for (const raw of candidates) {
    const b = parseBiliVideoUrl(raw);
    if (b) {
      if (!bili || (!bili.canonical && b.canonical)) bili = b;
      continue;
    }
    if (!publicUrl) {
      const safe = parseSafePublicUrl(raw);
      if (safe) publicUrl = safe;
    }
  }
  return { biliUrl: bili?.url ?? '', url: publicUrl };
}

function parseXmlCard(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_CARD_LENGTH) return null;
  const urls = [...raw.matchAll(/\b(?:url|jumpUrl|jump_url|qqdocurl)=["']([^"']+)["']/g)]
    .slice(0, 8)
    .map((m) => m[1]);
  const titleMatch = /<title[^>]*>([^<]{1,480})<\/title>/i.exec(raw);
  const summaryMatch = /<summary[^>]*>([^<]{1,480})<\/summary>/i.exec(raw);
  const sourceMatch = /<source\b[^>]*\bname=["']([^"']{1,120})["']/i.exec(raw);
  const briefMatch = /\bbrief=["']([^"']{1,240})["']/i.exec(raw);
  return {
    ...pickUrls(urls),
    source: sourceMatch?.[1] ?? '',
    title: titleMatch?.[1] ?? briefMatch?.[1] ?? '',
    desc: summaryMatch?.[1] ?? ''
  };
}

function parseJsonCard(raw) {
  let card = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_CARD_LENGTH) return null;
    try { card = JSON.parse(raw); } catch { return null; }
  }
  if (!isPlainObject(card)) return null;
  const meta = isPlainObject(card.meta) ? card.meta : {};
  const metaSections = Object.values(meta).slice(0, 12).filter(isPlainObject);
  const isMiniapp = (typeof card.app === 'string' && card.app.startsWith('com.tencent.miniapp'))
    || (isPlainObject(meta.detail_1) && ('qqdocurl' in meta.detail_1 || 'appid' in meta.detail_1));

  const rawUrls = [];
  let source = '';
  let title = '';
  let desc = '';

  for (const section of [...metaSections, card]) {
    for (const field of URL_FIELDS) {
      if (typeof section[field] === 'string') rawUrls.push(section[field]);
    }
    if (section === card && (title || desc)) continue;
    const treatAsMiniapp = isMiniapp && section !== card;
    if (treatAsMiniapp) {
      const appTitle = cleanText(section.title, 24);
      const itemDesc = cleanText(section.desc, 80);
      if (itemDesc) {
        if (!title) title = itemDesc;
        if (!source && appTitle && appTitle !== itemDesc) source = appTitle;
      } else if (appTitle && !title) {
        title = appTitle;
      }
      continue;
    }
    if (!source && typeof section.tag === 'string') source = cleanText(section.tag, 24);
    if (!title && typeof section.title === 'string') title = cleanText(section.title, 80);
    const sectionDesc = typeof section.desc === 'string'
      ? section.desc
      : typeof section.summary === 'string'
        ? section.summary
        : typeof section.content === 'string'
          ? section.content
          : '';
    if (!desc && sectionDesc) desc = cleanText(sectionDesc, 60);
  }

  if (!title && !desc && typeof card.prompt === 'string') {
    title = cleanText(card.prompt, 80);
  }
  return { ...pickUrls(rawUrls), source, title, desc };
}

function parseCardSegment(segment) {
  const data = segment?.data;
  if (!isPlainObject(data) || !CARD_TYPES.has(segment.type)) return null;
  if (segment.type === 'share') {
    return {
      ...pickUrls(URL_FIELDS.map((field) => data[field])),
      source: '',
      title: data.title ?? '',
      desc: data.content ?? data.desc ?? ''
    };
  }
  if (segment.type === 'xml') return parseXmlCard(data.data);
  return parseJsonCard(data.data);
}

/**
 * 将 OneBot v11 的 json / xml / share 卡片消息段安全渲染为紧凑可读文本。
 * 无法解析或无有效内容时返回空串，由调用方回退为 `[卡片消息]`。
 */
export function renderCardSegment(segment) {
  const parsed = parseCardSegment(segment);
  if (!parsed) return '';

  const source = cleanText(parsed.source, 24);
  let title = cleanText(parsed.title, 80);
  let desc = cleanText(parsed.desc, 60);

  if (parsed.biliUrl) {
    const label = title || desc;
    return '[B站视频 ' + parsed.biliUrl + (label ? ' ' + label : '') + ']';
  }

  if (!title && desc) {
    title = desc;
    desc = '';
  }
  const normSource = source && source !== title ? source : '';
  const normDesc = desc && desc !== title && desc !== source && !title.includes(desc) ? desc : '';
  const head = normSource && title ? `${normSource}｜${title}` : (title || normSource);
  let summary = head && normDesc ? `${head}：${normDesc}` : (head || normDesc);
  const url = parsed.url || '';

  if (!summary && !url) return '';
  if (summary && url) {
    const budget = 170 - url.length;
    if (budget >= 16) summary = truncateText(summary, budget);
    else return '[卡片 ' + truncateText(summary, 160) + ']';
  } else if (summary) {
    summary = truncateText(summary, 160);
  }
  return '[卡片 ' + (summary && url ? `${summary} ${url}` : (summary || url)) + ']';
}

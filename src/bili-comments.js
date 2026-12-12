import { randomUUID } from 'node:crypto';
import { fail } from './bear-tools-state.js';
import { sanitizeUntrustedText } from './qq-model-view.js';

const text = (value, n) => sanitizeUntrustedText(String(value ?? '')).slice(0, n);
const id = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : '';
const list = value => Array.isArray(value) ? value : [];
const rpid = row => id(row?.rpid_str || row?.rpid);

function imageURL(pic) {
  const raw = String(pic?.img_src || '');
  try {
    const url = new URL(raw.startsWith('//') ? 'https:' + raw : raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || raw.length > 2048
        || !/(^|\.)(hdslb\.com|biliimg\.com)$/i.test(url.hostname)) return '';
    return url.href;
  } catch { return ''; }
}

// A cursor never contains a user URL or an upstream offset chosen by the caller.
// Thread and picture references are opaque and bound to the reader's session.
export class CommentReader {
  constructor({ now = Date.now, resolve, request, fetchPicture }) {
    this.now = now;
    this.resolve = resolve;
    this.request = request;
    this.fetchPicture = fetchPicture;
    this.refs = new Map();
  }

  remember(binding, kind, data, expires) {
    for (const [key, item] of this.refs) if (item.expires <= this.now()) this.refs.delete(key);
    while (this.refs.size >= 1024) this.refs.delete(this.refs.keys().next().value);
    const ref = randomUUID();
    this.refs.set(ref, { binding, kind, data, expires });
    return ref;
  }

  lookup(binding, kind, ref) {
    const item = this.refs.get(ref);
    if (!binding || !item || item.binding !== binding || item.kind !== kind || item.expires <= this.now()) {
      fail('评论引用失效，请在原会话重新读取', 409);
    }
    return item;
  }

  row(raw, state, pinned = false) {
    const commentId = rpid(raw);
    const root = id(raw?.root_str ?? raw?.root);
    if (!commentId || String(raw?.oid) !== state.aid || (state.root && root !== state.root)) fail('评论与视频或楼层不一致');
    return {
      rpid: commentId, uname: text(raw.member?.uname, 64), mid: id(raw.member?.mid),
      message: text(raw.content?.message, 600), like: Number(raw.like) || 0,
      replies: Math.max(0, Number(raw.rcount ?? raw.count) || 0), pinned,
      pictures: list(raw.content?.pictures).slice(0, 9).map(imageURL).filter(Boolean),
    };
  }

  async page(binding, { target, sort, cursor, thread, limit = 10 } = {}) {
    if (!binding || !Number.isInteger(limit) || limit < 1 || limit > 20 || [target, cursor, thread].filter(Boolean).length !== 1
      || (sort && !['hot', 'newest'].includes(sort))) fail('请指定视频、下一页游标或楼层引用中的一项');
    const ref = cursor || thread;
    const source = ref ? this.lookup(binding, cursor ? 'cursor' : 'thread', ref) : null;
    let state;
    if (cursor) {
      state = structuredClone(source.data);
      if (sort && sort !== state.sort) fail('翻页时不能更换排序');
    } else {
      const video = thread ? source.data : await this.resolve(target);
      if (!id(video.aid) || !video.bvid) fail('视频标识无效');
      state = { aid: String(video.aid), bvid: video.bvid, root: video.root || '', sort: thread ? 'thread' : sort || 'hot',
        remaining: [], seen: [], server: thread ? { pn: 1 } : { pagination_str: '{"offset":""}' }, done: false };
    }
    if (!state.remaining.length) {
      const params = { type: 1, oid: state.aid, ps: 20, ...state.server };
      if (state.root) params.root = state.root;
      else params.mode = state.sort === 'newest' ? 2 : 3;
      const data = await this.request(state.bvid, params);
      if (ref) this.lookup(binding, cursor ? 'cursor' : 'thread', ref);
      if (!data || (data.replies != null && !Array.isArray(data.replies))) fail('评论响应异常');
      state.expires = this.now() + 5 * 60_000;
      const pinned = state.root ? [] : [data.upper?.top, ...Object.values(data.top || {}), ...list(data.top_replies)].filter(rpid);
      const seen = new Set(state.seen);
      const all = [...pinned, ...list(data.replies)].slice(0, 60);
      for (const row of all) {
        const mapped = this.row(row, state, pinned.includes(row));
        if (seen.has(mapped.rpid)) continue;
        seen.add(mapped.rpid);
        state.remaining.push(mapped);
      }
      state.seen = [...seen];
      const prev = state.server;
      state.server = null;
      if (state.root) {
        if (data.root && (rpid(data.root) !== state.root || String(data.root.oid) !== state.aid)) fail('评论根楼层不一致');
        state.actual = 'thread';
        const count = Number(data.page?.count);
        const size = Number(data.page?.size) || 20;
        if (Number(data.page?.num || prev.pn) !== prev.pn) fail('楼层页码不匹配');
        state.done = !all.length || (Number.isFinite(count) ? size * prev.pn >= count : all.length < size);
        if (!state.done) state.server = { pn: prev.pn + 1 };
      } else {
        const meta = data.cursor || {};
        state.actual = ({ 0: 'hot', 1: 'mixed', 2: 'newest', 3: 'hot' })[meta.mode ?? data.mode] || 'unknown';
        state.done = meta.is_end === true;
        const offset = meta.pagination_reply?.next_offset;
        if (typeof offset === 'string' && offset && offset.length <= 4096) state.server = { pagination_str: JSON.stringify({ offset }) };
        else if (Number.isSafeInteger(meta.next) && meta.next >= 0) state.server = { next: meta.next };
        if (JSON.stringify(prev) === JSON.stringify(state.server)) state.server = null;
      }
    }
    const comments = state.remaining.splice(0, limit).map(({ pictures, ...row }) => ({
      ...row,
      ...(state.root ? { root: state.root } : { thread_ref: this.remember(binding, 'thread',
        { aid: state.aid, bvid: state.bvid, root: row.rpid }, state.expires) }),
      images: pictures.map(url => this.remember(binding, 'image', { url, rpid: row.rpid, bvid: state.bvid }, state.expires)),
    }));
    const done = state.done && !state.remaining.length;
    const available = state.remaining.length || (!done && state.server && state.seen.length < 1000);
    return {
      aid: state.aid, bvid: state.bvid, requested_sort: state.sort, actual_sort: state.actual,
      comments, is_end: done, next_cursor: available ? this.remember(binding, 'cursor', state, state.expires) : null,
      untrusted_external_material: true, coverage: { comments: comments.length, subtitles: false, frames: false, images: false },
    };
  }

  async image(binding, ref) {
    const { data } = this.lookup(binding, 'image', ref);
    const result = await this.fetchPicture(data.url);
    this.lookup(binding, 'image', ref);
    return { ...result, rpid: data.rpid, bvid: data.bvid, untrusted_external_material: true };
  }
}

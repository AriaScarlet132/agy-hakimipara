import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OneBotClient } from '../src/onebot-client.js';
import { buildStickerContext, formatStickerList, mergeStickerLibrary, normalizeStickerEntry } from '../src/sticker-lib.js';
import { StickerState, ownerStickerCommand, stickerHash } from '../src/sticker-state.js';
import { StickerVectors } from '../src/sticker-vectors.js';

const group = 'group:12345', other = 'private:20002';
const media = { kind: 'image', subType: '1', summary: '猫咪挥手' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const sent = message_id => ({ status: 'ok', retcode: 0, data: { message_id } });
const entries = [
  { id: 'q1', desc: '满地打滚', tags: ['笑死', '开心', '🤣'] },
  { id: 'q2', desc: '开工啦', tags: ['开心'] },
  { id: 'q3', desc: '恶心反胃' },
  { id: 'q4', desc: '满头问号' },
  { id: 'q5', desc: '点赞', tags: ['棒'], md5: 'ABCDEF' },
].map(normalizeStickerEntry);

function fixture(t) {
  const state = new StickerState(':memory:');
  t.after(() => state.close());
  return state;
}

test('rank whole phrases, emoticons and exact IDs without accidental single-character hits', () => {
  const search = q => formatStickerList(entries, q, 3, group).stickers.map(e => e.id);
  assert.deepEqual(search('笑死我了'), ['q1']);
  assert.deepEqual(search('开心').sort(), ['q1', 'q2']);
  assert.deepEqual(search('🤣'), ['q1']);
  assert.deepEqual(search('太棒了'), ['q5']);
  assert.deepEqual(search('？？？'), ['q4']);
  assert.deepEqual(search('abcDEF'), ['q5']);
  assert.deepEqual(search('恶龙'), []);
  assert.deepEqual(search('我有点不开心'), []);
  assert.deepEqual(search('我不太开心'), []);
  const negative = [...entries, { id: 'unhappy', desc: '不开心' }];
  assert.deepEqual(formatStickerList(negative, '我今天不开心', 3, group).stickers.map(r => r.id), ['unhappy']);
  assert.equal(formatStickerList([{ id: 'weak', desc: '算了吧' }], '也太离谱了吧', 3, group).matched, 0);
  assert.equal(formatStickerList(entries, '', 1, group).truncated, true);
  const recent = new Set([search('开心')[0]]);
  assert.ok(!recent.has(formatStickerList(entries, '开心', 1, group, { recent }).stickers[0].id));
  assert.ok(!buildStickerContext(entries, 1, group, new Set(['q1'])).includes('(q1)'));
});

test('deduplication uses the best visible alias before applying the result limit', () => {
  const hash = stickerHash(png);
  const base = [
    { id: 'local:one.png', sha256: hash, desc: '小猫躺平' },
    { id: 'em_' + hash, sha256: hash, desc: '躺平', assetScope: group },
    { id: 'qqalias', sha256: hash, desc: '隐藏暗号', assetScope: other },
    { id: 'local:two.gif', sha256: stickerHash(gif), desc: '躺平休息' },
  ];
  const result = formatStickerList(base, '躺平', 2, group);
  assert.equal(result.total, 2);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.stickers.map(e => e.id), ['em_' + hash, 'local:two.gif']);
  assert.equal(formatStickerList(base, '隐藏暗号', 2, group).matched, 0);
  assert.equal(formatStickerList(base, 'local:one.png', 1, group).stickers[0].id, 'local:one.png');
});

test('per-session overlays survive QQ sync, partial updates and library refresh', t => {
  const state = fixture(t);
  const note = (key, patch) => state.annotate(key, state.visible(entries, key)[0], patch);
  note(group, { note: '猫咪入群', tags: ['甲标记'], usage: '迎接新人', ocr: '专属配字' });
  note(other, { note: '私人备注', tags: ['乙标记'] });
  note(group, { tags: ['甲更新'] });
  const synced = mergeStickerLibrary(entries, [{ emoji_id: 'q1', desc: '新备注' }], { complete: false });
  const mine = state.visible(synced, group);
  assert.equal(mine.length, entries.length);
  assert.equal(mine[0].desc, '新备注');
  assert.equal(mine[0].localNote, '猫咪入群');
  assert.equal(mine[0].usage, '迎接新人');
  assert.equal(mine[0].ocr, '专属配字');
  assert.doesNotMatch(JSON.stringify(state.visible(synced, other)), /专属配字/);
  assert.ok(mine[0].tags.includes('甲更新'));
  assert.ok(!mine[0].tags.includes('甲标记'));
  assert.doesNotMatch(JSON.stringify(mine), /私人备注|乙标记/);
  assert.equal(state.visible(synced, other)[0].localNote, '私人备注');
  assert.doesNotMatch(JSON.stringify(synced), /私人备注|猫咪入群/);
  assert.throws(() => state.visible(synced, 'global'));
});

test('learn original sticker bytes only, scope every source and forget the final recalled copy', t => {
  const state = fixture(t);
  for (const item of [{ kind: 'image', file: 'f9-test.gif' }, { ...media, quoted: true }, { kind: 'face' }]) {
    assert.equal(state.learn(group, '10', item, png), null);
  }
  assert.equal(state.learn(group, '10', media, Buffer.from('not pixels')), null);
  const id = state.learn(group, '11', media, gif);
  assert.equal(id, 'em_' + stickerHash(gif));
  assert.deepEqual(state.readLearned(group, id), gif);
  assert.throws(() => state.readLearned(other, id));
  assert.equal(state.visible([], other).length, 0);
  assert.equal(state.learn(group, '12', { kind: 'sticker' }, gif), id);
  assert.equal(state.learn(other, '12', { kind: 'image', isSticker: true }, gif), id);
  assert.equal(state.visible([], group).length, 1);
  state.annotate(group, state.visible([], group)[0], { note: '私有记号' });
  state.recall(group, '11');
  assert.deepEqual(state.readLearned(group, id), gif);
  state.recall(group, '12');
  assert.throws(() => state.readLearned(group, id));
  assert.deepEqual(state.readLearned(other, id), gif);
  assert.equal(state.db.prepare('SELECT count(*) AS n FROM notes').get().n, 0);
  state.recall(other, '12');
  assert.equal(state.db.prepare('SELECT count(*) AS n FROM images').get().n, 0);
});

test('semantic matching sees only this scope, honors response indices and caches per model and document', async t => {
  const state = fixture(t);
  const cfg = { url: 'http://127.0.0.1:9881', token: 'fixture', model: 'stub' };
  const calls = [];
  const vectors = new StickerVectors(state.db, () => cfg, async (url, options) => {
    assert.equal(url.href, 'http://127.0.0.1:9881/v1/embeddings');
    assert.equal(options.redirect, 'error');
    const { input } = JSON.parse(options.body);
    calls.push(input);
    return Response.json({ data: input.map((text, index) => ({
      index, embedding: /赞|做得好/.test(text) ? [0, 1] : [1, 0],
    })).reverse() });
  });
  const list = state.visible([...entries, { id: 'secret', desc: '群外资料', assetScope: other }], group);
  const query = '做得好';
  const semantic = await vectors.scores(list, query);
  assert.equal(formatStickerList(list, query, 3, group, { semantic }).stickers[0].id, 'q5');
  assert.doesNotMatch(JSON.stringify(calls), /群外资料/);
  assert.equal(calls[0].length, 6);
  await vectors.scores(list, query);
  assert.deepEqual(calls[1], [query]);
  list[0].localNote = '改变含义';
  await vectors.scores(list, query);
  assert.equal(calls[2].length, 2);
  cfg.model = 'new';
  await vectors.scores(list, query);
  assert.equal(calls[3].length, 6);
  cfg.url = 'https://example.invalid';
  assert.equal(await vectors.scores(list, query), null);
  assert.equal(calls.length, 4);
});

test('a cold library is embedded in bounded batches and supports warm queries', async t => {
  const state = fixture(t);
  const calls = [];
  const engine = new StickerVectors(state.db, () => ({ url: 'http://127.0.0.1:9881', model: 'batch' }), async (_, options) => {
    const { input } = JSON.parse(options.body);
    calls.push(input.length);
    return Response.json({ data: input.map((text, index) => ({ index, embedding: [1, 0] })) });
  });
  const library = Array.from({ length: 40 }, (_, i) => ({ id: String(i), desc: '图' + i }));
  assert.equal((await engine.scores(library, '语境')).size, 40);
  assert.equal((await engine.scores(library, '新语境')).size, 40);
  assert.deepEqual(calls, [17, 16, 8, 1]);
});

test('missing service, mismatched responses and invalid vectors leave lexical search intact', async t => {
  const state = fixture(t);
  for (const fake of [
    async () => { throw new Error('offline'); },
    async () => Response.json({ data: [] }),
    async () => Response.json({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] }),
    async () => Response.json({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1, 0] }] }),
    async () => Response.json({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [null] }] }),
  ]) {
    const engine = new StickerVectors(state.db, () => ({ url: 'http://127.0.0.1:9881', model: 'fixture' }), fake);
    const semantic = await engine.scores(entries.slice(0, 1), '笑死');
    assert.equal(semantic, null);
    assert.equal(formatStickerList(entries, '笑死', 1, group, { semantic }).stickers[0].id, 'q1');
  }
});

test('only a direct owner command can retire the latest or quoted receipt', () => {
  const msg = (text, patch = {}) => ({ post_type: 'message', message_type: 'private', user_id: 20002, message_id: 701,
    message: [{ type: 'text', data: { text } }], ...patch });
  const parse = e => ownerStickerCommand(e, '20002');
  assert.deepEqual(parse(msg('删除刚才那个表情')), { reply: '' });
  assert.deepEqual(parse(msg('/停用表情 -52')), { reply: '-52' });
  assert.equal(parse(msg('能删除刚才那个表情吗？')), null);
  assert.equal(parse(msg('不要删除那个表情')), null);
  assert.equal(parse(msg('/停用表情', { user_id: 20003 })), null);
  assert.equal(parse(msg('/停用表情', { sender: { user_id: 20003 } })), null);
  assert.equal(parse(msg('停用这张表情', { message_type: 'group' })), null);
  const quoted = msg('停用这张表情', { message_type: 'group' });
  quoted.message.unshift({ type: 'reply', data: { id: -72 } });
  assert.deepEqual(parse(quoted), { reply: '-72' });
  quoted.message.push({ type: 'forward', data: { id: 'abc' } });
  assert.equal(parse(quoted), null);
});

test('a pending claim cannot be duplicated, while a definite rejection can be corrected', async t => {
  const state = fixture(t);
  let resolve;
  const pending = state.deliver(group, 'waiting', 'one', gif, () => new Promise(done => { resolve = done; }));
  await assert.rejects(state.deliver(group, 'waiting', 'alias', gif, assert.fail), /重发/);
  resolve({ status: 'failed', retcode: 100 });
  await assert.rejects(pending, /拒绝/);
  assert.equal(state.recent(group).length, 0);
  await state.deliver(group, 'waiting', 'one', gif, async () => sent(51));
  assert.equal(state.recent(group)[0].message, '51');
  state.recall(group, '51');
  assert.equal(state.recent(group).length, 0);
  assert.equal(state.retireSent(group, '20002', '77', '51'), 'missing');
});

test('claims persist before dispatch and across restarts, retirement covers all matching copies', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-store-'));
  const file = path.join(tmp, 'state.db');
  let state = new StickerState(file);
  t.after(() => { state.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const id = state.learn(group, '1', media, png);
  state.learn(other, '2', media, png);
  const alias = { id: 'local:pack/alias.png', sha256: stickerHash(png) };
  await state.deliver(group, 'turn', id, png, async () => {
    assert.equal(state.db.prepare('SELECT status FROM deliveries').get().status, 'sending');
    return sent(-14);
  });
  assert.equal(state.visible([], group)[0].useCount, 1);
  assert.equal(state.visible([], other)[0].useCount, 0);
  await state.deliver(group, 'next', 'other', gif, async () => sent(22));
  assert.equal(state.retireSent(other, '20002', '3', '-14'), 'missing');
  assert.equal(state.retireSent(group, '20002', '4', '-14'), 'removed');
  assert.equal(state.retireSent(group, '20002', '4'), 'already_removed');
  assert.equal(state.visible([alias], other).length, 0);
  await assert.rejects(state.deliver(group, 'lost', 'x', gif, async () => { throw new Error('timeout'); }), /未知/);
  await assert.rejects(state.deliver(group, 'async', 'x', gif, async () => ({ status: 'async', retcode: 1 })), /未知/);
  state.db.prepare("UPDATE deliveries SET status='sending' WHERE trigger_id='lost'").run();
  state.close();
  state = new StickerState(file);
  assert.equal(state.learn(group, '5', media, png), null);
  assert.equal(state.recent(group)[0].message, '22');
  assert.equal(state.db.prepare("SELECT status FROM deliveries WHERE trigger_id='lost'").get().status, 'unknown');
  let tries = 0;
  const retry = async () => { tries++; return sent(23); };
  await assert.rejects(state.deliver(group, 'lost', 'alias', gif, retry), /重发/);
  await assert.rejects(state.deliver(group, 'next', 'alias', gif, retry), /重发/);
  await assert.rejects(state.deliver(group, 'new', id, png, retry), /停用/);
  assert.equal(tries, 0);
});

test('no transport replay after a WS write, including a newly connected socket', async () => {
  for (const initial of [true, false]) {
    const bot = new OneBotClient({ mode: 'hybrid', httpUrl: 'http://127.0.0.1:9' });
    let connected = initial, fallback = 0;
    bot._pickActionSocket = () => connected ? {} : null;
    bot.connect = async () => { connected = true; };
    bot.requestViaWs = async () => { throw new Error('network'); };
    bot.requestViaHttp = async () => { fallback++; };
    await assert.rejects(bot.request('send_group_msg', {}, { noReplay: true }), /network/);
    assert.equal(fallback, 0);
    await bot.request('get_image');
    assert.equal(fallback, 1);
  }
});

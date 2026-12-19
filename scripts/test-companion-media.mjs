import assert from 'node:assert/strict';
import dns from 'node:dns';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { CommentReader } from '../src/bili-comments.js';
import { MediaQueue } from '../src/media-queue.js';
import { CompanionStore } from '../src/companion-store.js';
import { attachmentsOf, matchAttachment, readAttachment, processAttachment } from '../src/qq-attachments.js';
import { safeFetchAttachment } from '../src/safe-fetch.js';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { sniffImage, coverageNote, planAnimation, planNormalization } from '../src/media-normalize.js';
import { StickerVectors } from '../src/sticker-vectors.js';

function chunk(name, size, fill = () => {}) {
  const data = Buffer.alloc(size + 12);
  data.writeUInt32BE(size);
  data.write(name, 4);
  fill(data.subarray(8, 8 + size));
  return data;
}

test('APNG parsing follows chunk boundaries and uses actual frame controls including unseekable streams', () => {
  const frame = (n, d) => chunk('fcTL', 26, body => {
    body.writeUInt16BE(n, 20);
    body.writeUInt16BE(d, 22);
  });
  const start = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', 13, body => {
    body.writeUInt32BE(240); body.writeUInt32BE(110, 4); body[9] = 6;
  })];
  const png = Buffer.concat([...start, chunk('IDAT', 8, body => body.write('acTLfcTL')), chunk('IEND', 0)]);
  assert.equal(sniffImage(png).animated, false);
  for (const count of [3, 0xffffffff]) {
    const buf = Buffer.concat([...start, chunk('acTL', 8, b => b.writeUInt32BE(count)),
      frame(1, 4), chunk('IDAT', 1), frame(10, 0), frame(1, 2), chunk('IEND', 0)]);
    const info = sniffImage(buf);
    assert.equal(info.frames, 3);
    assert.equal(info.durationMs, 850);
    assert.deepEqual(info.times, [0, 250, 350]);
    assert.equal(planNormalization(info, buf.length).action, 'animate');
    assert.match(coverageNote(planAnimation(info)), /#3@0.35s/);
    assert.equal(sniffImage(buf.subarray(0, 32)).animated, false);
  }
  const layout = planAnimation({ frames: 1200, durationMs: 92000 });
  assert.equal(layout.partial, true);
  assert.equal(layout.points.at(-1).n, 599);
  assert.match(coverageNote(layout), /600\/1200/);
});

test('sticker warmup fills one batch, skips unchanged documents, rejects stale results and keeps keyword fallback', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const cfg = { model: 'v1', url: 'http://127.0.0.1:9881' };
  const batches = [];
  const vectors = new StickerVectors(db, () => cfg, async (_, options) => {
    const { input } = JSON.parse(options.body);
    batches.push(input.length);
    return Response.json({ data: input.map((s, index) => ({ index, embedding: [0.5, 0.5] })) });
  });
  const items = Array.from({ length: 19 }, (_, i) => ({ id: String(i), desc: '猫' + i }));
  assert.equal(await vectors.warm(items), 16);
  assert.equal(await vectors.warm(items), 3);
  assert.equal(await vectors.warm(items), 0);
  assert.equal(vectors.status(items).indexed, items.length);
  items[8].ocr = '喵喵';
  let fresh = true;
  const pending = vectors.warm(items, () => fresh);
  fresh = false;
  assert.equal(await pending, 0);
  assert.equal(vectors.status(items).indexed, items.length - 1);
  assert.equal(await vectors.warm(items), 1);
  assert.equal((await vectors.scores(items, '猫猫')).size, items.length);
  assert.deepEqual(batches, [16, 3, 1, 1, 1]);
  assert.equal(vectors.status().mode, 'hybrid');
  cfg.enabled = false;
  assert.equal(await vectors.scores(items, '猫'), null);
  assert.equal(vectors.status().mode, 'lexical');
});

const group = 'group:12345', other = 'group:23456';
function jobFixture(t) {
  const store = new CompanionStore(':memory:');
  const queue = new MediaQueue(store, { concurrency: 1 });
  for (const scope of [group, other]) store.record(scope, { id: '11', author: '34000', observed: 1, content: 'hello' });
  t.after(() => store.db.close());
  return { store, queue };
}
const image = { mime: 'image/png', buffer: Buffer.from('png fixture') };
const req = { kind: 'image', refs: ['11'], fingerprint: 'sensitive prompt' };

test('media products are scope-bound, deduplicated, and reused without repeating uncertain sends', async t => {
  const { store, queue } = jobFixture(t);
  let renders = 0, sends = 0;
  const render = async () => { renders++; return image; };
  const send = async () => { sends++; throw Object.assign(new Error(), { deliveryStatus: 'rejected' }); };
  const first = queue.submit(group, req, render, send);
  assert.equal(queue.submit(group, req, render).id, first.id);
  assert.equal((await first.done).delivery, 'rejected');
  assert.equal((await queue.submit(group, req, render, send).done).status, 'ready');
  assert.equal(renders, 1);
  assert.equal(sends, 1);
  assert.throws(() => queue.result(other, first.id), /没有/);
  assert.deepEqual(queue.result(group, first.id).buffer, image.buffer);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM media_tasks').get()).includes('sensitive prompt'));
  const outcome = await queue.deliver(group, first.id, async (result, guard) => {
    guard();
    assert.deepEqual(result.buffer, image.buffer);
    throw new Error('lost connection');
  });
  assert.equal(outcome.delivery, 'unknown');
  await assert.rejects(queue.deliver(group, first.id, send), /重发/);
  assert.equal(sends, 1);
  queue.confirmReceipt(other, first.id, '5');
  assert.equal(queue.get(group, first.id).delivery, 'unknown');
  queue.confirmReceipt(group, first.id, '5');
  assert.equal(queue.get(group, first.id).delivery, 'confirmed');
  await assert.rejects(queue.deliver(group, first.id, send), /重发/);
  assert.equal(sends, 1);
  queue.revoke(group, '11');
  assert.equal(store.db.prepare('SELECT count(*) n FROM media_results').get().n, 0);
});

test('cancelling running or queued media jobs never delivers late results; recall stops a pending send', async t => {
  const { queue, store } = jobFixture(t);
  const lock = Promise.withResolvers();
  let sends = 0, renders = 0;
  const work = async () => { renders++; await lock.promise; return image; };
  const first = queue.submit(group, req, work, () => sends++);
  const second = queue.submit(other, req, work, () => sends++);
  await Promise.resolve();
  assert.equal(queue.get(group, first.id).status, 'running');
  assert.equal(queue.get(other, second.id).status, 'queued');
  assert.throws(() => queue.cancel(other, first.id), /没有/);
  queue.cancel(group, first.id);
  queue.cancel(other, second.id);
  lock.resolve();
  assert.equal((await first.done).status, 'cancelled');
  assert.equal((await second.done).status, 'cancelled');
  assert.equal(renders, 1);
  const ready = await queue.submit(group, req, work).done;
  const waiting = Promise.withResolvers();
  const sending = queue.deliver(group, ready.id, async (_, guard) => {
    await waiting.promise;
    guard();
    sends++;
    return { messageId: 23 };
  });
  store.suppress(group, '11');
  queue.revoke(group, '11');
  waiting.resolve();
  await assert.rejects(sending, /没有/);
  assert.equal(sends, 0);
});

test('gateway attachment refresh is bound to the exact sender, group, message, index and file', async t => {
  const { store } = jobFixture(t);
  const raw = { message_type: 'group', message_id: 11, user_id: 34000, group_id: 12345,
    message: [{ type: 'text' }, { type: 'video', data: { file: 'v.mp4', url: 'https://example.invalid/old' } }] };
  const ref = attachmentsOf(raw.message)[0];
  assert.equal(ref.index, 1);
  const signed = value => attachmentsOf([{ type: 'file',
    data: { file: 'https://fixture.qq.com/v.mp4?signature=/' + value } }])[0];
  assert.equal(signed('temporary').name, 'v.mp4');
  assert.deepEqual(signed('temporary'), signed('new'));
  assert.ok(!JSON.stringify(ref).includes('example.invalid'));
  let fetches = 0;
  const source = store.input(group, '11');
  const read = msg => matchAttachment(group, source, 1, ref.tag, msg);
  for (const patch of [{ recalled: true }, { is_recalled: true }, { user_id: 12345 }, { message_id: 10 }, { group_id: 1 }, { message_type: 'private' }, { message: [] }]) {
    assert.throws(() => read({ ...raw, ...patch }), /mismatch/);
  }
  const buffer = await readAttachment({ scope: group, source, ref, check() {}, bot: { async getMessage() {
    raw.message[1].data.url = fetches ? 'fresh' : 'expired';
    return raw;
  } }, async download(url) {
    fetches++;
    if (url === 'expired') throw Object.assign(new Error('expired'), { refreshable: true });
    assert.equal(url, 'fresh');
    return Buffer.from('good');
  } });
  assert.equal(buffer.toString(), 'good');
  assert.equal(fetches, 2);
  for (const url of ['file:///etc/hosts', 'https://qq.com.example.invalid/', 'http://127.0.0.1/', 'http://user@qq.com/']) {
    await assert.rejects(safeFetchAttachment(url, 512), /不支持/);
  }
  assert.equal(attachmentsOf([{ type: 'file', data: { name: 'anything.exe' } }]).length, 0);
  assert.equal(attachmentsOf([{ type: 'file', data: { name: 'folder/a.png' } }])[0].kind, 'picture');
  assert.equal(attachmentsOf([{ type: 'file', data: { name: 'song.mp3' } }])[0].kind, 'song');
  await assert.rejects(processAttachment({ kind: 'video', buffer: Buffer.from('not a video') }), /invalid_stream/);
});

test('Bili cursor carries remaining rows, rejects other bindings, and never leaks a picture URL', async () => {
  let time = 0;
  const calls = [];
  const row = id => ({ oid: 123, rpid_str: String(id), member: { uname: '某人' }, content: { message: '片段',
    pictures: [{ img_src: 'https://i0.hdslb.com/1.jpg' }, { img_src: 'https://127.0.0.1/x' }] } });
  const reader = new CommentReader({ now: () => time, resolve: async () => ({ aid: 123, bvid: 'BV1GJ411x7h7' }),
    request: async (_, params) => {
      calls.push(params);
      if (params.root) return { page: { num: 1, size: 20, count: 1 }, replies: [{ ...row(101), root_str: params.root }] };
      if (params.next) return { replies: [row(2), row(3)], cursor: { is_end: true, mode: 3 } };
      return { top_replies: [row(1)], replies: [row(1), row(2)], cursor: { next: 10, mode: 1 } };
    }, fetchPicture: async url => { assert.ok(url.startsWith('https://i0.hdslb.com/')); return { bytes: 102 }; },
  });
  const a = await reader.page(group, { target: 'av123', limit: 1 });
  assert.equal(a.actual_sort, 'mixed');
  assert.equal(a.comments[0].images.length, 1);
  assert.ok(!JSON.stringify(a).includes('hdslb'));
  const img = a.comments[0].images[0];
  await assert.rejects(reader.image(other, img), /失效/);
  assert.equal((await reader.image(group, img)).bytes, 102);
  await assert.rejects(reader.page(other, { cursor: a.next_cursor }), /失效/);
  const b = await reader.page(group, { cursor: a.next_cursor });
  assert.equal(b.comments[0].rpid, '2');
  assert.equal(calls.length, 1);
  const c = await reader.page(group, { cursor: b.next_cursor });
  assert.equal(c.comments.length, 1);
  assert.equal(c.comments[0].rpid, '3');
  assert.equal(c.is_end, true);
  const thread = await reader.page(group, { thread: a.comments[0].thread_ref });
  assert.equal(thread.comments[0].root, '1');
  reader.request = async () => {
    time = 300001;
    return { replies: [], cursor: { is_end: true } };
  };
  await assert.rejects(reader.page(group, { cursor: b.next_cursor }), /失效/);
  await assert.rejects(reader.image(group, img), /失效/);
});

test('timeouts return the existing job and cancelling queued work releases the slot immediately', async t => {
  const { queue } = jobFixture(t);
  const pending = Promise.withResolvers();
  const first = queue.submit(group, req, () => pending.promise);
  const read = await queue.wait(group, first, 1);
  assert.equal(read.pending, true);
  assert.equal(read.status, 'running');
  const second = queue.submit(other, req, async () => image);
  assert.equal((await queue.wait(other, second, 0)).status, 'queued');
  assert.equal((await queue.wait(group, queue.submit(group, req), 0)).reused, true);
  queue.cancel(other, second.id);
  assert.equal((await second.done).status, 'cancelled');
  assert.equal(queue.active.has(second.id), false);
  await assert.rejects(queue.wait(other, first, 1), /没有/);
  pending.resolve(image);
  const ready = await queue.wait(group, first);
  assert.equal(ready.pending, false);
  assert.equal(ready.id, read.id);
  assert.equal(ready.delivery, 'not_sent');
  const sent = Promise.withResolvers();
  const delivery = queue.deliver(group, first.id, () => sent.promise);
  assert.equal((await queue.wait(group, first, 0)).pending, true);
  sent.resolve({ messageId: 10 });
  assert.equal((await delivery).delivery, 'confirmed');
});

test('attachment downloads abort both sides without switching to another address', async t => {
  const controller = new AbortController();
  let attempts = 0, closed = 0;
  t.mock.method(dns.promises, 'lookup', async () => ['1.1.1.1', '8.8.8.8'].map(address => ({ address, family: 4 })));
  t.mock.method(https, 'request', (_, connected) => {
    attempts++;
    const socket = () => Object.assign(new EventEmitter(), { destroy: () => { closed++; } });
    const req = socket();
    req.end = () => {
      connected(Object.assign(socket(), { statusCode: 200 }));
      controller.abort();
    };
    return req;
  });
  const reader = await import('../src/safe-fetch.js?offline-abort');
  await assert.rejects(reader.safeFetchAttachment('https://fixture.qq.com/file', 100, controller.signal), { name: 'AbortError' });
  assert.equal(attempts, 1);
  assert.equal(closed, 2);
});

test('transcript segments are only in the detailed result, never in list, status or progress', async t => {
  const { queue } = jobFixture(t);
  const words = '虚构对白';
  const request = queue.submit(group, { ...req, kind: 'video' }, async () => ({
    ...image, summary: { transcript: { status: 'transcribed', segments: [{ text: words }] } },
  }));
  const progress = await queue.wait(group, request);
  assert.equal(progress.result.transcript.status, 'transcribed');
  for (const row of [progress, queue.list(group), queue.get(group, request.id)]) {
    assert.ok(!JSON.stringify(row).includes(words));
  }
  assert.equal(queue.result(group, request.id).result.transcript.segments[0].text, words);
});

test('QQ image fallback and bounded video ranges keep the URL and byte checks', async t => {
  const api = await import('../src/safe-fetch.js?qq-fixture');
  const url = 'https://multimedia.nt.qq.com.cn/download?appid=1&spec=0&rkey=fixture';
  const calls = [];
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  t.mock.method(dns.promises, 'lookup', async () => [{address:'1.1.1.1',family:4}]);
  t.mock.method(https, 'request', (options, connected) => {
    const obj = () => Object.assign(new EventEmitter(), { destroy() { this.destroyed = true; } });
    const req = obj();
    req.end = () => {
      calls.push(options);
      const range = options.headers.range;
      const res = Object.assign(obj(), { statusCode: range ? 206 : 200, headers: range
        ? { 'content-range': 'bytes 0-11/99' }
        : { 'content-length': options.path.includes('spec=720') ? '12' : '99' } });
      connected(res);
      if (!res.destroyed) { res.emit('data', png); res.emit('end'); }
    };
    return req;
  });
  const result = await api.fetchQQImage(url, 16);
  assert.equal(result.thumbnail, true);
  assert.deepEqual(result.buffer, png);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, '/download?appid=1&spec=720&rkey=fixture');
  await assert.rejects(api.fetchQQImage('https://example.org/download?spec=0',16), /超过/);
  assert.equal(calls.length, 3);
  assert.deepEqual(await api.safeFetchAttachment(url,12,undefined,{start:0,end:11,total:99}), png);
  assert.equal(calls.at(-1).headers.range, 'bytes=0-11');
  await assert.rejects(api.safeFetchAttachment(url,12,undefined,{start:1,end:12,total:99}), /不匹配/);
  await assert.rejects(api.safeFetchAttachment(url,12,undefined,{start:0,end:12,total:99}), /范围/);
  for(const bad of [url.replace('https:', 'http:'),url.replace('/download','/other'),
      url.replace('.cn/', '.cn.evil.example/'),url.replace('.cn/', '.cn:444/')]) {
    await assert.rejects(api.safeFetchAttachment(bad, 16), /不支持/);
  }
});

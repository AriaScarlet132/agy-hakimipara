import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { detailWindow, withVideoSlot } from '../src/video-detail.js';
import { segmentRange } from '../src/bili-detail.js';
import { processAttachment, attachmentsOf, readAttachment } from '../src/qq-attachments.js';
import { sniffImage } from '../src/media-normalize.js';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

for (const args of [[-1], [NaN], [null], [0, 0], [0, 0.1], [0, 13], [30, Infinity], [86401]]) {
  assert.throws(() => detailWindow(...args));
}
await withVideoSlot(async () => assert.rejects(() => withVideoSlot(() => {}), /正在处理/));
await assert.rejects(() => withVideoSlot(() => { throw Error('test'); }), /test/);
assert.equal(await withVideoSlot(() => 1), 1);
for (const v of [0, 1]) {
  const pos = v ? 40 : 32;
  const box = Buffer.alloc(pos + 36);
  box.writeUInt32BE(box.length);
  box.write('sidx', 4);
  box[8] = v;
  box.writeUInt32BE(1000, 16);
  box.writeUInt32BE(16, pos - 8);
  box.writeUInt16BE(3, pos - 2);
  for (let i = pos; i < box.length; i += 12) {
    box.writeUInt32BE(100, i);
    box.writeUInt32BE(4000, i + 4);
  }
  const start = box.length + 16;
  assert.deepEqual(segmentRange(box, 0, detailWindow(4)), { first: start+100, last: start+199 });
  assert.deepEqual(segmentRange(box, 0, detailWindow(5, 9)), { first: start+100, last: start+299 });
  assert.throws(() => segmentRange(box, 0, detailWindow(12)));
  box.writeUInt32BE(13 * 1024 * 1024, pos);
  assert.throws(() => segmentRange(box, 0, detailWindow(1)), /12 MiB/);
  box[pos] = 128;
  assert.throws(() => segmentRange(box, 0, detailWindow(1)));
}

const dir = mkdtempSync(join(tmpdir(), 'hakimi-test-video-'));
try {
  const file = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=320x180:rate=10:duration=70', '-c:v', 'libx264', '-g', '20', '-threads', '1', '-preset', 'ultrafast', '-movflags', '+faststart', file]);
  const buffer = readFileSync(file);
  const video = (window, signal) => processAttachment({ kind: 'video', buffer, window, signal });
  assert.equal((await video()).summary.coverage.grid, '3x3');
  const still = await video(detailWindow(60.25));
  assert.deepEqual(still.summary.coverage.frames, [60.3]);
  assert.equal(sniffImage(still.buffer).width, 320);

  // A virtual padded MP4 exercises the production range reader without
  // downloading media or allocating the whole 64 MiB fixture.
  const size = 64 * 1024 ** 2;
  const fileData = { name: 'clip.mp4', file_id: 'test', file_size: size, url: 'https://fixture.qq.com/a' };
  const raw = { message_id: 1, group_id: 2, user_id: 3, message_type: 'group', message: [{ type: 'file', data: fileData }] };
  const source = { scope: 'group:2', id: '1', author: '3', observed: 1 };
  const opts = { scope: source.scope, source, ref: attachmentsOf(raw.message)[0],
    bot: { getMessage: async () => raw }, check() {} };
  await assert.rejects(readAttachment(opts), /file_too_large/);
  let transferred = 0;
  const ranged = await readAttachment({ ...opts, allowVideoRanges: true, async download(url, length, signal, range) {
    assert.equal(range.total, size);
    assert.equal(range.end - range.start + 1, length);
    assert.ok(length <= 4 * 1024 ** 2);
    transferred += length;
    const bytes = Buffer.alloc(length);
    if (range.start < buffer.length) buffer.copy(bytes, 0, range.start, range.end + 1);
    return bytes;
  } });
  const clip = await processAttachment({ kind: 'video', buffer: ranged, window: detailWindow(60.25) });
  assert.deepEqual(clip.buffer, still.buffer);
  assert.equal(clip.summary.coverage.downloadedBytes, transferred);
  assert.ok(transferred < 40 * 1024 ** 2);
  fileData.file_size = 513 * 1024 ** 2;
  await assert.rejects(readAttachment({ ...opts, allowVideoRanges: true, ref: attachmentsOf(raw.message)[0] }), /file_too_large/);
  const motion = await video(detailWindow(57.1, 69.1));
  assert.deepEqual(motion.summary.coverage.frames, [57.1, 61.1, 65.1, 69.1]);
  assert.equal(sniffImage(motion.buffer).width, 644);
  const tail = await video(detailWindow(69, 71));
  assert.equal(tail.summary.coverage.partial, true);
  assert.deepEqual(tail.summary.coverage.frames, [69, 69.7]);
  await assert.rejects(() => video(detailWindow(71)));
  await assert.rejects(() => video(detailWindow(2), AbortSignal.abort()));
  console.log('PASS: video detail, single frame, motion, end of file, cancellation, old grid, SIDX, busy guard');
} finally { rmSync(dir, { recursive: true, force: true }); }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractDetail } from './video-detail.js';

const maxHeader = 256 * 1024;
const maxMedia = 12 * 1024 ** 2;

// ISO BMFF sidx: first_offset is relative to the end of the box. Accept
// only a flat index with bounded offsets; do not follow nested references.
export function segmentRange(header, index, { startSec, endSec }) {
  const box = header.subarray(index);
  const fail = () => { throw new Error('视频分段索引无效或不受支持'); };
  if (box.length < 32 || box.readUInt32BE() !== box.length || box.toString('ascii', 4, 8) !== 'sidx') fail();
  const version = box[8], scale = box.readUInt32BE(16);
  if (!scale || version > 1 || (version && box.length < 40)) fail();
  const integer = pos => version ? Number(box.readBigUInt64BE(pos)) : box.readUInt32BE(pos);
  let ticks = integer(20), offset = header.length + integer(version ? 28 : 24);
  let pos = version ? 40 : 32;
  const count = box.readUInt16BE(pos - 2);
  if (pos + 12 * count !== box.length) fail();
  let first;
  for (let i = 0; i < count; i++, pos += 12) {
    const bytes = box.readUInt32BE(pos), duration = box.readUInt32BE(pos + 4);
    if (!bytes || bytes >= 0x80000000 || !duration ||
        !Number.isSafeInteger(offset + bytes) || !Number.isSafeInteger(ticks + duration)) fail();
    ticks += duration;
    if (ticks / scale > startSec) first ??= offset;
    offset += bytes;
    if (first != null && (ticks / scale > (endSec ?? startSec) + 0.1 || i === count - 1)) {
      if (offset - first > maxMedia) throw new Error('片段超过 12 MiB，请缩短时间范围');
      return { first, last: offset - 1 };
    }
  }
  throw new Error('起点超出可播放时长');
}

export async function biliDetail({ videos, window, ffmpeg, fetchRange, signal }) {
  const track = (Array.isArray(videos) ? videos : [])
    .filter(v => /^avc1/i.test(v?.codecs) && v.id <= 64 && v.width * v.height <= 1280 * 720 &&
      (v.segment_base?.index_range || v.SegmentBase?.indexRange))
    .sort((a, b) => b.id - a.id)[0];
  if (!track) throw new Error('当前视频没有可用的分段画面，请改用预览');
  const range = /^(\d+)-(\d+)$/.exec(track.segment_base?.index_range || track.SegmentBase.indexRange);
  if (!range || +range[1] < 8 || +range[2] >= maxHeader || +range[2] <= +range[1]) throw new Error('视频索引范围无效');
  const backups = track.backupUrl || track.backup_url;
  const urls = [...new Set([track.baseUrl || track.base_url, ...(Array.isArray(backups) ? backups : [])])]
    .filter(Boolean).sort((a, b) => Number(/\.mcdn\./i.test(a)) - Number(/\.mcdn\./i.test(b)));
  let header, url;
  for (const candidate of urls.slice(0, 2)) {
    try {
      header = await fetchRange(candidate, 0, +range[2]);
      url = candidate;
      break;
    } catch { signal.throwIfAborted(); }
  }
  if (!header) throw new Error('未获得视频分段索引，无法细看');
  const { first, last } = segmentRange(header, +range[1], window);
  const chunk = await fetchRange(url, first, last).catch(() => { throw new Error('目标视频片段下载失败'); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-dash-'));
  try {
    const file = path.join(dir, 'clip.mp4');
    fs.writeFileSync(file, header.subarray(0, +range[1]));
    fs.appendFileSync(file, chunk);
    const { buffer, summary } = await extractDetail({ ffmpeg, file, window, signal, fragmented: true });
    return { mode: 'detail', mimeType: 'image/jpeg', bytes: buffer.length,
      base64: buffer.toString('base64'), note: summary.note, coverage: summary.coverage,
      source: { width: track.width, height: track.height, downloadedBytes: header.length + chunk.length } };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

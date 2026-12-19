import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MiB = 1024 * 1024;
const invalid = reason => Object.assign(new Error(reason), { publicReason: reason });

// FFmpeg never receives a network URL. Populate a private, sparse MP4 using
// the same validated, sender-bound QQ range reader for every chunk.
export async function prepareQQVideo({ source, input, window, ffmpeg, signal, env }) {
  const { size, read } = source;
  if (!Number.isSafeInteger(size) || size <= 40 * MiB || size > 512 * MiB) throw invalid('视频大小无效');
  if (!ffmpeg) throw invalid('缺少 FFmpeg，无法读取视频');
  const fd = fs.openSync(input, 'wx+', 0o600);
  let downloadedBytes = 0;
  async function load(start, end) {
    while (start < end) {
      signal?.throwIfAborted();
      const n = Math.min(4 * MiB, end - start);
      if (downloadedBytes + n > 40 * MiB) throw invalid('所选片段超过 40 MiB，请缩短时间范围');
      const data = await read(start, start + n - 1);
      if (!Buffer.isBuffer(data) || data.length !== n) throw invalid('QQ 视频分段不完整');
      if (fs.writeSync(fd, data, 0, n, start) !== n) throw invalid('视频暂存失败');
      downloadedBytes += n;
      start += n;
    }
  }
  try {
    fs.ftruncateSync(fd, size);
    await load(0, MiB);
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('ascii', 4, 8) !== 'ftyp') throw invalid('大视频仅支持带索引的 MP4');
    // Some encoders put moov after mdat. Read only metadata at either end.
    await load(size - 2 * MiB, size);
    const probe = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    const start = Math.max(0, (window?.startSec ?? 0) - 2);
    const end = (window ? window.endSec ?? window.startSec : 12) + 1;
    let packets, duration;
    try {
      const { stdout } = await run(probe, [
        '-v', 'quiet', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2',
        '-threads', '1', '-max_pixels', '9437184', '-select_streams', 'V:0',
        '-read_intervals', start + '%+' + (end - start + 5),
        '-show_entries', 'format=duration:packet=pts_time,pos,size', '-of', 'json', input,
      ], { signal, timeout: 6000, killSignal: 'SIGKILL', maxBuffer: MiB, env, windowsHide: true });
      const info = JSON.parse(stdout);
      duration = Number(info.format?.duration);
      packets = info.packets;
    } catch {
      signal?.throwIfAborted();
      throw invalid('大视频索引读取失败');
    }
    if (!Number.isFinite(duration) || duration <= 0 || !packets?.length) throw invalid('未找到可用的视频索引');
    if (window && window.startSec >= duration) throw invalid('起点超出视频时长');
    let first = size, last = 0, until = -1;
    for (const packet of packets) {
      const pos = Number(packet.pos), len = Number(packet.size), t = Number(packet.pts_time);
      if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(len) || pos < 0 || len < 1 ||
          pos + len > size || !Number.isFinite(t)) throw invalid('视频索引异常');
      first = Math.min(first, pos);
      last = Math.max(last, pos + len);
      until = Math.max(until, t);
      if (t >= end) break;
    }
    if (until < Math.min(end - 1, duration - 1)) throw invalid('视频关键帧间隔过长，请改选时间');
    const left = Math.max(MiB, first - 65536);
    const right = Math.min(size - 2 * MiB, last + 65536);
    if (right - left > 40 * MiB - downloadedBytes) throw invalid('所选片段超过 40 MiB，请缩短时间范围');
    await load(left, right);
    return { durationSec: duration, downloadedBytes, sourceBytes: size };
  } finally {
    fs.closeSync(fd);
  }
}

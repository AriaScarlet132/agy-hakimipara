import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const run = promisify(execFile);
const MiB = 1024 ** 2;
const invalid = reason => Object.assign(new Error(reason), { publicReason: reason });

export function detailWindow(startSec, endSec) {
  if (!Number.isFinite(startSec) || startSec < 0 || startSec > 86400 ||
      (endSec !== undefined && (!Number.isFinite(endSec) || endSec > 86400 ||
        endSec - startSec < 0.25 || endSec - startSec > 12))) {
    throw invalid('startSec 需为 0–86400 秒，endSec 可省略或比起点晚 0.25–12 秒');
  }
  return { startSec, endSec };
}

// Both entry points share one decoder slot in the bridge process. Never queue
// unbounded downloads behind a busy decoder on the two-core server.
let busy = false;
export async function withVideoSlot(task) {
  if (busy) throw invalid('视频正在处理，请稍后再试');
  busy = true;
  try { return await task(); } finally { busy = false; }
}

// DASH fragments keep their original presentation timestamps. For a regular
// QQ file input seeking resets timestamps to zero at the requested position.
export async function extractDetail({ ffmpeg, file, window, signal, fragmented = false }) {
  const { startSec, endSec } = detailWindow(window.startSec, window.endSec);
  if (!ffmpeg) throw invalid('缺少 FFmpeg，无法细看画面');
  const count = endSec === undefined ? 1 : 4;
  const span = (endSec ?? startSec) - startSec;
  const origin = fragmented ? 0 : startSec;
  const targets = Array.from({ length: count }, (_, i) => startSec - origin + i * span / 3);
  const select = targets.map((t, i) => `eq(selected_n,${i})*gte(t,${t.toFixed(6)})`).join('+');
  const edge = count === 1 ? 1280 : 636;
  const vf = [
    `select='${select}'`,
    `scale='min(iw,${edge})':'min(ih,${edge})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    'showinfo',
    ...(count === 4 ? ['tile=2x2:padding=4:color=black'] : []),
  ].join(',');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-detail-'));
  try {
    const out = path.join(dir, 'detail.jpg');
    const { stderr } = await run(ffmpeg, [
      '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-filter_threads', '1',
      '-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
      '-max_pixels', '9437184', '-threads', '1',
      ...(fragmented ? ['-copyts'] : ['-ss', startSec.toFixed(6), '-t', String(span + 1)]),
      '-i', file, '-map', '0:V:0', '-an', '-sn', '-dn', '-vf', vf,
      '-threads', '1', '-frames:v', '1', '-q:v', '3', '-update', '1', out,
    ], { cwd: dir, signal, windowsHide: true, timeout: 15_000, killSignal: 'SIGKILL',
      maxBuffer: MiB, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    const frames = [...stderr.matchAll(/Parsed_showinfo[^\n]*?\bpts_time:\s*([-+.\deE]+)/g)]
      .slice(0, count).map(m => Number((origin + Number(m[1])).toFixed(3)));
    if (!frames.length || frames.some((t, i) => !Number.isFinite(t) || t < origin + targets[i] - 0.01 ||
        t > origin + targets[i] + 1) || !fs.existsSync(out)) throw invalid('未取得目标时间的画面，请核对视频时长');
    const size = fs.statSync(out).size;
    if (!size || size > MiB) throw invalid('细看图片超出大小限制');
    return { buffer: fs.readFileSync(out), mime: 'image/jpeg', summary: {
      coverage: { ...window, frames, grid: count === 1 ? '1x1' : '2x2', partial: frames.length !== count },
      note: '按时间从左到右、从上到下，frames 为实际秒数。空格无画面，仅抽帧，未听音频。',
      untrusted_external_material: true,
    } };
  } catch (err) {
    signal?.throwIfAborted();
    if (err.publicReason) throw err;
    throw invalid(err.killed ? '细看解码超时' : '无法解码目标画面');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

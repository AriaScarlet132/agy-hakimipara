import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { digest } from './companion-store.js';
import { sanitizeUntrustedText } from './qq-model-view.js';
import { resolveFfmpeg } from './voice-core.js';
import { sniffImage, normalizeImageForModel } from './media-normalize.js';
import { prepareQQVideo } from './qq-video-range.js';
import { extractDetail } from './video-detail.js';
import { safeFetchAttachment } from './safe-fetch.js';

const run = promisify(execFile);
const MiB = 1024 * 1024;
const invalid = reason => Object.assign(new Error(reason), { publicReason: reason });
const types = {
  picture: /\.(png|jpe?g|webp|gif|apng)$/i,
  video: /\.(mp4|m4v|mov|mkv|webm|3gp)$/i,
  song: /\.(mp3|m4a|wav|flac|ogg)$/i,
};
const caps = { video: 40 * MiB, picture: 8 * MiB, song: 24 * MiB };

export function attachmentsOf(segments) {
  if (!Array.isArray(segments)) return [];
  return segments.slice(0, 100).flatMap((segment, index) => {
    if (!['video', 'file'].includes(segment?.type)) return [];
    const d = segment.data || {};
    const file = String(d.file || '').split(/[?#]/, 1)[0];
    const name = sanitizeUntrustedText(path.win32.basename(String(d.name || d.file_name || file)
      .split(/[?#]/, 1)[0])).slice(-120);
    const kind = segment.type === 'video' ? 'video' : Object.keys(types).find(k => types[k].test(name));
    if (!kind) return [];
    const bytes = Math.max(0, Number(d.file_size || d.size) || 0);
    const identity = String(d.file_id || d.id || file || name);
    const tag = digest(JSON.stringify([segment.type, index, identity, bytes]));
    return [{ index, kind, bytes, name: name || kind, tag }];
  }).slice(0, 8);
}

export function matchAttachment(scope, source, index, tag, msg, allowVideoRanges = false) {
  const [kind, peer] = scope.split(':');
  if (msg?.recalled || msg?.is_recalled || !source || !source.observed || source.recovered || source.suppressed || source.scope !== scope
      || String(msg?.message_id) !== source.id || String(msg?.sender?.user_id ?? msg?.user_id) !== source.author
      || (msg?.user_id != null && String(msg.user_id) !== source.author)
      || (msg?.message_type && msg.message_type !== kind)
      || (kind === 'group' ? String(msg?.group_id) !== peer : source.author !== peer || msg?.group_id != null)) {
    throw invalid('source_mismatch');
  }
  const item = attachmentsOf(msg.message).find(a => a.index === index && a.tag === tag);
  if (!item) throw invalid('source_mismatch');
  const canSeek = allowVideoRanges && item.kind === 'video' && Number.isSafeInteger(item.bytes) && item.bytes <= 512 * MiB;
  if (!canSeek && item.bytes > caps[item.kind]) throw invalid('file_too_large');
  return { ...item, data: msg.message[index].data };
}

// Resolve every URL via a fresh, same-sender gateway read. File paths and URLs
// supplied in tool arguments are never used, even on lookup failure.
export async function readAttachment({ bot, scope, source, ref, check, signal, allowVideoRanges = false, download = safeFetchAttachment }) {
  let previous = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    const msg = await bot.getMessage(source.id, { timeoutMs: 7000 });
    const item = matchAttachment(scope, source, ref.index, ref.tag, msg, allowVideoRanges);
    check();
    const d = item.data;
    const file = String(d.file_id || d.id || '');
    let url = d.url;
    if ((!url || attempt) && file && file.length <= 255 && !/[\0\r\n]/.test(file)) {
      const group = scope.startsWith('group:');
      const params = group ? { group_id: Number(scope.slice(6)), file_id: file, busid: Number(d.busid) || 0 } : { file_id: file };
      const data = await bot.call(group ? 'get_group_file_url' : 'get_private_file_url', params, { timeoutMs: 7000 });
      url = data?.url || data?.download_url || url;
    }
    if (!url || url === previous) throw invalid('link_unavailable');
    previous = url;
    check();
    try {
      if (allowVideoRanges && item.kind === 'video' && item.bytes > caps.video) {
        // Validate the first range while an expired gateway URL can still
        // be refreshed. Subsequent reads must use this same URL and size.
        let head = await download(url, MiB, signal, { start: 0, end: MiB - 1, total: item.bytes });
        check();
        return { size: item.bytes, async read(start, end) {
          check();
          if (head && start === 0 && end === MiB - 1) {
            const part = head;
            head = null;
            return part;
          }
          const part = await download(url, end - start + 1, signal, { start, end, total: item.bytes })
            .catch(error => {
              signal?.throwIfAborted();
              throw error.publicReason ? error : invalid('QQ 视频分段下载失败');
            });
          check();
          return part;
        } };
      }
      const buffer = await download(url, caps[item.kind], signal);
      check();
      if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > caps[item.kind]) throw invalid('file_too_large');
      return buffer;
    } catch (error) {
      if (attempt || !error.refreshable) {
        signal?.throwIfAborted();
        if (error.publicReason) throw error;
        throw invalid(error.code === 'MEDIA_TOO_LARGE' ? 'file_too_large' : 'QQ 附件下载失败');
      }
    }
  }
  throw invalid('link_unavailable');
}

function validStream(buf) {
  const marker = buf.toString('ascii', 0, 4);
  return buf.length >= 16 && (buf.toString('ascii', 4, 8) === 'ftyp' || buf.readUInt32BE() === 0x1a45dfa3
    || ['RIFF', 'OggS', 'fLaC'].includes(marker) || marker.startsWith('ID3') || (buf[0] === 255 && (buf[1] & 224) === 224));
}

function configured(file, folder = false) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.startsWith('\\\\')) return false;
  try { return folder ? fs.statSync(file).isDirectory() : fs.statSync(file).isFile(); }
  catch { return false; }
}

// Never pass bridge credentials to optional local processing programs.
function workerEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|systemroot|windir|comspec|temp|tmp|tmpdir|localappdata|appdata|programfiles(?:\(x86\))?|userprofile|home|lang|lc_all|cuda_path|cuda_visible_devices)$/i.test(key)));
  return { ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' };
}

export function mediaCapabilities(cfg = {}) {
  cfg ??= {};
  return {
    asr: configured(cfg.asrPython) && configured(cfg.asrModel, true),
    cover: configured(cfg.songWorker),
    fullSong: configured(cfg.songWorker) && cfg.fullSong === true,
  };
}

async function transcribe(dir, wav, cfg, signal) {
  if (!mediaCapabilities(cfg).asr) return { status: 'not_configured' };
  const out = path.join(dir, 'speech.json');
  const worker = fileURLToPath(new URL('../scripts/companion-asr.py', import.meta.url));
  await run(cfg.asrPython, ['-I', '-B', worker, wav, cfg.asrModel, out], {
    windowsHide: true, timeout: 105_000, signal, cwd: dir, maxBuffer: 256 * 1024,
    env: workerEnv(),
  });
  if (fs.statSync(out).size > MiB) throw invalid('invalid_transcript');
  const raw = JSON.parse(fs.readFileSync(out, 'utf8'));
  const lines = raw.segments.slice(0, 60).map(row => ({
    from: Number(row.from), to: Number(row.to), text: sanitizeUntrustedText(String(row.text)).slice(0, 120),
  }));
  return { status: lines.length ? 'transcribed' : 'no_speech', method: 'local_asr', segments: lines,
    partial: raw.segments.length > lines.length, untrusted_external_material: true };
}

export async function processAttachment({ buffer, kind, ffmpegPath, cfg = {}, signal, speech = false, window, songMode = 'clip', start = 0 }) {
  const ffmpeg = resolveFfmpeg({ ffmpegPath });
  if (kind === 'picture') {
    const info = sniffImage(buffer);
    if (!info || info.width * info.height > 25000000) throw invalid('invalid_picture');
    const normalized = await normalizeImageForModel(buffer, 'image/' + info.format, { ffmpegPath, timeoutMs: 15000 });
    if (!normalized.ok) throw invalid('image_unavailable');
    return { mime: normalized.mimeType, buffer: normalized.buffer, summary: { note: normalized.note || '', picture: true } };
  }
  const ranged = kind === 'video' && !Buffer.isBuffer(buffer) && typeof buffer?.read === 'function';
  if (!ranged && (!['video', 'song'].includes(kind) || !validStream(buffer))) throw invalid('invalid_stream');
  if (ranged && speech) throw invalid('超过 40 MiB 的视频只支持画面，请关闭转写');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-watch-'));
  const input = path.join(dir, 'original.bin');
  const wav = path.join(dir, 'audio.wav');
  const transcode = async (file, args, offset, length, inspect = false) => {
    signal?.throwIfAborted();
    return run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', inspect ? 'info' : 'error', '-y',
      '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav,ogg,flac',
      '-max_pixels', '16777216', '-threads', '1', '-filter_threads', '1', '-ss', String(offset), '-t', String(length), '-i', file, ...args],
    { cwd: dir, signal, windowsHide: true, timeout: 30_000, maxBuffer: MiB, env: workerEnv() });
  };
  try {
    if (ranged) {
      const meta = await prepareQQVideo({ source: buffer, input, window, ffmpeg, signal, env: workerEnv() });
      const result = await extractDetail({ ffmpeg, file: input, window: window ||
        { startSec: 0, endSec: Math.min(12, Math.max(0.25, meta.durationSec - 0.1)) }, signal });
      Object.assign(result.summary.coverage, meta);
      return result;
    }
    fs.writeFileSync(input, buffer);
    if (kind === 'song') {
      if (!Number.isInteger(start) || start < 0 || start > 3600 || !['clip', 'cover', 'full'].includes(songMode)) throw invalid('invalid_song_request');
      const full = songMode === 'full';
      if (songMode !== 'clip' && (!mediaCapabilities(cfg).cover || (full && !mediaCapabilities(cfg).fullSong))) throw invalid('song_worker_disabled');
      // A configured local renderer takes only two bridge-owned WAV paths.
      await transcode(input, ['-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wav], full ? 0 : start, full ? 240 : 30);
      // A successful ffmpeg exit can still be a header-only file if the offset
      // is past the end. Require at least 100 ms of 24 kHz mono PCM.
      if (fs.statSync(wav).size < 4800) throw invalid('empty_audio');
      if (songMode === 'clip') return { buffer: fs.readFileSync(wav), mime: 'audio/wav', summary: { mode: 'clip', start, maxSeconds: 30 } };
      const out = path.join(dir, 'cover.wav');
      await run(cfg.songWorker, [wav, out], { windowsHide: true, cwd: dir, signal, timeout: 160_000, maxBuffer: MiB, env: workerEnv() });
      const stat = fs.lstatSync(out);
      if (!stat.isFile() || stat.size > 12 * MiB || stat.size < 4800) throw invalid('invalid_audio');
      const result = fs.readFileSync(out);
      if (result.toString('ascii', 0, 4) !== 'RIFF' || result.toString('ascii', 8, 12) !== 'WAVE') throw invalid('invalid_audio');
      return { buffer: result, mime: 'audio/wav', summary: { mode: songMode, start: full ? 0 : start, maxSeconds: full ? 240 : 30 } };
    }
    if (window) return await extractDetail({ ffmpeg, file: input, window, signal });
    const grid = path.join(dir, 'grid.jpg');
    const vf = "select='isnan(prev_selected_t)+gte(t-prev_selected_t,6)',scale=320:260:force_original_aspect_ratio=decrease,"
      + 'showinfo,tile=3x3:padding=3:margin=3:color=white';
    const { stderr } = await transcode(input, ['-an', '-vf', vf, '-frames:v', '1', '-q:v', '4', grid], 0, 54, true);
    const seconds = [...stderr.matchAll(/Parsed_showinfo[^\n]*pts_time:\s*([0-9.]+)/g)].slice(0, 9).map(m => Number(m[1]));
    if (!seconds.length || !fs.existsSync(grid) || fs.statSync(grid).size > MiB) throw invalid('no_video_frames');
    let transcript = { status: 'not_requested' };
    if (speech) {
      transcript = { status: 'not_configured' };
      if (mediaCapabilities(cfg).asr) {
        try {
          await transcode(input, ['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], 0, 90);
          transcript = await transcribe(dir, wav, cfg, signal);
        } catch { transcript = { status: 'unavailable' }; }
      }
    }
    signal?.throwIfAborted();
    return { mime: 'image/jpeg', buffer: fs.readFileSync(grid), summary: {
      coverage: { frames: seconds, grid: '3x3', sampleWindowSeconds: 54, subtitles: false, audioWindowSeconds: transcript.status === 'transcribed' ? 90 : 0 },
      transcript, untrusted_external_material: true,
    } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

#!/usr/bin/env node
/**
 * 本地 Qwen3 TTS 服务启动器（供 Windows 计划任务 AgyHakimiparaTts 使用）。
 * 注入 PYTHONPATH 并把 stdout/stderr 写入 tts-runtime/service.{out,err}.log。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const parent = path.resolve(import.meta.dirname, '..', '..');
const qqbot = path.join(parent, 'qqbot');
const dataDir = process.env.QQ_CAT_DATA_DIR || path.join(parent, 'agy-hakimipara-data');
const PYTHON_EXE = process.env.TTS_PYTHON_EXE || path.join(qqbot, 'tts', '.venv', 'Scripts', 'python.exe');
const TTS_DIR = process.env.TTS_RUNTIME_DIR || path.join(dataDir, 'tts-runtime');
const BEAR_AGENT_ROOT = process.env.TTS_PYTHONPATH || path.join(qqbot, 'bear-agent');
const SERVER_PY = path.join(TTS_DIR, 'server.py');
const OUT_LOG = path.join(TTS_DIR, 'service.out.log');
const ERR_LOG = path.join(TTS_DIR, 'service.err.log');
const PID_FILE = path.join(TTS_DIR, 'service.pid');

const outFd = fs.openSync(OUT_LOG, 'a');
const errFd = fs.openSync(ERR_LOG, 'a');

const existingPyPath = process.env.PYTHONPATH ? `${BEAR_AGENT_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : BEAR_AGENT_ROOT;
const child = spawn(PYTHON_EXE, ['-B', '-u', SERVER_PY], {
  cwd: TTS_DIR,
  env: {
    ...process.env,
    PYTHONPATH: existingPyPath,
  },
  stdio: ['ignore', outFd, errFd],
  windowsHide: true,
});

try { fs.closeSync(outFd); } catch {}
try { fs.closeSync(errFd); } catch {}
if (child.pid) {
  try { fs.writeFileSync(PID_FILE, `${child.pid}\n`, 'utf8'); } catch {}
}

function stopChild(sig) {
  try { child.kill(sig); } catch {}
}

process.on('SIGINT', () => stopChild('SIGINT'));
process.on('SIGTERM', () => stopChild('SIGTERM'));

child.on('exit', (code) => {
  process.exit(code ?? 0);
});

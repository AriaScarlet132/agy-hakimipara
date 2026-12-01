#!/usr/bin/env node
/**
 * 一键免密在默认浏览器打开 QQ 猫猫全屏控制台 (scripts/open-console.mjs)
 *
 * 自动读取 ~/.gemini/antigravity-qq-cat/ 下的 consolePort 与 state/console-token，
 * 当客户端内嵌 WebContentsView 偶发异常或希望大屏查看时，直接秒开免输密码的完整控制台。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureRuntimeInitialized, resolveDataDir } from '../src/runtime-paths.js';

const dataDir = resolveDataDir();
try {
  ensureRuntimeInitialized(dataDir);
} catch {}

let port = 3120;
let token = '';

try {
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (Number.isInteger(Number(cfg.consolePort)) && Number(cfg.consolePort) > 0) {
    port = Number(cfg.consolePort);
  }
  if (typeof cfg.consoleToken === 'string' && cfg.consoleToken.trim()) {
    token = cfg.consoleToken.trim();
  }
} catch {}

if (!token) {
  try {
    token = fs.readFileSync(path.join(dataDir, 'state', 'console-token'), 'utf8').trim();
  } catch {}
}

const url = token
  ? `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  : `http://127.0.0.1:${port}/`;

if (process.platform === 'win32') {
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
} else if (process.platform === 'darwin') {
  spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
} else {
  spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

console.log(`[console] 已在默认浏览器打开 QQ 猫猫控制台 (端口 ${port})`);

#!/usr/bin/env node
/**
 * 一键免密在默认浏览器打开 AGY哈基米控制台 (scripts/open-console.mjs)
 *
 * 自动确保后台本地桥接已启动，读取 ~/.gemini/agy-hakimipara/（或重定向目录）下的
 * consolePort 与 consoleToken，直接秒开免输密码的完整全屏控制台。
 */

import fs from 'node:fs';
import path from 'node:path';
import { ensureRuntimeInitialized, resolveDataDir } from '../src/runtime-paths.js';
import { ensureBridgeRunning, launchSystemBrowserUrl } from '../src/mcp-console-app.js';

const dataDir = resolveDataDir();
try {
  ensureRuntimeInitialized(dataDir);
} catch {}

const port = await ensureBridgeRunning();
let token = '';

try {
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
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

launchSystemBrowserUrl(url);
console.log(`[console] 已在系统默认浏览器免密打开 AGY哈基米控制台 (端口 ${port})`);

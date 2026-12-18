#!/usr/bin/env node
/**
 * 跨平台轻量桥接守护脚本（兼容 Windows + QQ_CAT_DATA_DIR）。
 *
 * 职责：
 *   1. 单实例锁（<dataDir>/state/daemon.lock），防止重复拉起多个守护进程。
 *   2. 托管启动 src/bridge.js；当用户在控制台点击「重启桥接」（exit 0）或进程异常退出时自动拉起。
 *   3. 连续快速崩溃时采用指数退避（3s -> 5s -> 10s -> 15s -> 30s），避免空转刷日志。
 *
 * 用法：
 *   node scripts/run-bridge-daemon.mjs --data-dir "../agy-hakimipara-data"
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../src/runtime-paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = path.resolve(__dirname, '..');
const BRIDGE_ENTRY = path.join(CODE_ROOT, 'src', 'bridge.js');

function parseDataDirArg(argv) {
  const idx = argv.indexOf('--data-dir');
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return resolveDataDir();
}

const DATA_DIR = parseDataDirArg(process.argv.slice(2));
const STATE_DIR = path.join(DATA_DIR, 'state');
const DAEMON_LOCK = path.join(STATE_DIR, 'daemon.lock');
const BRIDGE_LOCK = path.join(STATE_DIR, 'bridge.lock');
const DAEMON_LOG = path.join(STATE_DIR, 'daemon.log');
const BRIDGE_STDIO_LOG = path.join(STATE_DIR, 'daemon-bridge.log');

fs.mkdirSync(STATE_DIR, { recursive: true });

function stamp() {
  return new Date().toLocaleString('zh-CN', { hour12: false });
}

function log(message) {
  const line = `${stamp()} [daemon] ${message}\n`;
  try { fs.appendFileSync(DAEMON_LOG, line, 'utf8'); } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockPid(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// 1. 守护单实例检查
const existingDaemonPid = readLockPid(DAEMON_LOCK);
if (existingDaemonPid && existingDaemonPid !== process.pid && isPidAlive(existingDaemonPid)) {
  log(`已有守护进程运行中（PID ${existingDaemonPid}），当前实例退出`);
  process.exit(0);
}
fs.writeFileSync(DAEMON_LOCK, `${process.pid}\n`, 'utf8');

function releaseDaemonLock() {
  try {
    if (readLockPid(DAEMON_LOCK) === process.pid) fs.unlinkSync(DAEMON_LOCK);
  } catch {}
}

let child = null;
let stopping = false;
let restartTimer = null;
let rapidCrashCount = 0;

const BACKOFF_MS = [3000, 5000, 10000, 15000, 30000];

function trimLogIfLarge(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (st.size > maxBytes) {
      const buf = fs.readFileSync(filePath);
      fs.writeFileSync(filePath, buf.subarray(Math.max(0, buf.length - 512 * 1024)));
    }
  } catch {}
}

function scheduleRestart(delayMs, reason) {
  if (stopping) return;
  if (restartTimer) clearTimeout(restartTimer);
  log(`${reason}，${Math.round(delayMs / 1000)}s 后重新拉起 bridge.js`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startBridge();
  }, delayMs);
}

function startBridge() {
  if (stopping || child) return;

  // 若已有其他 bridge.js 进程存活，先等待，避免争抢锁或端口
  const existingBridgePid = readLockPid(BRIDGE_LOCK);
  if (existingBridgePid && isPidAlive(existingBridgePid)) {
    scheduleRestart(5000, `检测到已有桥接进程（PID ${existingBridgePid}）存活`);
    return;
  }
  if (existingBridgePid) {
    try { fs.unlinkSync(BRIDGE_LOCK); } catch {}
    log(`清理过期桥接锁文件（PID ${existingBridgePid}）`);
  }

  trimLogIfLarge(DAEMON_LOG);
  trimLogIfLarge(BRIDGE_STDIO_LOG);

  const startedAt = Date.now();
  const outFd = fs.openSync(BRIDGE_STDIO_LOG, 'a');
  log(`启动 bridge.js（dataDir=${DATA_DIR}）`);

  child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: CODE_ROOT,
    env: {
      ...process.env,
      QQ_CAT_DATA_DIR: DATA_DIR,
    },
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  try { fs.closeSync(outFd); } catch {}

  const pid = child.pid;
  log(`bridge.js 已启动（PID ${pid}）`);

  child.on('error', (err) => {
    log(`启动 bridge.js 出错：${err?.message ?? err}`);
  });

  child.on('exit', (code, signal) => {
    const uptimeMs = Date.now() - startedAt;
    child = null;
    if (stopping) {
      log(`bridge.js（PID ${pid}）随守护退出（code=${code} signal=${signal}）`);
      return;
    }
    if (code === 0 || uptimeMs >= 30_000) {
      rapidCrashCount = 0;
      scheduleRestart(3000, `bridge.js（PID ${pid}）已退出（code=${code} signal=${signal}）`);
    } else {
      const idx = Math.min(rapidCrashCount, BACKOFF_MS.length - 1);
      rapidCrashCount += 1;
      scheduleRestart(BACKOFF_MS[idx], `bridge.js（PID ${pid}）短时异常退出（code=${code} signal=${signal}，uptime=${uptimeMs}ms）`);
    }
  });
}

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  log(`收到停止信号（${sig}），正在关闭桥接…`);
  if (!child) {
    releaseDaemonLock();
    process.exit(0);
    return;
  }
  const c = child;
  const killTimer = setTimeout(() => {
    try { c.kill('SIGKILL'); } catch {}
    releaseDaemonLock();
    process.exit(0);
  }, 5000);
  c.once('exit', () => {
    clearTimeout(killTimer);
    releaseDaemonLock();
    process.exit(0);
  });
  try { c.kill('SIGTERM'); } catch {}
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('exit', releaseDaemonLock);

log(`守护进程已启动（PID ${process.pid}）`);
startBridge();

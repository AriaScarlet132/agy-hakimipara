#!/usr/bin/env node
/**
 * Antigravity 客户端 Sidecar 入口 (sidecars/cat_studio/main.mjs)
 *
 * 当插件在 Antigravity 客户端启用后，宿主会自动在后台启动本进程：
 * 1. 在 ANTIGRAVITY_SIDECAR_WEB_PORT 端口提供客户端右侧面板（Aux Pane）免密内嵌控制台 UI；
 * 2. 同时在固定本地端口（默认 3120，可在面板配置）运行 OneBot v11 反向 WebSocket 与内部 MCP 网关；
 * 3. 所有个人配置与状态保存在 ~/.gemini/antigravity-qq-cat/，与插件代码完全隔离。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRuntimeInitialized, resolveDataDir } from '../../src/runtime-paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = resolveDataDir();
process.env.QQ_CAT_DATA_DIR = dataDir;
ensureRuntimeInitialized(dataDir);

const sidecarPortRaw = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
    || process.env.ANTIGRAVITY_SIDECAR_PORT
    || process.env.PORT
    || '',
  10,
);
const sidecarPort = Number.isFinite(sidecarPortRaw) && sidecarPortRaw >= 0 ? sidecarPortRaw : 0;
const sidecarToken = String(
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
    || process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN
    || process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
    || '',
).trim();

process.env.QQ_CAT_SIDECAR_MODE = '1';
if (sidecarPort > 0) {
  process.env.QQ_CAT_SIDECAR_PORT = String(sidecarPort);
}
if (sidecarToken) {
  process.env.QQ_CAT_SIDECAR_TOKEN = sidecarToken;
}

// 启动桥接主程序（内部会同时挂载固定桥接端口与 Sidecar 面板端口）
await import('../../src/bridge.js');

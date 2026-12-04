#!/usr/bin/env node
/**
 * 桌面插件本地安装入口已禁用 (scripts/install-local.mjs)
 *
 * CLI-only 分支以独立 Web 控制台 + 官方 agy CLI 方式运行，
 * 不安装到 Antigravity 桌面端插件目录 (~/.gemini/config/plugins/)，
 * 避免依赖桌面客户端常驻或影响主账号客户端环境。
 */

export function installLocalPlugin() {
  throw new Error('CLI-only 分支已禁用向桌面客户端插件目录安装；请直接通过 `npm start`（独立 Web 控制台）运行。');
}

const isMain = process.argv[1] && process.argv[1].endsWith('install-local.mjs');
if (isMain) {
  console.error('[install] ⛔ CLI-only 分支不向 Antigravity 桌面客户端安装插件。');
  console.error('[install] 请使用独立数据目录与 `npm start` 启动独立 Web 控制台（详见 CLI_ONLY.md）。');
  process.exit(1);
}

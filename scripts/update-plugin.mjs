#!/usr/bin/env node
/**
 * 命令行更新入口 (scripts/update-plugin.mjs)
 *
 * CLI-only 分支已禁用未经审核的上游自动更新与内部 LS MCP 热刷新，
 * 避免改造代码被原版覆盖或触发任何非公开内部 RPC。
 */

import { checkPluginUpdate, DEFAULT_BRANCH, UPSTREAM_BASE_COMMIT, UPSTREAM_GITHUB_REPO } from '../src/self-updater.js';

const checkOnly = process.argv.includes('--check');

const status = await checkPluginUpdate();
console.log(`[update] 当前分支: ${DEFAULT_BRANCH}`);
console.log(`[update] 本地版本: v${status.local.version} (${status.local.shortSha || '未记录 SHA'})`);
console.log(`[update] 上游基线: ${UPSTREAM_GITHUB_REPO} @ ${UPSTREAM_BASE_COMMIT.slice(0, 7)}`);
console.log(`[update] 状态: ${status.message}`);

if (checkOnly) {
  process.exit(0);
}

console.error('[update] ⛔ 已阻止自动覆盖更新：请使用 `git fetch upstream` 手动审核合并，并重新执行 `npm test` 合规与回归测试。');
process.exit(1);

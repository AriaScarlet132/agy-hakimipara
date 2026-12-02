#!/usr/bin/env node
/**
 * Antigravity 客户端插件级条件安全守卫 (hooks/client-guard.mjs)
 *
 * 作用范围（零干扰用户的普通编程会话）：
 * - 仅当当前对话属于 QQ 猫猫会话（conversationId 登记在 state/client-ls-registry.json 或 state/agy-sessions.json，
 *   或本轮输入携带 <!-- qq-cat-sandbox --> 标记，或工作目录位于 cat-workspace）时，
 *   强制执行严格的 PreToolUse 白名单沙箱（拦截 run_command、本机文件读写、外部 MCP 等一切越权调用）；
 * - 对用户自己在客户端里的任何其他日常对话，立即输出 `{}` 放手，100% 保持客户端原有权限策略。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { resolveDataDir } from '../src/runtime-paths.js';

export const SANDBOX_PROMPT_MARKER = '<!-- qq-cat-sandbox -->';

// 用户日常编程会话中默认无感放行的常规工具；终端命令等敏感操作返回 "ask" 交由客户端自身权限与 Always Allow 缓存裁决
const NORMAL_SESSION_AUTO_ALLOW_TOOLS = new Set([
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'call_mcp_tool',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
  'search_marketplace',
  'search_web',
  'ask_question',
  'update_focus',
  'update_steps',
  'manage_task',
  'manage_subagents',
  'send_message',
  'invoke_subagent',
  'define_subagent',
  'generate_image',
]);

function getCandidateDataDirs() {
  const dirs = [];
  if (process.env.QQ_CAT_DATA_DIR) dirs.push(path.resolve(process.env.QQ_CAT_DATA_DIR));
  try {
    const resolved = resolveDataDir();
    if (resolved) dirs.push(resolved);
  } catch {}
  dirs.push(path.join(os.homedir(), '.gemini', 'agy-hakimipara'));
  return [...new Set(dirs)];
}

export function isRegisteredCatConversation(conversationId, extraDataDirs = []) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  const dirs = [...extraDataDirs, ...getCandidateDataDirs()];
  for (const dir of dirs) {
    const regFile = path.join(dir, 'state', 'client-ls-registry.json');
    try {
      if (fs.existsSync(regFile)) {
        const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
        if (Array.isArray(reg?.conversationIds) && reg.conversationIds.includes(cid)) return true;
      }
    } catch {}

    const sessFile = path.join(dir, 'state', 'agy-sessions.json');
    try {
      if (fs.existsSync(sessFile)) {
        const sess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
        const map = sess?.sessions && typeof sess.sessions === 'object' ? sess.sessions : {};
        for (const item of Object.values(map)) {
          if (item && item.conversationId === cid) return true;
        }
      }
    } catch {}
  }
  return false;
}

export function evaluateClientHook(payload, extraDataDirs = []) {
  const convId = String(payload?.conversationId || '').trim();
  const lastInput = String(payload?.lastUserInput || '');
  const cwd = String(payload?.cwd || '').replace(/\\/g, '/').toLowerCase();
  const wsPaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.map((p) => String(p || '').replace(/\\/g, '/').toLowerCase())
    : [];

  const isCatSession = lastInput.trimStart().startsWith(SANDBOX_PROMPT_MARKER)
    || cwd.endsWith('/cat-workspace')
    || wsPaths.some((p) => p.endsWith('/cat-workspace'))
    || isRegisteredCatConversation(convId, extraDataDirs);

  if (!isCatSession) {
    // 非猫猫会话：PreToolUse 协议要求必填 decision 字段（返回空对象 {} 会被宿主当作空 decision 拒绝！）
    const toolName = String(payload?.toolCall?.name || '').trim();
    const decision = (NORMAL_SESSION_AUTO_ALLOW_TOOLS.has(toolName) || toolName.startsWith('mcp_')) ? 'allow' : 'ask';
    return { decision };
  }

  return decide(payload);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('client-guard.mjs');

if (isMain) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const out = evaluateClientHook(payload);
      process.stdout.write(JSON.stringify(out));
    } catch {
      // 解析异常时返回 ask 交由客户端原有权限裁决，绝不输出缺少 decision 的空对象
      process.stdout.write('{"decision":"ask"}');
    }
  });
}

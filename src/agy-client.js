import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';

export const AGY_BACKEND_MODES = ['agy-cli'];
export const AGY_EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh'];
export const AGY_CLI_PERMISSION_MODES = ['default', 'accept-edits', 'auto', 'plan'];

export const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  maxContextTokens: 80000,
  maxTurnsPerConv: 25,
  idleResetMinutes: 55,
  idleMinTokens: 25000,
  carryoverMessages: 14,
});

export function normalizeContextGuardConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (val, def, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_CONTEXT_GUARD.enabled,
    maxContextTokens: clampInt(src.maxContextTokens, DEFAULT_CONTEXT_GUARD.maxContextTokens, 15000, 500000),
    maxTurnsPerConv: clampInt(src.maxTurnsPerConv, DEFAULT_CONTEXT_GUARD.maxTurnsPerConv, 3, 500),
    idleResetMinutes: clampInt(src.idleResetMinutes, DEFAULT_CONTEXT_GUARD.idleResetMinutes, 0, 1440),
    idleMinTokens: clampInt(src.idleMinTokens, DEFAULT_CONTEXT_GUARD.idleMinTokens, 5000, 300000),
    carryoverMessages: clampInt(src.carryoverMessages, DEFAULT_CONTEXT_GUARD.carryoverMessages, 0, 40),
  };
}

const EFFORT_LABELS = {
  low: { name: '低 (Low)', description: '快速响应，轻度思考' },
  medium: { name: '中 (Medium)', description: '均衡速度与推理质量' },
  high: { name: '高 (High)', description: '深度思考，适合复杂语境' },
  xhigh: { name: '极高 (XHigh)', description: '超深推理预算' },
  max: { name: '最大 (Max)', description: '最高思考预算' },
};

const SENSITIVE_ARG_KEY_RE = /(?:^|[_-])(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential)$/i;
const MODEL_HAS_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export function classifyCliError(errorText = '', { spawnError = null, timedOut = false, exitCode = 0 } = {}) {
  const msg = String(errorText || spawnError?.message || '').trim();
  const code = String(spawnError?.code || '').toUpperCase();
  if (code === 'ENOENT' || /enoent|not recognized as an internal|command not found|未检测到 agy cli/i.test(msg)) {
    return 'cli_missing';
  }
  if (timedOut || /timed?\s*out|deadline exceeded/i.test(msg)) {
    return 'timeout';
  }
  if (/authentication required|not authenticated|not logged in|login required|please sign in|unauthorized|invalid_grant|re-?authenticate|token expired|unauthenticated/i.test(msg)) {
    return 'auth_required';
  }
  if (/quota|rate\s*limit|too many requests|resource_exhausted|\b429\b|credits?\s*exhausted|limit\s*(?:reached|exceeded)|out of credits/i.test(msg)) {
    return 'quota_exhausted';
  }
  if (spawnError || exitCode !== 0 || msg) {
    return 'cli_error';
  }
  return '';
}

export function normalizeCliPermissionMode(rawMode = '') {
  const s = String(rawMode || '').trim().toLowerCase();
  if (!s || s === 'default') return '';
  if (AGY_CLI_PERMISSION_MODES.includes(s)) return s;
  return '';
}

export function classifyAgyModelGroup(id, name = '') {
  const s = String(id || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (s.startsWith('gemini-4-neon')) return 'Gemini 4 Neon';
  if (s.startsWith('gemini-4-carbon')) return 'Gemini 4 Carbon';
  if (s.startsWith('gemini-4-argon')) return 'Gemini 4 Argon';
  if (s.startsWith('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (s.startsWith('gemini-3.8-flash') || s.includes('flash')) return 'Gemini 3.8 Flash';
  if (s.includes('orchestrator') || n.includes('orchestrator')) return 'Gemini Orchestrator';
  if (s.startsWith('gemini')) return 'Gemini';
  if (s.startsWith('claude-opus')) return 'Claude Opus';
  if (s.startsWith('claude-sonnet')) return 'Claude Sonnet';
  if (s.startsWith('claude')) return 'Claude';
  if (s.startsWith('gpt-oss')) return 'GPT-OSS';
  if (s.startsWith('gpt')) return 'GPT';
  return '其他模型';
}

export function resolveAgyBinary(configuredPath = '') {
  const explicit = String(configuredPath || '').trim();
  if (explicit) return explicit;

  const fromEnv = String(process.env.AGY_BIN || process.env.AGY_BINARY_PATH || '').trim();
  if (fromEnv) return fromEnv;

  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'agy.exe' : 'agy';
  const candidates = [];

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/homebrew/bin/agy');
  }

  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    candidates.push(path.join(trimmed, exeName));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible entries
    }
  }

  return candidates[0] || exeName;
}

export function parseAgyModelsOutput(stdout) {
  const text = String(stdout ?? '');
  const seen = new Set();
  const models = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let id = '';
    let name = '';
    if (line.includes('\t')) {
      const tabIdx = line.indexOf('\t');
      id = line.slice(0, tabIdx).trim();
      name = line.slice(tabIdx + 1).trim();
    } else {
      const multiSpace = line.match(/^([A-Za-z0-9._:/-]+)\s{2,}(.+)$/);
      if (!multiSpace) continue;
      id = multiSpace[1].trim();
      name = multiSpace[2].trim();
    }
    if (!id || !/^[A-Za-z0-9._:/-]+$/.test(id)) continue;
    if (id.toLowerCase() === 'gemini-pro-orchestrator-argon') continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: name || id,
      group: classifyAgyModelGroup(id, name),
    });
  }
  return models;
}

export function normalizeAgyToolName(toolName, toolInfo) {
  const rawName = String(toolName || toolInfo?.name || '').trim();
  const params = toolInfo?.parameters && typeof toolInfo.parameters === 'object' ? toolInfo.parameters : {};

  if (rawName === 'call_mcp_tool') {
    const rawServer = String(params.ServerName || params.serverName || params.server_name || '').trim();
    const mcpTool = String(params.ToolName || params.toolName || params.tool_name || '').trim();
    const cleanServer = rawServer.replace(/^(?:qq-cat-runtime_|agy-hakimipara_)/, '');
    if (cleanServer && mcpTool) {
      return `mcp__${cleanServer}__${mcpTool}`;
    }
    if (mcpTool) return mcpTool;
    return rawName;
  }

  const dunderMatch = rawName.match(/^mcp__(?:qq-cat-runtime_|agy-hakimipara_)([^_]+)__(.+)$/);
  if (dunderMatch) {
    return `mcp__${dunderMatch[1]}__${dunderMatch[2]}`;
  }

  const singleMatch = rawName.match(/^mcp_(?:qq-cat-runtime_|agy-hakimipara_)(onebot-host|onebot|web-search-safe|bear-tools)_(.+)$/);
  if (singleMatch) {
    return `mcp__${singleMatch[1]}__${singleMatch[2]}`;
  }

  return rawName || 'unknown_tool';
}

function extractToolArgs(rawToolName, toolInfo) {
  const params = toolInfo?.parameters;
  if (!params || typeof params !== 'object') return {};
  if (rawToolName === 'call_mcp_tool') {
    if (params.Arguments !== undefined) return params.Arguments;
    if (params.arguments !== undefined) return params.arguments;
  }
  return params;
}

function sanitizeForLive(value, depth = 0) {
  if (depth > 6) return '[…]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 4000 ? `${value.slice(0, 4000)}…(截断，共 ${value.length} 字符)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeForLive(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_ARG_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeForLive(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function normalizeAgyUsage(raw, model) {
  if (!raw || typeof raw !== 'object') return undefined;
  const hasAnyNumericField = [
    raw.input_tokens,
    raw.inputTokens,
    raw.cache_read_tokens,
    raw.cacheReadTokens,
    raw.cache_write_tokens,
    raw.cache_creation_tokens,
    raw.cacheWriteTokens,
    raw.output_tokens,
    raw.outputTokens,
    raw.thinking_tokens,
    raw.reasoning_tokens,
    raw.reasoningTokens,
    raw.total_tokens,
    raw.totalTokens,
  ].some((v) => v !== undefined && v !== null && Number.isFinite(Number(v)));
  if (!hasAnyNumericField) return undefined;

  const pickOptional = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && Number.isFinite(Number(v))) {
        return Math.max(0, Math.round(Number(v)));
      }
    }
    return null;
  };

  const inputRawOpt = pickOptional(raw.input_tokens, raw.inputTokens);
  const cacheReadOpt = pickOptional(raw.cache_read_tokens, raw.cacheReadTokens);
  const cacheWriteOpt = pickOptional(raw.cache_write_tokens, raw.cache_creation_tokens, raw.cacheWriteTokens);
  const outputOpt = pickOptional(raw.output_tokens, raw.outputTokens);
  const thinkingOpt = pickOptional(raw.thinking_tokens, raw.reasoning_tokens, raw.reasoningTokens);
  const totalOpt = pickOptional(raw.total_tokens, raw.totalTokens);

  const inputRaw = inputRawOpt ?? 0;
  const cacheRead = cacheReadOpt ?? 0;
  const cacheWrite = cacheWriteOpt ?? 0;
  const output = outputOpt ?? 0;
  const thinking = thinkingOpt ?? 0;
  const total = totalOpt ?? 0;

  let uncachedInput = inputRaw;
  if (cacheRead > 0 && inputRaw >= cacheRead && total > 0) {
    const diffInclusive = Math.abs((inputRaw + output + thinking) - total);
    const diffExclusive = Math.abs((inputRaw + cacheRead + output + thinking) - total);
    if (diffInclusive <= diffExclusive) {
      uncachedInput = Math.max(0, inputRaw - cacheRead);
    }
  }

  const unknownFields = [];
  if (inputRawOpt === null) unknownFields.push('input_tokens');
  if (outputOpt === null) unknownFields.push('output_tokens');
  if (cacheReadOpt === null) unknownFields.push('cache_read_tokens');
  if (thinkingOpt === null) unknownFields.push('thinking_tokens');

  return {
    model: model || undefined,
    source: 'agy-cli',
    unknownFields,
    inputTokens: Math.max(0, Math.round(uncachedInput)),
    cacheReadTokens: Math.max(0, Math.round(cacheRead)),
    cacheWriteTokens: Math.max(0, Math.round(cacheWrite)),
    outputTokens: Math.max(0, Math.round(output)),
    reasoningTokens: Math.max(0, Math.round(thinking)),
    // Keep snake_case mirrors for live viewer convenience
    input_tokens: inputRawOpt,
    cache_read_tokens: cacheReadOpt,
    output_tokens: outputOpt,
    thinking_tokens: thinkingOpt,
    total_tokens: totalOpt ?? Math.max(0, Math.round(uncachedInput + cacheRead + cacheWrite + output)),
  };
}

function normalizeEffortValue(effort, fallback = '') {
  if (effort === undefined || effort === null) return fallback;
  const s = String(effort).trim().toLowerCase();
  if (!s || s === 'none' || s === 'off' || s === 'default') return 'none';
  if (AGY_EFFORT_OPTIONS.includes(s)) return s;
  return fallback;
}

function promptContentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image' || block.type === 'image_url') {
      parts.push('[附带图片：请通过 qq_get_message_images 工具查看]');
    }
  }
  return parts.join('\n').trim();
}

function atomicWriteJson(filePath, data) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class AgyApiClient {
  constructor({
    backendMode = 'agy-cli',
    binaryPath = '',
    workspaceDir = process.cwd(),
    stateFile = '',
    defaultModel = '',
    defaultEffort = 'medium',
    permissionMode = '',
    turnTimeoutMs = 600000,
    contextGuard = undefined,
    log = () => {},
    resolveKey = () => '',
    resolveObservedSeq = () => 0,
    spawnImpl = nodeSpawn,
    execFileImpl = nodeExecFile,
    maxLiveHistory = 500,
    modelsCacheTtlMs = 5 * 60 * 1000,
  } = {}) {
    this.log = typeof log === 'function' ? log : () => {};
    const requestedMode = String(backendMode || 'agy-cli').trim();
    if (requestedMode && requestedMode !== 'agy-cli') {
      this.log(`[agy-client] 已忽略旧引擎配置 "${requestedMode}"，当前分支仅允许官方 agy-cli 模式`);
    }
    this.backendMode = 'agy-cli';
    this.binaryPath = resolveAgyBinary(binaryPath);
    this.workspaceDir = path.resolve(String(workspaceDir || process.cwd()));
    this.stateFile = stateFile ? path.resolve(String(stateFile)) : '';
    this.defaultModel = String(defaultModel || '').trim();
    this.defaultEffort = normalizeEffortValue(defaultEffort, 'medium');
    this.permissionMode = normalizeCliPermissionMode(permissionMode);
    this.turnTimeoutMs = Number.isFinite(Number(turnTimeoutMs)) && Number(turnTimeoutMs) > 0
      ? Number(turnTimeoutMs)
      : 600000;
    this.contextGuard = normalizeContextGuardConfig(contextGuard);
    this.resolveKey = typeof resolveKey === 'function' ? resolveKey : () => '';
    this.resolveObservedSeq = resolveObservedSeq;
    this._spawn = spawnImpl;
    this._execFile = execFileImpl;
    this._hasCustomSpawn = spawnImpl !== nodeSpawn;
    this._hasCustomExecFile = execFileImpl !== nodeExecFile;
    this._maxLiveHistory = Math.max(50, Number(maxLiveHistory) || 500);
    this._modelsCacheTtlMs = Math.max(1000, Number(modelsCacheTtlMs) || 300000);

    this._rpcSeq = 0;
    this._liveSeq = 0;
    this._liveHistory = [];
    this._liveListeners = new Set();
    this._muxConsumers = new Set();
    this._desiredFollows = new Set();

    this._workspacesById = new Map();
    this._workspacesByPath = new Map();
    this._sessions = new Map();
    this._settings = new Map();
    this._modelsCache = [];
    this._modelsFetchedAt = 0;
    this._modelsAvailable = false;
    this._modelsSource = 'unavailable';
    this._modelsError = '';
    this._modelsErrorCode = '';
    this._modelsInFlight = null;
    this._lastCliError = '';
    this._lastCliErrorCode = '';
    this._lastTurnStatus = null;

    this._loadState();
  }

  _nextRpcId() {
    this._rpcSeq += 1;
    return `agy-rpc-${this._rpcSeq}`;
  }

  _ok(value) {
    return { rpcId: this._nextRpcId(), result: { ok: true, value } };
  }

  _err(code, message) {
    return { rpcId: this._nextRpcId(), result: { ok: false, error: { code: String(code), message: String(message) } } };
  }

  _resolveCommand(args, isCustomImpl = false) {
    if (!isCustomImpl && process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(this.binaryPath || ''))) {
      return {
        cmd: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/c', this.binaryPath, ...args],
      };
    }
    return { cmd: this.binaryPath, args };
  }

  _binaryExists() {
    if (!this.binaryPath) return false;
    try {
      return fs.existsSync(this.binaryPath) && fs.statSync(this.binaryPath).isFile();
    } catch {
      return false;
    }
  }

  _resolveSessionKey(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveKey(sessionId) || '');
    } catch {
      return '';
    }
  }

  _loadState() {
    if (!this.stateFile) return;
    const data = readJsonSafe(this.stateFile);
    if (!data || typeof data !== 'object' || !data.sessions || typeof data.sessions !== 'object') return;
    for (const [sessionId, rec] of Object.entries(data.sessions)) {
      if (!sessionId || !rec || typeof rec !== 'object') continue;
      const convId = typeof rec.conversationId === 'string' && rec.conversationId ? rec.conversationId : null;
      const rawPromptTokens = rec.lastPromptTokens;
      const restoredPromptTokens = (rawPromptTokens !== null && rawPromptTokens !== undefined && Number.isFinite(Number(rawPromptTokens)) && Number(rawPromptTokens) > 0)
        ? Math.round(Number(rawPromptTokens))
        : null;
      const lastBackend = typeof rec.lastBackend === 'string' ? rec.lastBackend : '';
      // Legacy sessions created by removed backends cannot be safely resumed via CLI.
      const safeConvId = (lastBackend && lastBackend !== 'agy-cli') ? null : convId;
      this._sessions.set(sessionId, {
        sessionId,
        workspaceId: String(rec.workspaceId || 'ws-default'),
        cwd: String(rec.cwd || this.workspaceDir),
        agentPreset: String(rec.agentPreset || 'qq-chat-v2'),
        conversationId: safeConvId,
        lastBackend: 'agy-cli',
        model: typeof rec.model === 'string' && rec.model ? rec.model : this.defaultModel,
        effort: normalizeEffortValue(rec.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: Number.isFinite(Number(rec.turnSeq)) ? Number(rec.turnSeq) : 0,
        convTurns: safeConvId && Number.isFinite(Number(rec.convTurns)) ? Number(rec.convTurns) : 0,
        lastPromptTokens: safeConvId ? restoredPromptTokens : null,
        usageStatus: safeConvId && restoredPromptTokens !== null ? 'known' : 'unknown',
        lastTurnEndedAt: Number.isFinite(Number(rec.lastTurnEndedAt)) ? Number(rec.lastTurnEndedAt) : 0,
        rotationCount: Number.isFinite(Number(rec.rotationCount)) ? Number(rec.rotationCount) : 0,
        lastRotationReason: typeof rec.lastRotationReason === 'string' ? rec.lastRotationReason : '',
        eventSeq: Number.isFinite(Number(rec.eventSeq)) ? Number(rec.eventSeq) : 0,
        createdAt: Number(rec.createdAt) || Date.now(),
        updatedAt: Number(rec.updatedAt) || Date.now(),
      });
    }
  }

  _saveState() {
    if (!this.stateFile) return;
    const sessions = {};
    for (const [sessionId, s] of this._sessions.entries()) {
      sessions[sessionId] = {
        conversationId: s.conversationId || null,
        lastBackend: 'agy-cli',
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        workspaceId: s.workspaceId || 'ws-default',
        cwd: s.cwd || this.workspaceDir,
        agentPreset: s.agentPreset || 'qq-chat-v2',
        turnSeq: s.turnSeq || 0,
        convTurns: s.convTurns || 0,
        lastPromptTokens: s.lastPromptTokens ?? null,
        usageStatus: s.usageStatus || (s.lastPromptTokens != null ? 'known' : 'unknown'),
        lastTurnEndedAt: s.lastTurnEndedAt || 0,
        rotationCount: s.rotationCount || 0,
        lastRotationReason: s.lastRotationReason || '',
        eventSeq: s.eventSeq || 0,
        createdAt: s.createdAt || Date.now(),
        updatedAt: s.updatedAt || Date.now(),
      };
    }
    try {
      atomicWriteJson(this.stateFile, {
        version: 1,
        updatedAt: Date.now(),
        sessions,
      });
    } catch (error) {
      this.log(`[agy-client] 保存会话映射失败: ${error?.message ?? error}`);
    }
  }

  _ensureSessionRecord(sessionId, overrides = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    let session = this._sessions.get(sid);
    if (!session) {
      const now = Date.now();
      session = {
        sessionId: sid,
        workspaceId: String(overrides.workspaceId || 'ws-default'),
        cwd: String(overrides.cwd || this.workspaceDir),
        agentPreset: String(overrides.agentPreset || 'qq-chat-v2'),
        conversationId: null,
        lastBackend: 'agy-cli',
        model: String(overrides.model || this.defaultModel),
        effort: normalizeEffortValue(overrides.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: 0,
        convTurns: 0,
        lastPromptTokens: null,
        usageStatus: 'unknown',
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        eventSeq: 0,
        createdAt: now,
        updatedAt: now,
      };
      this._sessions.set(sid, session);
      this._saveState();
    } else {
      let dirty = false;
      if (overrides.workspaceId && session.workspaceId !== overrides.workspaceId) {
        session.workspaceId = String(overrides.workspaceId);
        dirty = true;
      }
      if (overrides.cwd && session.cwd !== overrides.cwd) {
        session.cwd = String(overrides.cwd);
        dirty = true;
      }
      if (overrides.agentPreset && session.agentPreset !== overrides.agentPreset) {
        session.agentPreset = String(overrides.agentPreset);
        dirty = true;
      }
      if (dirty) {
        session.updatedAt = Date.now();
        this._saveState();
      }
    }
    return session;
  }

  // ── Base / Control ──────────────────────────────────────────────────────────

  resolveBase() {
    return `agy-cli://${this.workspaceDir}`;
  }

  rebind(_nextBase) {
    return false;
  }

  setContextGuard(nextCfg) {
    this.contextGuard = normalizeContextGuardConfig(nextCfg);
    return { ...this.contextGuard };
  }

  getContextGuard() {
    return { ...this.contextGuard };
  }

  getSessionContextStats(sessionId) {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) {
      return {
        exists: false,
        conversationId: null,
        convTurns: 0,
        lastPromptTokens: null,
        usageStatus: 'unknown',
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        running: false,
      };
    }
    const promptTokens = (s.lastPromptTokens !== null && s.lastPromptTokens !== undefined && Number.isFinite(Number(s.lastPromptTokens)) && Number(s.lastPromptTokens) > 0)
      ? Math.round(Number(s.lastPromptTokens))
      : null;
    return {
      exists: true,
      conversationId: s.conversationId || null,
      convTurns: Number(s.convTurns) || 0,
      lastPromptTokens: promptTokens,
      usageStatus: promptTokens !== null ? 'known' : 'unknown',
      lastTurnEndedAt: Number(s.lastTurnEndedAt) || 0,
      rotationCount: Number(s.rotationCount) || 0,
      lastRotationReason: s.lastRotationReason || '',
      running: Boolean(s.running),
    };
  }

  rotateSessionConversation(sessionId, reason = 'manual_compact') {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) return { rotated: false, reason: 'session_not_found' };
    if (s.running) return { rotated: false, reason: 'session_busy' };
    const oldConvId = s.conversationId || null;
    if (!oldConvId && !s.convTurns && !(Number(s.lastPromptTokens) > 0)) {
      return { rotated: false, reason: 'already_clean' };
    }
    const prevTokens = Number.isFinite(Number(s.lastPromptTokens)) && Number(s.lastPromptTokens) > 0
      ? Math.round(Number(s.lastPromptTokens))
      : null;
    const prevTurns = Number(s.convTurns) || 0;
    s.conversationId = null;
    s.convTurns = 0;
    s.lastPromptTokens = null;
    s.usageStatus = 'unknown';
    s.rotationCount = (Number(s.rotationCount) || 0) + 1;
    s.lastRotationReason = String(reason || 'manual_compact');
    s.updatedAt = Date.now();
    this._saveState();

    return {
      rotated: true,
      oldConversationId: oldConvId,
      prevTokens,
      prevTurns,
      rotationCount: s.rotationCount,
      reason: s.lastRotationReason,
    };
  }

  checkAndRotateIfNeeded(sessionId, nowMs = Date.now()) {
    const cg = this.contextGuard;
    if (!cg || !cg.enabled) return { rotated: false };
    const s = this._sessions.get(String(sessionId || ''));
    if (!s || s.running || !s.conversationId) return { rotated: false };

    const promptTokens = Number.isFinite(Number(s.lastPromptTokens)) && Number(s.lastPromptTokens) > 0
      ? Math.round(Number(s.lastPromptTokens))
      : null;
    const turns = Number(s.convTurns) || 0;
    const lastEnd = Number(s.lastTurnEndedAt) || Number(s.updatedAt) || 0;
    const idleMin = lastEnd > 0 ? Math.max(0, (nowMs - lastEnd) / 60_000) : 0;

    if (cg.maxContextTokens > 0 && promptTokens !== null && promptTokens >= cg.maxContextTokens) {
      return this.rotateSessionConversation(sessionId, `上下文达 ${(promptTokens / 1000).toFixed(1)}k ≥ 上限 ${(cg.maxContextTokens / 1000).toFixed(0)}k`);
    }
    if (cg.maxTurnsPerConv > 0 && turns >= cg.maxTurnsPerConv) {
      return this.rotateSessionConversation(sessionId, `连续对话达 ${turns} 轮 ≥ 上限 ${cg.maxTurnsPerConv} 轮`);
    }
    if (cg.idleResetMinutes > 0 && idleMin >= cg.idleResetMinutes && promptTokens !== null && promptTokens >= cg.idleMinTokens) {
      return this.rotateSessionConversation(sessionId, `空闲 ${Math.round(idleMin)} 分钟防缓存过期全价重算 (${(promptTokens / 1000).toFixed(1)}k)`);
    }
    return { rotated: false };
  }

  async respond(_message, _signal) {
    return this._ok({ acknowledged: true });
  }

  async stopSessionWork(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId is required');
    }
    const session = this._sessions.get(sessionId);
    if (!session) return { removed: 0, stopped: false };

    const removed = session.queue.length;
    session.queue.length = 0;

    let stopped = removed > 0;
    const active = session.activeTurn;
    if (active && !active.finished) {
      active.aborted = true;
      stopped = true;
      this._killProcess(active.child);
      if (active.donePromise) {
        try {
          await Promise.race([
            active.donePromise,
            new Promise((resolve) => setTimeout(resolve, 3500)),
          ]);
        } catch {
          // ignore
        }
      }
    }
    session.updatedAt = Date.now();
    return { removed, stopped };
  }

  _killProcess(child) {
    if (!child || child.killed) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const forceKill = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          if (process.platform === 'win32' && child.pid) {
            nodeSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            }).unref?.();
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {
        // ignore
      }
    };
    const timer = setTimeout(forceKill, process.platform === 'win32' ? 300 : 1500);
    timer.unref?.();
  }

  // ── Model Discovery & Switching ─────────────────────────────────────────────

  async fetchAvailableModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._modelsAvailable && Array.isArray(this._modelsCache) && this._modelsCache.length > 0 && (now - this._modelsFetchedAt) < this._modelsCacheTtlMs) {
      return {
        models: this._modelsCache.map((m) => ({ ...m })),
        source: 'agy-cli',
        available: true,
        error: '',
        errorCode: '',
      };
    }

    if (!force && this._modelsInFlight) {
      return this._modelsInFlight;
    }

    const run = (async () => {
      if (!this._hasCustomExecFile && !this._binaryExists()) {
        const errMsg = `未检测到官方 agy CLI 可执行文件 (${this.binaryPath || 'agy'})，模型列表不可用`;
        this._modelsCache = [];
        this._modelsFetchedAt = 0;
        this._modelsAvailable = false;
        this._modelsSource = 'unavailable';
        this._modelsError = errMsg;
        this._modelsErrorCode = 'cli_missing';
        this._lastCliError = errMsg;
        this._lastCliErrorCode = 'cli_missing';
        this.log(`[agy-client] ${errMsg}`);
        return {
          models: [],
          source: 'unavailable',
          available: false,
          error: errMsg,
          errorCode: 'cli_missing',
        };
      }

      try {
        const execTarget = this._resolveCommand(['models'], this._hasCustomExecFile);
        const stdout = await new Promise((resolve, reject) => {
          this._execFile(
            execTarget.cmd,
            execTarget.args,
            {
              cwd: this.workspaceDir,
              timeout: 15000,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
              encoding: 'utf8',
            },
            (err, out, errOut) => {
              if (err) {
                const detail = String(errOut || out || err.message || err).trim();
                const wrapped = new Error(detail || 'agy models failed');
                wrapped.code = err.code;
                return reject(wrapped);
              }
              resolve(String(out ?? ''));
            }
          );
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          this._modelsCache = parsed;
          this._modelsFetchedAt = Date.now();
          this._modelsAvailable = true;
          this._modelsSource = 'agy-cli';
          this._modelsError = '';
          this._modelsErrorCode = '';
          if (this._lastCliErrorCode === 'cli_missing' || this._lastCliErrorCode === 'auth_required') {
            this._lastCliError = '';
            this._lastCliErrorCode = '';
          }
          return {
            models: parsed.map((m) => ({ ...m })),
            source: 'agy-cli',
            available: true,
            error: '',
            errorCode: '',
          };
        }
        throw new Error('agy models 未返回可解析的模型列表（请检查 CLI 登录状态与账号订阅权限）');
      } catch (error) {
        const rawErr = String(error?.message ?? error).trim();
        const errCode = classifyCliError(rawErr, { spawnError: error, exitCode: 1 });
        const errMsg = errCode === 'auth_required'
          ? `agy CLI 未登录或登录已失效：${rawErr}`
          : (errCode === 'quota_exhausted'
            ? `agy CLI 额度已耗尽或触发限流：${rawErr}`
            : `agy models 获取失败（不可用）：${rawErr}`);
        this.log(`[agy-client] ${errMsg}`);
        this._modelsCache = [];
        this._modelsFetchedAt = 0;
        this._modelsAvailable = false;
        this._modelsSource = 'unavailable';
        this._modelsError = errMsg;
        this._modelsErrorCode = errCode || 'cli_error';
        this._lastCliError = errMsg;
        this._lastCliErrorCode = errCode || 'cli_error';
        return {
          models: [],
          source: 'unavailable',
          available: false,
          error: errMsg,
          errorCode: this._modelsErrorCode,
        };
      }
    })();

    this._modelsInFlight = run;
    try {
      return await run;
    } finally {
      if (this._modelsInFlight === run) this._modelsInFlight = null;
    }
  }

  setDefaultModel({ model, effort } = {}) {
    if (typeof model === 'string' && model.trim()) {
      this.defaultModel = model.trim();
    }
    if (effort !== undefined) {
      this.defaultEffort = normalizeEffortValue(effort, this.defaultEffort);
    }
    const now = Date.now();
    for (const session of this._sessions.values()) {
      session.model = this.defaultModel;
      session.effort = this.defaultEffort;
      session.updatedAt = now;
    }
    this._saveState();
    this._emitLive({
      type: 'model_changed',
      sessionId: '',
      key: '',
      model: this.defaultModel,
      effort: this.defaultEffort,
    });
    return { model: this.defaultModel, effort: this.defaultEffort };
  }

  // ── Live Viewer API ─────────────────────────────────────────────────────────

  subscribeLive(fn) {
    if (typeof fn !== 'function') return () => {};
    this._liveListeners.add(fn);
    return () => {
      this._liveListeners.delete(fn);
    };
  }

  getLiveHistory({ key = '', limit = 150 } = {}) {
    const filterKey = String(key || '').trim();
    const maxItems = Math.max(1, Math.min(this._maxLiveHistory, Number(limit) || 150));
    const list = filterKey
      ? this._liveHistory.filter((item) => item.key === filterKey || item.type === 'model_changed')
      : this._liveHistory;
    return list.slice(-maxItems);
  }

  setBackendMode(mode) {
    const m = String(mode || '').trim();
    if (m !== 'agy-cli') {
      throw new Error(`仅允许使用官方 agy-cli 引擎（已拒绝 "${m || '<empty>'}"）`);
    }
    this.backendMode = 'agy-cli';
    return this.backendMode;
  }

  setPermissionMode(mode) {
    this.permissionMode = normalizeCliPermissionMode(mode);
    return this.permissionMode || 'default';
  }

  getLiveStatus() {
    let activeTurns = 0;
    const sessions = [];
    for (const s of this._sessions.values()) {
      if (s.running) activeTurns += 1;
      sessions.push({
        sessionId: s.sessionId,
        key: this._resolveSessionKey(s.sessionId),
        conversationId: s.conversationId || null,
        lastBackend: 'agy-cli',
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        running: Boolean(s.running),
        queued: s.queue.length,
        currentTool: s.currentTool || null,
        lastPromptTokens: s.lastPromptTokens ?? null,
        usageStatus: s.usageStatus || (s.lastPromptTokens != null ? 'known' : 'unknown'),
        updatedAt: s.updatedAt,
      });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const cliOk = this._hasCustomSpawn || this._binaryExists();
    const blockingAuthOrQuota = this._lastCliErrorCode === 'auth_required' || this._lastCliErrorCode === 'quota_exhausted';
    return {
      backend: 'agy-cli',
      backendMode: 'agy-cli',
      binaryPath: this.binaryPath,
      binaryExists: cliOk,
      cliAvailable: cliOk && !blockingAuthOrQuota,
      permissionMode: this.permissionMode || 'default',
      workspaceDir: this.workspaceDir,
      defaultModel: this.defaultModel,
      defaultEffort: this.defaultEffort,
      modelsAvailable: this._modelsAvailable,
      modelsSource: this._modelsSource,
      modelsError: this._modelsError,
      modelsErrorCode: this._modelsErrorCode,
      lastCliError: this._lastCliError,
      lastCliErrorCode: this._lastCliErrorCode,
      lastTurnStatus: this._lastTurnStatus,
      activeTurns,
      sessions,
    };
  }

  _emitLive(fields) {
    this._liveSeq += 1;
    const sessionId = String(fields.sessionId || '');
    const key = fields.key !== undefined ? String(fields.key) : this._resolveSessionKey(sessionId);
    const entry = {
      seq: this._liveSeq,
      ts: Date.now(),
      ...fields,
      sessionId,
      key,
    };
    this._liveHistory.push(entry);
    if (this._liveHistory.length > this._maxLiveHistory) {
      this._liveHistory.splice(0, this._liveHistory.length - this._maxLiveHistory);
    }
    for (const fn of this._liveListeners) {
      try {
        fn(entry);
      } catch {
        // ignore listener errors
      }
    }
    return entry;
  }

  // ── DSH-Compatible RPC Facades ──────────────────────────────────────────────

  async callUnary(method, payload = {}, _signal) {
    const endpoint = String(method || '').replace(/\./g, '/');

    if (endpoint === 'session/modelCatalog' || endpoint === 'session/models') {
      const fetched = await this.fetchAvailableModels();
      const efforts = AGY_EFFORT_OPTIONS.map((id) => ({
        id,
        name: EFFORT_LABELS[id]?.name || id,
        description: EFFORT_LABELS[id]?.description || '',
      }));
      return this._ok({
        available: fetched.available,
        source: fetched.source,
        error: fetched.error || undefined,
        errorCode: fetched.errorCode || undefined,
        groups: [
          {
            id: 'antigravity',
            name: 'Antigravity CLI',
            models: fetched.models.map((m) => ({
              id: m.id,
              name: m.name,
              group: m.group,
              reasoning: {
                defaultEffort: AGY_EFFORT_OPTIONS.includes(this.defaultEffort) ? this.defaultEffort : 'medium',
                efforts,
              },
            })),
          },
        ],
      });
    }

    if (endpoint === 'session/projections') {
      const sid = String(payload?.sessionId || '');
      const session = this._sessions.get(sid);
      if (!session) return this._ok(null);
      return this._ok({
        asOfSeq: session.eventSeq || 0,
        values: {
          inbox: {
            'next-turn': session.queue.map((q) => ({ id: q.requestId })),
            'next-step': [],
          },
          modelSelection: {
            lastUsed: {
              provider: 'antigravity',
              model: session.model || this.defaultModel,
              reasoningEffort: session.effort,
            },
          },
        },
      });
    }

    if (endpoint === 'session/cancel') {
      const sid = String(payload?.sessionId || '');
      if (!sid) return this._err('session/invalid', 'sessionId is required');
      const res = await this.stopSessionWork(sid);
      return this._ok({ cancelled: true, ...res });
    }

    if (endpoint === 'session/list') return this.sessions.list(payload);
    if (endpoint === 'session/create') return this.sessions.create(payload);
    if (endpoint === 'session/selectModel') return this.sessions.selectModel(payload);
    if (endpoint === 'session/prompt') return this.sessions.prompt(payload);
    if (endpoint === 'workspace/create') return this.workspace.create(payload);
    if (endpoint === 'workspace/rename') return this.workspace.rename(payload);
    if (endpoint === 'workspace/archiveSession') return this.workspace.archiveSession(payload);
    if (endpoint === 'agentPresets/list') return this.agentPresets.list(payload);
    if (endpoint === 'settings/describe') return this.settings.describe(payload);
    if (endpoint === 'settings/update') return this.settings.update(payload);

    return this._err('method/not-found', `unsupported agy-client method: ${method}`);
  }

  agentPresets = {
    list: async () => this._ok({
      presets: [
        { id: 'qq-chat-v2', name: 'QQ 二代仿真猫猫 (AGY CLI)', isDefault: false },
        { id: 'qq-chat', name: 'QQ 聊天猫猫 (AGY CLI)', isDefault: false },
        { id: 'standard', name: '标准模式 (AGY CLI)', isDefault: true },
      ],
    }),
  };

  settings = {
    describe: async () => {
      const namespaces = [
        {
          ns: 'agent-presets',
          user: { default: 'standard' },
          value: { default: 'standard' },
        },
      ];
      for (const [ns, data] of this._settings.entries()) {
        if (ns === 'agent-presets') continue;
        namespaces.push({
          ns,
          user: { ...data },
          value: { ...data },
        });
      }
      return this._ok({ namespaces });
    },
    update: async (payload = {}) => {
      const ns = String(payload?.ns || '').trim();
      if (!ns) return this._err('settings/invalid', 'ns is required');
      const patch = payload?.patch && typeof payload.patch === 'object' ? payload.patch : {};
      const prev = this._settings.get(ns) || {};
      const next = { ...prev, ...patch };
      this._settings.set(ns, next);
      return this._ok({ ns, value: next });
    },
  };

  workspace = {
    create: async (payload = {}) => {
      const rawPath = String(payload?.path || this.workspaceDir);
      const normPath = path.resolve(rawPath);
      const existing = this._workspacesByPath.get(normPath);
      if (existing) {
        return this._ok({ created: false, workspace: { ...existing } });
      }
      const ws = {
        workspaceId: `agy-ws-${this._workspacesById.size + 1}`,
        path: normPath,
        title: String(payload?.title || 'QQ 聊天'),
      };
      this._workspacesById.set(ws.workspaceId, ws);
      this._workspacesByPath.set(normPath, ws);
      return this._ok({ created: true, workspace: { ...ws } });
    },
    rename: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || '');
      const title = String(payload?.title || '');
      const ws = this._workspacesById.get(workspaceId);
      if (ws) ws.title = title;
      return this._ok({ workspace: ws ? { ...ws } : { workspaceId, title } });
    },
    archiveSession: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      await this.stopSessionWork(sessionId);
      this._desiredFollows.delete(sessionId);
      this._sessions.delete(sessionId);
      this._saveState();
      return this._ok({ archived: true, sessionId });
    },
  };

  sessions = {
    list: async () => {
      const items = [];
      for (const s of this._sessions.values()) {
        items.push({
          sessionId: s.sessionId,
          workspaceId: s.workspaceId,
          cwd: s.cwd || this.workspaceDir,
          agentPreset: s.agentPreset,
          origin: 'root',
          conversationId: s.conversationId || null,
          model: s.model || this.defaultModel,
          effort: s.effort ?? this.defaultEffort,
        });
      }
      return this._ok({ items });
    },
    create: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || 'ws-default');
      const ws = this._workspacesById.get(workspaceId);
      const sessionId = String(payload?.sessionId || `agy-session-${randomUUID()}`);
      const session = this._ensureSessionRecord(sessionId, {
        workspaceId,
        cwd: ws?.path || this.workspaceDir,
        agentPreset: payload?.agentPreset || 'qq-chat-v2',
      });
      return this._ok({
        sessionId: session.sessionId,
        session: {
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
          agentPreset: session.agentPreset,
        },
      });
    },
    selectModel: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const session = this._ensureSessionRecord(sessionId);
      const provider = String(payload?.provider || 'antigravity');
      const nextModel = typeof payload?.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : (session.model || this.defaultModel);
      const nextEffort = payload?.reasoningEffort !== undefined
        ? normalizeEffortValue(payload.reasoningEffort, 'none')
        : (session.effort ?? this.defaultEffort);

      session.model = nextModel;
      session.effort = nextEffort;
      session.updatedAt = Date.now();
      this._saveState();

      this._emitSessionEvent(sessionId, 'model/selection', {
        provider,
        model: nextModel,
        reasoningEffort: nextEffort === 'none' ? undefined : nextEffort,
      });

      return this._ok({
        sessionId,
        selected: {
          provider,
          model: nextModel,
          reasoningEffort: nextEffort === 'none' ? null : nextEffort,
        },
      });
    },
    prompt: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const promptText = promptContentToText(payload?.content ?? payload?.text ?? '');
      if (!promptText) return this._err('session/empty-prompt', 'prompt content is empty');
      const requestId = typeof payload?.requestId === 'string' && payload.requestId
        ? payload.requestId
        : randomUUID();
      const session = this._ensureSessionRecord(sessionId);
      session.queue.push({
        requestId,
        promptText,
        enqueuedAt: Date.now(),
        bearWebGrant: String(payload?.bearWebGrant || ''),
      });
      session.updatedAt = Date.now();
      this._drainSessionQueue(sessionId);
      return this._ok({
        accepted: true,
        requestId,
        sessionId,
      });
    },
  };

  // ── Event Multiplexer ───────────────────────────────────────────────────────

  events = {
    follow: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.add(String(sessionId));
    },
    forget: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.delete(String(sessionId));
    },
    mux: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
    host: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
  };

  _openMuxStream(signal, onOpen) {
    const gen = this._muxGenerator(signal, onOpen);
    return {
      [Symbol.asyncIterator]: () => gen,
      follow: (sessionId) => this.events.follow(sessionId),
      forget: (sessionId) => this.events.forget(sessionId),
    };
  }

  async *_muxGenerator(signal, onOpen) {
    const inbox = [];
    let wake = null;
    let ended = false;
    const consumer = {
      push: (envelope) => {
        if (ended) return;
        inbox.push(envelope);
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
    };
    this._muxConsumers.add(consumer);
    const onAbort = () => consumer.end();
    if (signal) {
      if (signal.aborted) {
        this._muxConsumers.delete(consumer);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      onOpen?.();
      while (!ended) {
        while (inbox.length > 0) {
          yield inbox.shift();
        }
        if (ended) break;
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      ended = true;
      this._muxConsumers.delete(consumer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  _emitSessionEvent(sessionId, type, data) {
    const session = this._sessions.get(sessionId);
    const seq = session ? (session.eventSeq = (session.eventSeq || 0) + 1) : ++this._rpcSeq;
    const envelope = {
      rpcId: `agy-ev-${sessionId}-${seq}`,
      payload: {
        type: 'session/event',
        sessionId,
        event: {
          seq,
          time: Date.now(),
          type,
          data,
        },
      },
    };
    if (this._desiredFollows.size === 0 || this._desiredFollows.has(sessionId)) {
      for (const consumer of this._muxConsumers) {
        consumer.push(envelope);
      }
    }
    return envelope;
  }

  // ── Turn Queue & Subprocess Runner ──────────────────────────────────────────

  _drainSessionQueue(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session || session.running || session.queue.length === 0) return;
    const job = session.queue.shift();
    session.running = true;
    session.currentTool = null;
    session.updatedAt = Date.now();

    const donePromise = this._runTurn(session, job)
      .catch((error) => {
        this.log(`[agy-client] 会话 ${sessionId} 回合执行异常: ${error?.message ?? error}`);
      })
      .finally(() => {
        session.running = false;
        session.activeTurn = null;
        session.currentTool = null;
        session.updatedAt = Date.now();
        if (this._sessions.has(sessionId) && session.queue.length > 0) {
          queueMicrotask(() => this._drainSessionQueue(sessionId));
        }
      });

    if (session.activeTurn) {
      session.activeTurn.donePromise = donePromise;
    }
  }

  async _runTurn(session, job, isRetryWithoutConversation = false) {
    if (!isRetryWithoutConversation) {
      const autoRot = this.checkAndRotateIfNeeded(session.sessionId);
      if (autoRot.rotated) {
        this.log(`[context-guard] 🧹 会话 ${this._resolveSessionKey(session.sessionId) || session.sessionId} 自动轮换会话 (${autoRot.reason})`);
      }
    }

    session.lastBackend = 'agy-cli';
    const sessionId = session.sessionId;
    const turnNumber = isRetryWithoutConversation ? session.turnSeq : (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    const turnModel = String(session.model || this.defaultModel || '').trim();
    const turnEffort = session.effort ?? this.defaultEffort;
    const startedAt = Date.now();
    const promptPreview = job.promptText.length > 240 ? `${job.promptText.slice(0, 240)}…` : job.promptText;
    const usedConversationId = session.conversationId || null;

    const turnState = {
      turnNumber,
      turnId,
      child: null,
      aborted: false,
      finished: false,
      donePromise: null,
    };
    session.activeTurn = turnState;

    if (!isRetryWithoutConversation) {
      this._emitSessionEvent(sessionId, 'model/selection', {
        provider: 'antigravity',
        model: turnModel,
        reasoningEffort: turnEffort === 'none' ? undefined : turnEffort,
      });
      this._emitSessionEvent(sessionId, 'turn/start', { turn: turnNumber });
      this._emitLive({
        type: 'turn_start',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: usedConversationId,
        promptPreview,
      });
    }

    if (!this._hasCustomSpawn && !this._binaryExists()) {
      const errMsg = `未检测到官方 agy CLI 可执行文件 (${this.binaryPath || 'agy'})，已安全停止，不回退其他路径`;
      turnState.finished = true;
      this._lastCliError = errMsg;
      this._lastCliErrorCode = 'cli_missing';
      this._lastTurnStatus = { status: 'ERROR', errorCode: 'cli_missing', error: errMsg, at: Date.now() };
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'ERROR',
        errorCode: 'cli_missing',
        durationSeconds: 0,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        reason: { kind: 'error', code: 'cli_missing', message: errMsg, error: { code: 'cli_missing', message: errMsg } },
      });
      return;
    }

    const MAX_CLI_PROMPT_CHARS = 24000;
    const promptForCli = job.promptText.length > MAX_CLI_PROMPT_CHARS
      ? `${job.promptText.slice(0, MAX_CLI_PROMPT_CHARS)}\n\n[提示：上下文过长已截断，未读消息请调用 qq_get_unread_messages 读取]`
      : job.promptText;

    const cliArgs = ['--output-format', 'stream-json'];
    if (turnModel) {
      cliArgs.push('--model', turnModel);
    }
    // 模型 ID 已携带强度后缀（如 -low/-medium/-high/-xhigh/-max）时不重复传 --effort，避免 agy.exe 冲突报错
    if ((!turnModel || !MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel)) && turnEffort && AGY_EFFORT_OPTIONS.includes(turnEffort)) {
      cliArgs.push('--effort', turnEffort);
    }
    if (this.permissionMode && ['accept-edits', 'auto', 'plan'].includes(this.permissionMode)) {
      cliArgs.push('--mode', this.permissionMode);
    }
    if (usedConversationId) {
      cliArgs.push('--conversation', usedConversationId);
    }
    cliArgs.push('--disable-slash-commands');
    if (Number.isFinite(this.turnTimeoutMs) && this.turnTimeoutMs > 0) {
      const secs = Math.max(10, Math.ceil(this.turnTimeoutMs / 1000));
      cliArgs.push('--print-timeout', `${secs}s`);
    }
    // agy 的 --print/-p 显式绑定提示词参数，使用 --print=<text> 传递多行提示词
    // argv cannot contain NUL. Protect the final boundary too, including
    // restored history, quoted names and input outside the QQ model view.
    cliArgs.push(`--print=${promptForCli.replace(/\0/g, ' ')}`);

    const stepTextByIndex = new Map();
    const emittedAssistantSteps = new Set();
    const emittedToolCalls = new Map(); // stepIndex -> { callId, toolName }
    const emittedToolResults = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;
    let lastCliPromptTokens = null;
    let finalResult = null;
    let stderrText = '';
    let spawnError = null;
    let timedOut = false;

    const maybeUpdateConversationId = (convId) => {
      if (typeof convId === 'string' && convId.trim() && session.conversationId !== convId.trim()) {
        session.conversationId = convId.trim();
        session.updatedAt = Date.now();
        this._saveState();
      }
    };

    const emitToolCallForStep = (stepIndex, rawToolName, toolInfo) => {
      if (emittedToolCalls.has(stepIndex)) return emittedToolCalls.get(stepIndex);
      const normalizedToolName = normalizeAgyToolName(rawToolName, toolInfo);
      const callId = `${turnId}-s${stepIndex}`;
      const rawArgs = extractToolArgs(rawToolName, toolInfo);
      const record = { callId, toolName: normalizedToolName };
      emittedToolCalls.set(stepIndex, record);
      session.currentTool = normalizedToolName;
      session.updatedAt = Date.now();

      this._emitSessionEvent(sessionId, 'tool/call', {
        turn: turnNumber,
        step: stepIndex,
        callId,
        name: normalizedToolName,
        arguments: rawArgs,
      });
      this._emitLive({
        type: 'tool_call',
        sessionId,
        turnId,
        model: turnModel,
        toolName: normalizedToolName,
        args: sanitizeForLive(rawArgs),
      });
      return record;
    };

    const handleNdjsonLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.event === 'init') {
        const convId = msg.conversation_id || msg.init?.conversation_id || null;
        maybeUpdateConversationId(convId);
        const initModel = msg.init?.model || turnModel;
        this._emitLive({
          type: 'init',
          sessionId,
          turnId,
          model: initModel,
          effort: turnEffort,
          conversationId: session.conversationId || convId,
        });
        return;
      }

      if (msg.event === 'step_update' && msg.step_update && typeof msg.step_update === 'object') {
        const su = msg.step_update;
        maybeUpdateConversationId(su.conversation_id || msg.conversation_id);
        const stepIndex = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : 0;
        const stepType = String(su.step_type || '');
        const state = String(su.state || '').toUpperCase();

        if (typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0) {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.thinking_delta,
          });
        }

        if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          const prev = stepTextByIndex.get(stepIndex) || '';
          stepTextByIndex.set(stepIndex, prev + su.text_delta);
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.text_delta,
          });
        }

        if (stepType === 'tool') {
          const rawToolName = String(su.tool_name || su.tool_info?.name || '');
          const toolInfo = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
          const hasMcpParams = rawToolName !== 'call_mcp_tool'
            || Boolean(toolInfo.parameters && (toolInfo.parameters.ServerName || toolInfo.parameters.serverName || toolInfo.parameters.ToolName || toolInfo.parameters.toolName));

          if (state === 'ACTIVE') {
            if (rawToolName && hasMcpParams) {
              emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            }
          } else if (state === 'DONE' || state === 'ERROR') {
            const callRec = emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            if (!emittedToolResults.has(stepIndex)) {
              emittedToolResults.add(stepIndex);
              if (session.currentTool === callRec.toolName) {
                session.currentTool = null;
              }
              session.updatedAt = Date.now();
              const isError = state === 'ERROR' || Boolean(toolInfo.error);
              const errMessage = toolInfo.error
                ? (typeof toolInfo.error === 'string' ? toolInfo.error : String(toolInfo.error.message || toolInfo.error.type || 'tool error'))
                : '';
              const rawOutput = toolInfo.output !== undefined
                ? (typeof toolInfo.output === 'string' ? toolInfo.output : JSON.stringify(toolInfo.output))
                : '';
              const displayOutput = rawOutput || errMessage;

              this._emitSessionEvent(sessionId, 'tool/result', {
                turn: turnNumber,
                step: stepIndex,
                message: {
                  source: { callId: callRec.callId },
                  isError,
                  error: isError ? (errMessage || displayOutput || 'tool failed') : undefined,
                  content: [
                    {
                      type: 'text',
                      text: displayOutput,
                      isError,
                    },
                  ],
                },
              });
              this._emitLive({
                type: 'tool_result',
                sessionId,
                turnId,
                model: turnModel,
                toolName: callRec.toolName,
                output: sanitizeForLive(displayOutput),
                isError,
                error: isError ? (errMessage || displayOutput) : undefined,
                durationSeconds: Number.isFinite(Number(su.duration_seconds)) ? Number(su.duration_seconds) : undefined,
              });
            }
          }
          return;
        }

        if (stepType === 'agent_response' && state === 'DONE' && !emittedAssistantSteps.has(stepIndex)) {
          emittedAssistantSteps.add(stepIndex);
          const text = stepTextByIndex.get(stepIndex) || '';
          const normUsage = normalizeAgyUsage(su.usage, turnModel);
          if (normUsage) {
            const stepCtx = (Number(normUsage.inputTokens) || 0) + (Number(normUsage.cacheReadTokens) || 0);
            if (stepCtx > 0) lastCliPromptTokens = stepCtx;
          }
          if (text || normUsage) {
            if (text) emittedAnyAssistantText = true;
            if (normUsage) emittedAnyUsage = true;
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: turnModel,
              provider: 'antigravity',
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        }
        return;
      }

      if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
        finalResult = msg.result;
        maybeUpdateConversationId(finalResult.conversation_id || msg.conversation_id);
      }
    };

    const exitCode = await new Promise((resolve) => {
      let child;
      try {
        const boundKey = this._resolveSessionKey(sessionId);
        const spawnTarget = this._resolveCommand(cliArgs, this._hasCustomSpawn);
        child = this._spawn(spawnTarget.cmd, spawnTarget.args, {
          cwd: this.workspaceDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            QQ_BRIDGE_SELF_KEY: boundKey,
            QQ_BEAR_OBSERVED_SEQ: String(boundKey ? this.resolveObservedSeq(boundKey) : 0),
            QQ_BEAR_WEB_GRANT: boundKey ? job.bearWebGrant : '',
          },
        });
      } catch (error) {
        spawnError = error;
        resolve(-1);
        return;
      }

      turnState.child = child;
      let stdoutBuf = '';

      const idleTimeoutMs = (this.turnTimeoutMs >= 300_000 ? this.turnTimeoutMs + 45_000 : this.turnTimeoutMs) + 15_000;
      const maxWallMs = Math.max(idleTimeoutMs, 45 * 60_000);
      let idleTimer = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOut = true;
          this._killProcess(child);
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdleTimer();
      const absWallTimer = setTimeout(() => {
        timedOut = true;
        this._killProcess(child);
      }, maxWallMs);
      absWallTimer.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        resetIdleTimer();
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleNdjsonLine(line);
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk) => {
        if (stderrText.length < 8192) stderrText += chunk;
      });

      child.stdin?.on('error', () => {
        // ignore EPIPE if child exits before consuming stdin
      });
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }

      let settled = false;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(absWallTimer);
        if (stdoutBuf.trim()) {
          handleNdjsonLine(stdoutBuf);
          stdoutBuf = '';
        }
        resolve(code);
      };

      child.on('error', (error) => {
        spawnError = error;
        finish(-1);
      });
      child.on('close', (code) => {
        finish(typeof code === 'number' ? code : -1);
      });
    });

    const durationSeconds = Number.isFinite(Number(finalResult?.duration_seconds))
      ? Number(finalResult.duration_seconds)
      : Number(((Date.now() - startedAt) / 1000).toFixed(3));

    const resultStatus = String(finalResult?.status || '').toUpperCase();
    const resultErrorText = String(finalResult?.error?.message || finalResult?.error || stderrText.trim() || '');
    const classifiedErrCode = classifyCliError(resultErrorText, { spawnError, timedOut, exitCode });

    // If a resumed conversation ID is no longer valid and no tool ran (and not an auth/quota/missing error), retry once with a fresh conversation.
    if (
      !isRetryWithoutConversation
      && !turnState.aborted
      && !timedOut
      && usedConversationId
      && emittedToolCalls.size === 0
      && !emittedAnyAssistantText
      && !['cli_missing', 'auth_required', 'quota_exhausted'].includes(classifiedErrCode)
      && (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS'))
      && /conversation.*not found|invalid conversation|unknown conversation/i.test(resultErrorText)
    ) {
      this.log(`[agy-client] 会话 ${sessionId} 的 conversationId (${usedConversationId}) 已失效，自动新建对话重试`);
      session.conversationId = null;
      session.lastPromptTokens = null;
      session.usageStatus = 'unknown';
      this._saveState();
      return this._runTurn(session, job, true);
    }

    turnState.finished = true;

    if (turnState.aborted) {
      this._lastTurnStatus = { status: 'ABORTED', errorCode: '', error: '', at: Date.now() };
      this._emitLive({
        type: 'turn_aborted',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'ABORTED',
        durationSeconds,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
      });
      return;
    }

    const resultResponse = typeof finalResult?.response === 'string' ? finalResult.response : '';
    const normFinalUsage = normalizeAgyUsage(finalResult?.usage, turnModel);

    // Emit assistant/message from final result if not already emitted at step level (prevents duplicate text/usage)
    if ((resultResponse && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
      const content = (resultResponse && !emittedAnyAssistantText)
        ? [{ type: 'text', text: resultResponse }]
        : [];
      const finalStep = Math.max(1, emittedAssistantSteps.size + emittedToolCalls.size + 1);
      this._emitSessionEvent(sessionId, 'assistant/message', {
        turn: turnNumber,
        step: finalStep,
        model: turnModel,
        provider: 'antigravity',
        usage: !emittedAnyUsage ? normFinalUsage : undefined,
        message: {
          role: 'assistant',
          content,
        },
      });
    }

    const succeeded = !spawnError && !timedOut && exitCode === 0 && (!resultStatus || resultStatus === 'SUCCESS');

    if (succeeded) {
      const finalCtxCandidate = lastCliPromptTokens
        ?? (normFinalUsage ? ((Number(normFinalUsage.inputTokens) || 0) + (Number(normFinalUsage.cacheReadTokens) || 0)) : 0);
      if (finalCtxCandidate > 0) {
        session.lastPromptTokens = finalCtxCandidate;
        session.usageStatus = 'known';
      } else {
        session.lastPromptTokens = null;
        session.usageStatus = 'unknown';
      }
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      this._lastCliError = '';
      this._lastCliErrorCode = '';
      this._lastTurnStatus = {
        status: resultStatus || 'SUCCESS',
        errorCode: '',
        error: '',
        durationSeconds,
        usageStatus: session.usageStatus,
        at: Date.now(),
      };
      this._saveState();
      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: resultStatus || 'SUCCESS',
        durationSeconds,
        response: resultResponse || [...stepTextByIndex.values()].join(''),
        usage: normFinalUsage || undefined,
        usageStatus: session.usageStatus,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        reason: { kind: 'completed' },
      });
    } else {
      const errMsg = spawnError
        ? `agy 启动失败: ${spawnError.message}`
        : timedOut
          ? `agy 回合超时 (${Math.ceil(this.turnTimeoutMs / 1000)}s)`
          : (resultErrorText || `agy 进程异常退出 (exit=${exitCode}, status=${resultStatus || 'ERROR'})`);
      const finalErrCode = classifiedErrCode || (timedOut ? 'timeout' : 'cli_error');
      this._lastCliError = errMsg;
      this._lastCliErrorCode = finalErrCode;
      this._lastTurnStatus = {
        status: resultStatus || (timedOut ? 'TIMEOUT' : 'ERROR'),
        errorCode: finalErrCode,
        error: errMsg,
        durationSeconds,
        at: Date.now(),
      };
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: resultStatus || (timedOut ? 'TIMEOUT' : 'ERROR'),
        errorCode: finalErrCode,
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        reason: {
          kind: 'error',
          code: finalErrCode,
          message: errMsg,
          error: { code: finalErrCode, message: errMsg },
        },
      });
    }
  }
}

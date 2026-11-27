import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AgyApiClient,
  AGY_EFFORT_OPTIONS,
  FALLBACK_AGY_MODELS,
  resolveAgyBinary,
  parseAgyModelsOutput,
  normalizeAgyToolName,
} from '../src/agy-client.js';
import { createTurnCollector, unwrap } from '../src/turn-collector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GUARD_HOOK = path.join(ROOT, 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', 'guard-hook.mjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-client-test-'));
const stateFile = path.join(tmpDir, 'agy-sessions.json');
const fakeAgyScript = path.join(tmpDir, 'fake-agy.mjs');
const argCaptureFile = path.join(tmpDir, 'captured-args.jsonl');

// Fake agy CLI implemented in Node so tests work cleanly offline on Windows & POSIX.
fs.writeFileSync(
  fakeAgyScript,
  `import fs from 'node:fs';
const args = process.argv.slice(2);
const captureFile = ${JSON.stringify(argCaptureFile)};
if (args[0] === 'models') {
  process.stderr.write('Fetching available models...\\n');
  process.stdout.write([
    'gemini-4-neon-high\\tGemini 4 Neon (High)',
    'gemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)',
    'claude-opus-5-5-high\\tClaude Opus 5.5 (High)',
    'gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)',
  ].join('\\n') + '\\n');
  process.exit(0);
}

let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinText += c; });
process.stdin.on('end', async () => {
  const printArg = args.find((a) => a.startsWith('--print=')) || '';
  const promptText = printArg ? printArg.slice('--print='.length) : stdinText;
  fs.appendFileSync(captureFile, JSON.stringify({ args, promptText, stdinText }) + '\\n', 'utf8');
  const convIdx = args.indexOf('--conversation');
  const convId = convIdx >= 0 ? args[convIdx + 1] : 'conv-test-001';
  const modelIdx = args.indexOf('--model');
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-3.8-flash-medium';

  if (promptText.includes('__HANG__')) {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { model, cwd: process.cwd(), tools: [] } }) + '\\n');
    setInterval(() => {}, 10000);
    return;
  }

  if (promptText.includes('__FAIL__')) {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { model, cwd: process.cwd(), tools: [] } }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'mock agy failure', response: '' } }) + '\\n');
    process.exit(1);
  }

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ event: 'init', conversation_id: convId, init: { model, cwd: process.cwd(), tools: ['call_mcp_tool'] } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'agent_response',
      thinking_delta: '先看看群里说了啥',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'call_mcp_tool',
      tool_info: {
        name: 'call_mcp_tool',
        parameters: {
          ServerName: 'qq-cat-runtime_onebot',
          ToolName: 'qq_send_message',
          Arguments: { key: 'group:100001', messages: '喵呜', token: 'secret-tok-123' },
        },
      },
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'call_mcp_tool',
      duration_seconds: 0.25,
      tool_info: {
        name: 'call_mcp_tool',
        parameters: {
          ServerName: 'qq-cat-runtime_onebot',
          ToolName: 'qq_send_message',
          Arguments: { key: 'group:100001', messages: '喵呜', token: 'secret-tok-123' },
        },
        output: '{"ok":true}',
      },
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: '已回复',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: '完毕',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 3,
      state: 'DONE',
      step_type: 'agent_response',
      usage: {
        input_tokens: 1200,
        cache_read_tokens: 800,
        output_tokens: 45,
        thinking_tokens: 30,
        total_tokens: 1275,
      },
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: '已回复完毕',
      duration_seconds: 1.2,
      usage: {
        input_tokens: 1200,
        cache_read_tokens: 800,
        output_tokens: 45,
        thinking_tokens: 30,
        total_tokens: 1275,
      },
    },
  });
});
`,
  'utf8'
);

function fakeSpawn(_bin, args, opts) {
  return spawn(process.execPath, [fakeAgyScript, ...args], opts);
}

function fakeExecFile(_bin, args, opts, cb) {
  return execFile(process.execPath, [fakeAgyScript, ...args], opts, cb);
}

function runGuardHook(payloadStr) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GUARD_HOOK], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`guard-hook exited ${code}: ${err}`));
      resolve(JSON.parse(out));
    });
    child.stdin.end(payloadStr, 'utf8');
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

try {
  console.log('Running agy-client & guard-hook offline tests...');

  await test('exports & parseAgyModelsOutput', async () => {
    assert.deepEqual(AGY_EFFORT_OPTIONS, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.ok(FALLBACK_AGY_MODELS.length >= 20);
    assert.equal(resolveAgyBinary('C:\\custom\\agy.exe'), 'C:\\custom\\agy.exe');
    assert.ok(resolveAgyBinary('').length > 0);

    const parsed = parseAgyModelsOutput(
      'Fetching available models...\r\n\r\n'
      + 'gemini-4-neon-high\tGemini 4 Neon (High)\r\n'
      + 'gemini-4-neon-high\tGemini 4 Neon (High)\r\n'
      + 'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n'
      + 'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n'
      + 'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n'
      + 'not a valid line\n'
    );
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].group, 'Gemini 4 Neon');
    assert.equal(parsed[1].group, 'Gemini 3.8 Flash');
    assert.equal(parsed[2].group, 'Claude Sonnet');
    assert.equal(parsed[3].group, 'GPT-OSS');
  });

  await test('normalizeAgyToolName strips qq-cat-runtime_ prefix for bridge send detection', async () => {
    assert.equal(
      normalizeAgyToolName('call_mcp_tool', {
        parameters: { ServerName: 'qq-cat-runtime_onebot', ToolName: 'qq_send_message' },
      }),
      'mcp__onebot__qq_send_message'
    );
    assert.equal(
      normalizeAgyToolName('call_mcp_tool', {
        parameters: { ServerName: 'qq-cat-runtime_web-search-safe', ToolName: 'web_search' },
      }),
      'mcp__web-search-safe__web_search'
    );
    assert.equal(
      normalizeAgyToolName('mcp__qq-cat-runtime_onebot__qq_reply', {}),
      'mcp__onebot__qq_reply'
    );
  });

  await test('RPC facades, fetchAvailableModels, stream-json -> session/event + live + persistence', async () => {
    const keyMap = new Map([['qq-group-100001', 'group:100001']]);
    const api = new AgyApiClient({
      binaryPath: fakeAgyScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      defaultModel: 'gemini-3.8-flash-medium',
      defaultEffort: 'medium',
      turnTimeoutMs: 30000,
      resolveKey: (sid) => keyMap.get(sid) || '',
      spawnImpl: fakeSpawn,
      execFileImpl: fakeExecFile,
    });

    assert.ok(api.resolveBase().startsWith('agy-cli://'));
    assert.equal(api.rebind('http://127.0.0.1:9999'), false);
    assert.equal(unwrap(await api.respond({}), 'respond').acknowledged, true);

    const presets = unwrap(await api.agentPresets.list({}), 'agentPresets.list').presets.map((p) => p.id);
    assert.deepEqual(presets, ['qq-chat-v2', 'qq-chat', 'standard']);

    unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: 'reserved2' } }), 'settings.update');
    const desc = unwrap(await api.settings.describe({}), 'settings.describe');
    assert.equal(desc.namespaces.find((n) => n.ns === 'qq-mode')?.user?.mode, 'reserved2');

    const { models, source } = await api.fetchAvailableModels({ force: true });
    assert.equal(source, 'agy-cli');
    assert.equal(models.length, 4);

    const catalog = unwrap(await api.callUnary('session.modelCatalog', {}), 'session.modelCatalog');
    assert.equal(catalog.groups[0].id, 'antigravity');
    assert.equal(catalog.groups[0].models.length, 4);

    const ws = unwrap(await api.workspace.create({ path: path.join(tmpDir, 'agents') }), 'workspace.create');
    assert.equal(ws.created, true);
    unwrap(await api.workspace.rename({ workspaceId: ws.workspace.workspaceId, title: 'QQ 聊天' }), 'workspace.rename');

    const created = unwrap(await api.sessions.create({
      workspaceId: ws.workspace.workspaceId,
      agentPreset: 'qq-chat-v2',
      sessionId: 'qq-group-100001',
    }), 'sessions.create');
    assert.equal(created.sessionId, 'qq-group-100001');

    const sel = unwrap(await api.sessions.selectModel({
      sessionId: 'qq-group-100001',
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high',
    }), 'sessions.selectModel');
    assert.equal(sel.selected.model, 'gemini-4-neon-high');
    assert.equal(sel.selected.reasoningEffort, 'high');

    const abortCtrl = new AbortController();
    const muxEvents = [];
    const liveEvents = [];
    const unsub = api.subscribeLive((ev) => liveEvents.push(ev));
    api.events.follow('qq-group-100001');

    const collector = createTurnCollector();
    let endedTurn = null;
    const muxDone = (async () => {
      for await (const env of api.events.mux({}, abortCtrl.signal)) {
        if (env.payload?.type === 'session/event') {
          muxEvents.push(env.payload.event);
          const res = collector.push(env.payload.event);
          if (res) {
            endedTurn = res;
            abortCtrl.abort();
            break;
          }
        }
      }
    })();

    const promptRes = unwrap(await api.sessions.prompt({
      sessionId: 'qq-group-100001',
      mode: 'queue',
      content: [{ type: 'text', text: '在吗小猫' }],
    }), 'sessions.prompt');
    assert.equal(promptRes.accepted, true);

    await muxDone;
    unsub();

    assert.ok(endedTurn);
    assert.equal(endedTurn.reason.kind, 'completed');
    assert.equal(endedTurn.text, '已回复完毕');

    const toolCallEv = muxEvents.find((e) => e.type === 'tool/call');
    const toolResEv = muxEvents.find((e) => e.type === 'tool/result');
    assert.ok(toolCallEv);
    assert.ok(toolResEv);
    assert.equal(toolCallEv.data.name, 'mcp__onebot__qq_send_message');
    assert.equal(toolResEv.data.message.source.callId, toolCallEv.data.callId);
    assert.equal(toolResEv.data.message.isError, false);

    const asstEv = muxEvents.find((e) => e.type === 'assistant/message');
    assert.ok(asstEv);
    assert.equal(asstEv.data.usage.cacheReadTokens, 800);
    assert.equal(asstEv.data.usage.inputTokens, 400);
    assert.equal(asstEv.data.usage.outputTokens, 45);
    assert.equal(asstEv.data.usage.reasoningTokens, 30);

    const liveTypes = liveEvents.map((e) => e.type);
    for (const expected of ['turn_start', 'init', 'thinking_delta', 'tool_call', 'tool_result', 'text_delta', 'turn_end']) {
      assert.ok(liveTypes.includes(expected), `missing live event type ${expected}`);
    }
    const liveToolCall = liveEvents.find((e) => e.type === 'tool_call');
    assert.equal(liveToolCall.args.token, '[REDACTED]');
    assert.equal(liveToolCall.key, 'group:100001');

    const hist = api.getLiveHistory({ key: 'group:100001', limit: 50 });
    assert.ok(hist.length >= 7);
    const status = api.getLiveStatus();
    assert.equal(status.backend, 'agy-cli');
    assert.equal(status.modelsSource, 'agy-cli');
    assert.equal(status.sessions[0].conversationId, 'conv-test-001');

    let modelChangedEv = null;
    const unsub2 = api.subscribeLive((ev) => {
      if (ev.type === 'model_changed') modelChangedEv = ev;
    });
    api.setDefaultModel({ model: 'claude-opus-5-5-high', effort: 'xhigh' });
    unsub2();
    assert.ok(modelChangedEv);
    assert.equal(modelChangedEv.model, 'claude-opus-5-5-high');
    assert.equal(modelChangedEv.effort, 'xhigh');

    const api2 = new AgyApiClient({
      binaryPath: fakeAgyScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      defaultModel: 'gemini-3.8-flash-medium',
      defaultEffort: 'medium',
      resolveKey: (sid) => keyMap.get(sid) || '',
      spawnImpl: fakeSpawn,
      execFileImpl: fakeExecFile,
    });
    assert.equal(api2.getLiveStatus().sessions[0].conversationId, 'conv-test-001');

    const abort2 = new AbortController();
    api2.events.follow('qq-group-100001');
    const muxDone2 = (async () => {
      for await (const env of api2.events.mux({}, abort2.signal)) {
        if (env.payload?.event?.type === 'turn/end') {
          abort2.abort();
          break;
        }
      }
    })();
    unwrap(await api2.sessions.prompt({
      sessionId: 'qq-group-100001',
      content: [{ type: 'text', text: '继续聊' }],
    }), 'sessions.prompt second');
    await muxDone2;

    const capturedLines = fs.readFileSync(argCaptureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(capturedLines.length, 2);
    assert.equal(capturedLines[0].args.includes('-p'), false);
    assert.ok(capturedLines[0].args.some((a) => a.startsWith('--print=')), 'must pass --print=<prompt>');
    assert.equal(capturedLines[0].promptText, '在吗小猫');
    assert.equal(capturedLines[0].args.includes('--effort'), false, 'model with effort suffix must omit --effort');
    assert.ok(capturedLines[1].args.includes('--conversation'));
    assert.ok(capturedLines[1].args.includes('conv-test-001'));
    assert.equal(capturedLines[1].promptText, '继续聊');
  });

  await test('unsuffixed model keeps --effort while suffixed model omits --effort', async () => {
    const api = new AgyApiClient({
      binaryPath: fakeAgyScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      defaultModel: 'gemini-pro-orchestrator-neon',
      defaultEffort: 'high',
      resolveKey: () => 'group:777',
      spawnImpl: fakeSpawn,
      execFileImpl: fakeExecFile,
    });
    const sid = 'qq-group-777';
    unwrap(await api.sessions.create({ sessionId: sid }), 'sessions.create unsuffixed');
    api.events.follow(sid);
    const abortCtrl = new AbortController();
    const muxTask = (async () => {
      for await (const env of api.events.mux({}, abortCtrl.signal)) {
        if (env.payload?.sessionId === sid && env.payload?.event?.type === 'turn/end') {
          abortCtrl.abort();
          break;
        }
      }
    })();
    unwrap(await api.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '测试无后缀模型' }] }), 'prompt unsuffixed');
    await muxTask;
    const lines = fs.readFileSync(argCaptureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const last = lines[lines.length - 1];
    const effortIdx = last.args.indexOf('--effort');
    assert.ok(effortIdx >= 0, 'unsuffixed model must pass --effort');
    assert.equal(last.args[effortIdx + 1], 'high');
  });

  await test('error turn propagates reason.error.message to bridge', async () => {
    const api = new AgyApiClient({
      binaryPath: fakeAgyScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      resolveKey: () => 'group:888',
      spawnImpl: fakeSpawn,
      execFileImpl: fakeExecFile,
    });
    const sid = 'qq-group-888';
    unwrap(await api.sessions.create({ sessionId: sid }), 'sessions.create err');
    api.events.follow(sid);
    let endReason = null;
    const abortCtrl = new AbortController();
    const muxTask = (async () => {
      for await (const env of api.events.mux({}, abortCtrl.signal)) {
        if (env.payload?.sessionId === sid && env.payload?.event?.type === 'turn/end') {
          endReason = env.payload.event.data?.reason || null;
          abortCtrl.abort();
          break;
        }
      }
    })();
    unwrap(await api.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '__FAIL__' }] }), 'prompt fail');
    await muxTask;
    assert.equal(endReason?.kind, 'error');
    assert.equal(endReason?.error?.message, 'mock agy failure');
    assert.equal(endReason?.message, 'mock agy failure');
  });

  await test('stopSessionWork & workspace.archiveSession abort active turn and clear mapping', async () => {
    const api = new AgyApiClient({
      binaryPath: fakeAgyScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      resolveKey: () => 'group:999',
      spawnImpl: fakeSpawn,
      execFileImpl: fakeExecFile,
    });

    const sid = 'qq-group-999';
    unwrap(await api.sessions.create({ sessionId: sid }), 'sessions.create hang');
    api.events.follow(sid);

    let abortedLive = false;
    let endReasonKind = '';
    const unsub = api.subscribeLive((ev) => {
      if (ev.type === 'turn_aborted') abortedLive = true;
    });
    const abortCtrl = new AbortController();
    const waitInit = new Promise((resolve) => {
      const u = api.subscribeLive((ev) => {
        if (ev.type === 'init' && ev.sessionId === sid) {
          u();
          resolve();
        }
      });
    });
    const muxTask = (async () => {
      for await (const env of api.events.mux({}, abortCtrl.signal)) {
        if (env.payload?.sessionId === sid && env.payload?.event?.type === 'turn/end') {
          endReasonKind = env.payload.event.data?.reason?.kind || '';
          abortCtrl.abort();
          break;
        }
      }
    })();

    unwrap(await api.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '__HANG__' }] }), 'prompt hang');
    unwrap(await api.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'queued follow-up' }] }), 'prompt queued');
    await waitInit;

    const proj = unwrap(await api.callUnary('session.projections', { sessionId: sid }), 'session.projections');
    assert.equal(proj.values.inbox['next-turn'].length, 1);

    unwrap(await api.workspace.archiveSession({ sessionId: sid }), 'archiveSession');
    await muxTask;
    unsub();

    assert.equal(abortedLive, true);
    assert.equal(endReasonKind, 'aborted');
    assert.equal(api.getLiveStatus().sessions.some((s) => s.sessionId === sid), false);
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(Boolean(persisted.sessions[sid]), false);
  });

  await test('guard-hook.mjs fail-closed security boundaries', async () => {
    const mcpBase = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'mcp');
    const convUuid = '00000000-0000-4000-8000-000000000001';

    const cases = [
      [{ toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } } }, 'deny'],
      [{ toolCall: { name: 'write_to_file', args: { TargetFile: 'C:\\Windows\\temp\\x.txt' } } }, 'deny'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-cat-runtime_onebot', ToolName: 'qq_send_message' } } }, 'allow'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'onebot', ToolName: 'qq_reply' } } }, 'allow'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-cat-runtime_onebot-host', ToolName: 'onebot_status' } } }, 'allow'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-cat-runtime_web-search-safe', ToolName: 'web_search' } } }, 'allow'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'evil_onebot', ToolName: 'pwn' } } }, 'deny'],
      [{ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'usage-monitor_host', ToolName: 'read' } } }, 'deny'],
      [{ toolCall: { name: 'search_web', args: { query: 'test' } } }, 'allow'],
      [{ toolCall: { name: 'finish', args: {} } }, 'allow'],
      [{ toolCall: { name: 'wait', args: {} } }, 'allow'],
      [{ toolCall: { name: 'view_file', args: { AbsolutePath: path.join(mcpBase, 'qq-cat-runtime_onebot', 'qq_send_message.json') } } }, 'allow'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(mcpBase, 'web-search-safe', 'instructions.md') } } }, 'allow'],
      [{ toolCall: { name: 'view_file', args: { AbsolutePath: path.join(mcpBase, 'qq-cat-runtime_onebot', '..', '..', '..', 'config.json') } } }, 'deny'],
      [{ toolCall: { name: 'view_file', args: { AbsolutePath: path.join(mcpBase, 'usage-monitor_host', 'foo.json') } } }, 'deny'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(ROOT, 'config.json') } } }, 'deny'],
      [{ toolCall: { name: 'view_file', args: { AbsolutePath: path.join(mcpBase, 'qq-cat-runtime_onebot', 'evil.exe') } } }, 'deny'],
      [{ toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Role: 'Image Generator', Prompt: 'cute cat' } } }, 'allow'],
      [{ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Helper', Prompt: 'run shell' } } }, 'deny'],
      [{ toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Searcher', Prompt: 'read files' } } }, 'deny'],
      [{ toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Web', Prompt: 'open' } } }, 'deny'],
      [{ toolCall: { name: 'generate_image', args: { Prompt: 'cute cat', ImageName: 'cat' } } }, 'allow'],
      [{ toolCall: { name: 'generate_image', args: { Prompt: 'edit', ImageName: 'cat', ImagePaths: [path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', 'abc', 'cat.png')] } } }, 'allow'],
      [{ toolCall: { name: 'generate_image', args: { Prompt: 'steal', ImageName: 'cat', ImagePaths: [path.join(ROOT, 'config.json')] } } }, 'deny'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', convUuid, '.system_generated', 'steps', '162', 'media_0.jpg') } } }, 'allow'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', convUuid, 'test_cat_123.jpg') } } }, 'allow'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs', 'transcript.jsonl') } } }, 'deny'],
      [{ toolCall: { name: 'read_file', args: { Path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', convUuid, '.system_generated', 'steps', '162', 'output.txt') } } }, 'deny'],
    ];

    for (const [payload, expected] of cases) {
      const out = await runGuardHook(JSON.stringify(payload));
      assert.equal(out.decision, expected, `unexpected decision for ${JSON.stringify(payload)}: ${JSON.stringify(out)}`);
    }

    const malformed = await runGuardHook('{invalid-json');
    assert.equal(malformed.decision, 'deny');
  });

  console.log(`\nAll ${passed} agy-client tests passed!`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

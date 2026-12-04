import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MODEL, MODES, OpenAIDecisions, QUESTION, REPLY_AT_OR_ABOVE, URL as DECISIONS_URL, eligible, evidence, recommendsReply
} from '../src/reply-decider.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const botId = '20001';
const group = 'group:30001';
const human = (text = '晚上好', fields = {}) => ({
  kind: 'message', sender_id: '40001', text, segments: [{ type: 'text' }], ...fields
});
const verdict = (probability, fields = {}) => ({
  model: MODEL, answers: [{ type: 'predicate', name: 'should_reply', probability }], ...fields
});

test('ordinary group eligibility checks size, code points, speakers and original event metadata', () => {
  assert.deepEqual([...MODES], ['off', 'shadow', 'active']);
  assert.equal(eligible(group, Array.from({ length: 12 }, () => human('字'.repeat(600))), botId), true);
  assert.equal(eligible(group, [human('🐈'.repeat(600))], botId), true);
  assert.equal(eligible(group, [human('字', { sender_id: botId }), human()], botId), true);
  for (const batch of [
    [], Array.from({ length: 13 }, () => human()), [human('🐈'.repeat(601))], [human(' ')],
    [human('https://example.invalid')], [human('HTTP://example.invalid')], [human('B23.TV/x')], [human('www.bilibili.com/x')],
    [human('[CQ:at,qq=40002]你好')], [human('@某人 你好')],
    [human('你好', { mentions: ['40002'] })], [human('你好', { reply_to: '1' })],
    [human('你好', { kind: 'poke' })], [human('你好', { kind: 'notice' })], [human('你好', { sender_id: botId })],
    ...['at', 'reply', 'image', 'face', 'mface', 'record', 'forward', 'video', 'json'].map((type) => [
      human(), human('你好', { sender_id: botId, segments: [{ type }] })
    ])
  ]) assert.equal(eligible(group, batch, botId), false);
  assert.equal(eligible('private:40001', [human()], botId), false);
});

test('evidence has ten earlier lines, local aliases, bounded text and no room identities', () => {
  const second = { sender_id: '40002', sender_name: '椰子同学', sender_names: ['海岛昵称'] };
  const first = { sender_name: '蓝色名片' };
  const history = Array.from({ length: 12 }, (_, seq) => human('旧'.repeat(260), { seq, ...first }));
  history[11] = human('椰子同学提到海岛昵称、４０００１和987654', { seq: 11, ...second });
  const batch = [
    human('最新'.repeat(330), { seq: 12, ...first }),
    human('机器人消息', { seq: 13, sender_id: botId, sender_name: '真实熊名' }),
    human('真实熊名和蓝色名片', { seq: 14, ...second })
  ];
  const data = evidence([...history, ...batch], batch, botId);
  assert.equal(data.earlier.length, 10);
  assert.equal(data.earlier[0].text.length, 240);
  assert.equal(data.latest[0].text.length, 600);
  assert.deepEqual(data.latest.map((line) => line.speaker), ['成员1', '布偶熊', '成员2']);
  assert.deepEqual(data.earlier[9], { speaker: '成员2', text: '…提到…、…和…' });
  assert.equal(data.latest[2].text, '…和…');
  for (const identity of ['蓝色名片', '椰子同学', '海岛昵称', '真实熊名', '40001', '40002', botId, '987654']) {
    assert.equal(JSON.stringify(data).includes(identity), false);
  }
});

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hakimi-decision-test-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return dir;
}

test('assess uses a BOM-safe credential, exact wire schema and inclusive threshold', async (t) => {
  const keyFile = path.join(await tempDir(t), 'key.txt');
  await fs.writeFile(keyFile, '\uFEFF  fixture-file-key \r\n');
  const dialogue = { earlier: [], latest: [{ speaker: '成员1', text: '你好' }] };
  const client = new OpenAIDecisions({ apiKeyFile: keyFile, fetchImpl: async (url, options) => {
    assert.equal(url, DECISIONS_URL);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.authorization, 'Bearer fixture-file-key');
    assert.equal(options.headers['content-type'], 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), {
      model: MODEL,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_json', data: dialogue }] }],
      questions: [{ type: 'predicate', name: 'should_reply', instructions: QUESTION }]
    });
    return Response.json(verdict(0.85, { usage: {
      input_tokens: 12, output_tokens: -1, total_tokens: 12.5,
      input_tokens_details: { cached_tokens: 4, text_tokens: '8' }, unexpected: 1
    } }));
  } });
  assert.equal(await client.configured(), true);
  const result = await client.assess(dialogue);
  assert.equal(result.error, null);
  assert.equal(result.probability, REPLY_AT_OR_ABOVE);
  assert.deepEqual(result.usage, { input_tokens: 12, input_tokens_details: { cached_tokens: 4 } });
  assert.equal(recommendsReply(result), true);
  assert.equal(recommendsReply({ ...result, probability: 0.849999 }), false);
});

test('assess safely reports transport, HTTP, schema, timeout and unavailable credential failures', async (t) => {
  const dir = await tempDir(t);
  const apiKeyFile = path.join(dir, 'missing-key.txt');
  const priorKey = process.env.OPENAI_API_KEY;
  t.after(() => {
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
  });
  const fallbackKey = 'fallback-fixture-key';
  process.env.OPENAI_API_KEY = fallbackKey;
  const make = (fetchImpl) => new OpenAIDecisions({ apiKeyFile, fetchImpl });
  const dialogue = { earlier: [], latest: [] };
  const examples = [
    ['http_429', () => new Response('this remote text must never appear', { status: 429 })],
    ['http_302', () => new Response(null, { status: 302 })],
    ['invalid_response', () => new Response('broken JSON')],
    ['no_predicate', () => Response.json(verdict(0.85, { model: 'wrong-model' }))],
    ['no_predicate', () => Response.json(verdict(0.85, { answers: [{ type: 'predicate', name: 'wrong-name' }] }))],
    ['no_predicate', () => Response.json(verdict(0.85, { answers: [] }))],
    ['timeout', () => { throw new DOMException('untrusted timeout body', 'TimeoutError'); }],
    ['request_failed', () => { throw new Error('Bearer fallback-fixture-key'); }],
    ...[-0.01, 1.01, '0.9', null, undefined].map((probability) => [
      'invalid_probability', () => Response.json(verdict(probability))
    ])
  ];
  for (const [expected, fetchImpl] of examples) {
    const result = await make(fetchImpl).assess(dialogue);
    assert.deepEqual(result, { probability: null, error: expected, usage: {}, elapsedMs: result.elapsedMs });
    assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0);
    assert.equal(recommendsReply(result), false);
  }
  process.env.OPENAI_API_KEY = 'not a credential';
  const client = new OpenAIDecisions({ apiKeyFile, fetchImpl: () => {
    assert.fail('missing credentials must not cause a request');
  } });
  await fs.writeFile(apiKeyFile, '\uFEFF 含非ASCII字符');
  assert.equal(await client.configured(), false);
  const result = await client.assess(dialogue);
  assert.deepEqual(result, { probability: null, error: 'credential_unavailable', usage: {}, elapsedMs: result.elapsedMs });
  process.env.OPENAI_API_KEY = fallbackKey;
  const fallback = make((_url, opts) => {
    assert.equal(opts.headers.authorization, 'Bearer fallback-fixture-key');
    return Response.json(verdict(1));
  });
  assert.equal((await fallback.assess(dialogue)).probability, 1);
});

test('the request and response body share a five-second abort deadline', async (t) => {
  const timeout = AbortSignal.timeout;
  const timer = t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 5000);
    return timeout(15);
  });
  const apiKeyFile = path.join(await tempDir(t), 'key.txt');
  await fs.writeFile(apiKeyFile, 'fixture-deadline');
  const client = new OpenAIDecisions({
    apiKeyFile,
    fetchImpl: async (_url, { signal }) => ({
      status: 200,
      json: () => delay(1000, null, { signal })
    })
  });
  const result = await client.assess({ earlier: [], latest: [] });
  assert.equal(timer.mock.callCount(), 1);
  assert.deepEqual(result, { probability: null, error: 'timeout', usage: {}, elapsedMs: result.elapsedMs });
});

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function until(predicate, describe) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for ' + describe);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

test('bridge loopback: console authentication, hot modes, preflight veto and stale cursor safety', { timeout: 45000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hakimi-bridge-decision-'));
  const stateDir = path.join(dir, 'state');
  const socialFile = path.join(stateDir, 'social-v2.json');
  const modeFile = path.join(stateDir, 'reply-decider.json');
  const auditFile = path.join(stateDir, 'reply-decider.audit.jsonl');
  const consoleToken = randomBytes(24).toString('hex');
  const expectedStatus = (mode) => ({
    ok: true, mode, provider: 'openai-decisions', model: MODEL, replyAtOrAbove: 0.85, configured: true
  });
  const requests = [];
  const mock = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({
      body: JSON.parse(raw),
      respond(data, status = 200) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      }
    });
  });
  const mockPort = await listen(mock);
  let child;
  let peer;
  t.after(async () => {
    peer?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    await fs.rm(dir, { force: true, recursive: true });
  });

  const consolePort = await freePort();
  const sidecarPort = await freePort();
  const ids = {
    off: '30001', shadow: '30002', active: '30003', stale: '30004', switch: '30005',
    shadowUnavailable: '30006', directed: '30007'
  };
  const noTriggers = { atMention: true, nameMention: false, poke: false, question: false, keywords: [], probability: 0 };
  const conversations = Object.fromEntries(Object.entries(ids).map(([kind, id]) => ['group:' + id, {
    bootstrapSent: true, wakeConfig: {
      mode: 'diving', infinite: true, batchWindowMs: 1000, confirmedBy: 'agent', confirmedAt: Date.now(),
      triggers: { ...noTriggers, anyMessage: ['off', 'shadow', 'shadowUnavailable'].includes(kind) }
    }
  }]));
  await fs.mkdir(stateDir);
  await fs.writeFile(socialFile, JSON.stringify({ conversations }));
  await fs.writeFile(path.join(stateDir, 'mode.json'), JSON.stringify({ mode: 'reserved2' }));
  await fs.writeFile(path.join(dir, 'fixture-key.txt'), 'offline-fixture-key');
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({
    consolePort, consoleToken,
    allow: { groups: Object.values(ids), private: ['40001'] },
    ownerQQ: '40001',
    replyDecider: { apiKeyFile: 'fixture-key.txt' },
    onebot: { preset: 'napcat-reverse', mode: 'ws-reverse' },
    agy: { binaryPath: process.execPath, workspaceDir: dir },
    socialV2: { enabled: true, autoReplyCheckMs: 300000, proactive: { enabled: false }, wake: { maxWakePerMinute: 30, maxWakePerHour: 30 } }
  }));

  const fakeAgy = path.join(dir, 'fake-agy.mjs');
  await fs.writeFile(fakeAgy, [
    "if (process.env.OPENAI_API_KEY) throw new Error('Decisions credential inherited by test agy');",
    "if (process.argv[2] === 'models') { console.log('fixture model'); } else {",
    "  console.log(JSON.stringify({event:'result', result:{status:'SUCCESS', conversation_id:'test-conversation', response:''}}));",
    "}"
  ].join('\n'));
  const preload = path.join(dir, 'offline-preload.mjs');
  await fs.writeFile(preload, [
    'import { AgyApiClient } from ' + JSON.stringify(new URL('../src/agy-client.js', import.meta.url).href) + ';',
    'AgyApiClient.prototype._resolveCommand = (args) => ({cmd: process.execPath, args: [' + JSON.stringify(fakeAgy) + ', ...args]});',
    'AgyApiClient.prototype._binaryExists = () => true;',
    'const localFetch = globalThis.fetch;',
    'globalThis.fetch = (url, options) => {',
    '  if (String(url) === ' + JSON.stringify(DECISIONS_URL) + ') {',
    '    return localFetch(' + JSON.stringify('http://127.0.0.1:' + mockPort) + ', {...options, headers: {"content-type": "application/json"}});',
    '  }',
    '  if (new URL(url).hostname === "127.0.0.1") return localFetch(url, options);',
    '  throw new Error("External fetch is disabled in the bridge test");',
    '};'
  ].join('\n'));
  const envKey = 'offline-fallback-fixture';
  const env = { ...process.env, QQ_CAT_DATA_DIR: dir, QQ_CAT_SIDECAR_PORT: String(sidecarPort),
    QQ_CAT_SIDECAR_TOKEN: '', OPENAI_API_KEY: envKey, NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '0' };
  delete env.QQ_CAT_SIDECAR_MODE;
  child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(root, 'src', 'bridge.js')], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const base = 'http://127.0.0.1:' + consolePort;
  const endpoint = '/api/reply-decider';
  const consoleHeaders = { 'x-console-token': consoleToken };
  const request = (route = endpoint, options = {}) => fetch(base + route, { signal: AbortSignal.timeout(2000), ...options });
  const status = async () => (await request(endpoint, { headers: consoleHeaders })).json();
  const post = (mode, headers = consoleHeaders) => request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ mode })
  });
  const switchTo = async (mode) => assert.deepEqual(await (await post(mode)).json(), expectedStatus(mode));
  const gatewayState = async (id) => (await readJson(socialFile))?.conversations?.['group:' + id];
  const audit = async () => {
    try { return (await fs.readFile(auditFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const expectAudit = (id, status) => until(async () => (await audit()).find((entry) =>
    entry.scope === 'group:' + id && entry.status === status), 'audit status ' + status);
  const nextRequest = () => until(() => requests.shift(), 'a loopback Decisions request');

  try {
    await until(async () => {
      try { return (await request()).status === 401; }
      catch { return false; }
    }, 'the console HTTP listener');
  } catch (error) {
    error.message += '\n' + logs;
    throw error;
  }

  assert.deepEqual(await status(), expectedStatus('off'));
  assert.equal((await post('active', { 'x-console-token': 'wrong' })).status, 401);
  assert.equal((await post('active', { ...consoleHeaders, 'x-agent-call': '1' })).status, 403);
  const sidecarResponse = await fetch('http://127.0.0.1:' + sidecarPort + endpoint);
  assert.equal(sidecarResponse.status, 403);
  assert.equal((await post('invalid')).status, 400);
  assert.equal(await readJson(modeFile), null);

  peer = new WebSocket('ws://127.0.0.1:' + consolePort + '/onebot/v11/ws');
  peer.addEventListener('message', ({ data }) => {
    const req = JSON.parse(data);
    const dataForAction = req.action === 'get_login_info'
      ? { user_id: Number(botId), nickname: '机器人真名' }
      : req.action === 'get_group_info' ? { group_name: '群名' } : [];
    peer.send(JSON.stringify({ status: 'ok', retcode: 0, data: dataForAction, echo: req.echo }));
  });
  await once(peer, 'open');
  let messageId = 0;
  const send = (id, text, segments = []) => peer.send(JSON.stringify({
    post_type: 'message', message_type: 'group', sub_type: 'normal',
    self_id: Number(botId), group_id: Number(id), user_id: 40001, message_id: ++messageId,
    sender: { user_id: 40001, card: '群名片', nickname: '真实昵称' },
    message: [{ type: 'text', data: { text } }, ...segments]
  }));

  send(ids.off, '关闭模式');
  try { await until(async () => (await gatewayState(ids.off))?.wakeConfig.wakeCount === 1, 'off legacy wake'); } catch (error) { error.message += '\n' + logs + JSON.stringify(await gatewayState(ids.off)); throw error; }
  assert.equal(requests.length, 0);

  await switchTo('shadow');
  send(ids.shadow, '影子模式正文');
  (await nextRequest()).respond(verdict(0.1));
  await expectAudit(ids.shadow, 'would_silence');
  await until(async () => (await gatewayState(ids.shadow))?.wakeConfig.wakeCount === 1, 'shadow legacy wake');
  assert.equal((await gatewayState(ids.shadow)).lastReadThroughSeq, 0);
  send(ids.shadowUnavailable, '影子模式接口故障');
  (await nextRequest()).respond({}, 503);
  await expectAudit(ids.shadowUnavailable, 'unavailable');
  await until(async () => (await gatewayState(ids.shadowUnavailable))?.wakeConfig.wakeCount === 1, 'shadow fallback wake');

  await switchTo('active');
  send(ids.directed, '定向唤醒', [{ type: 'at', data: { qq: botId } }]);
  await until(async () => (await gatewayState(ids.directed))?.lastWakeReason === 'atMention', 'directed legacy wake');
  assert.equal(requests.length, 0);
  assert.deepEqual(await readJson(modeFile), { mode: 'active' });
  send(ids.active, '主动模式正文 真实昵称 群名片 40001');
  const active = await nextRequest();
  assert.deepEqual(active.body.input[0].content[0].data.latest, [{ speaker: '成员1', text: '主动模式正文 … … …' }]);
  active.respond(verdict(0.849));
  const discarded = await expectAudit(ids.active, 'silent');
  assert.deepEqual(Object.keys(discarded).sort(), [
    'elapsedMs', 'error', 'mode', 'model', 'observedSeq', 'probability', 'scope', 'status', 'usage'
  ]);
  let activeState = await gatewayState(ids.active);
  assert.equal(activeState.wakeConfig.wakeCount, 0);
  assert.equal(activeState.lastReadThroughSeq, 1);
  assert.deepEqual(activeState.unread, []);
  send(ids.active, '接口故障');
  (await nextRequest()).respond({ error: 'never log this upstream body' }, 503);
  assert.equal((await expectAudit(ids.active, 'unavailable_skipped')).error, 'http_503');
  activeState = await gatewayState(ids.active);
  assert.equal(activeState.lastReadThroughSeq, 2);
  assert.equal(activeState.wakeConfig.wakeCount, 0);
  send(ids.active, '达到阈值');
  (await nextRequest()).respond(verdict(0.85));
  await until(async () => (await gatewayState(ids.active))?.wakeConfig.wakeCount === 1, 'active eligible wake');

  send(ids.stale, '较早消息');
  const older = await nextRequest();
  send(ids.stale, '新到消息');
  await until(async () => (await gatewayState(ids.stale))?.lastUnreadSeq === 2, 'new message during assess');
  older.respond(verdict(0));
  assert.equal((await expectAudit(ids.stale, 'stale')).observedSeq, 1);
  const pending = await gatewayState(ids.stale);
  assert.equal(pending.lastReadThroughSeq, 0);
  assert.deepEqual(pending.unread.map((message) => message.seq), [1, 2]);
  const merged = await nextRequest();
  assert.deepEqual(merged.body.input[0].content[0].data.latest.map((message) => message.text), ['较早消息', '新到消息']);
  merged.respond(verdict(0.85));
  await until(async () => (await gatewayState(ids.stale))?.wakeConfig.wakeCount === 1, 'fresh merged wake');

  send(ids.switch, '切换竞态');
  const switching = await nextRequest();
  await switchTo('off');
  await switchTo('active');
  switching.respond(verdict(0));
  await expectAudit(ids.switch, 'stale');
  assert.equal((await gatewayState(ids.switch)).lastReadThroughSeq, 0);
  await switchTo('off');
  assert.deepEqual(await status(), expectedStatus('off'));
  assert.deepEqual(await readJson(modeFile), { mode: 'off' });
  const auditText = await fs.readFile(auditFile, 'utf8');
  for (const value of ['offline-fixture-key', envKey, '群名片', '主动模式正文', 'never log this upstream body']) {
    assert.equal(auditText.includes(value) || logs.includes(value) && value.startsWith('offline-'), false);
  }
  assert.doesNotMatch(logs, /Decisions credential inherited by test agy/);
});

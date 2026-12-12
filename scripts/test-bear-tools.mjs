import assert from 'node:assert/strict';
import { browserFiles, browserCommand, checkBrowser } from '../src/browser-runtime.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createBearState, findPublicLinkOnMessage } from '../src/bear-tools-state.js';
import { cleanSpeech, createBearArchive, synthesizeBearSpeech, terms } from '../src/bear-memory.js';
import { selectRoleText } from '../src/role-card.js';
import { formatStickerList, stickerForScope } from '../src/sticker-lib.js';

const owner = 'private:' + '1'.repeat(5);
const group = 'group:' + '2'.repeat(5);
const otherGroup = 'group:' + '3'.repeat(5);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimipara-bear-test-'));
  for (const folder of ['state', 'audio']) fs.mkdirSync(path.join(root, folder));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('profiles require same-group provenance and route updates into one scope', (t) => {
  const root = fixture(t);
  const state = createBearState(root);
  const args = { scope: group, person_id: '7'.repeat(5), aliases: ['测试外号'], source_quote: '可以叫作测试外号' };
  assert.throws(() => state.groupProfile('save', group, owner, args), /逐字原话/);
  const source = { scope: group, messageId: 'probe', sender_id: args.person_id, seq: 2, quote: args.source_quote };
  assert.throws(() => state.groupProfile('search', otherGroup, owner, args), /其他群/);
  assert.equal(state.groupProfile('save', owner, owner, args, source).saved, true);
  assert.equal(state.groupProfile('search', group, owner, { ...args, query: '测试' }).profiles.length, 1);
  assert.equal(state.groupProfile('search', otherGroup, owner, { scope: otherGroup }).profiles.length, 0);
  state.revokeGroupSource(group, 'probe');
  assert.equal(state.groupProfile('search', group, owner, args).profiles.length, 0);
});

test('owner reminders claim on disk before sending and never replay an uncertain occurrence', (t) => {
  const root = fixture(t);
  let clock = Date.parse('2026-01-01T01:58:00Z');
  let state = createBearState(root, { now: () => clock });
  assert.throws(() => state.followup('save', owner, { title: '测试', due_at: '2026-02-31 10:00' }), /不合法/);
  const item = state.followup('save', owner, { title: '测试', due_at: '2026-01-01 10:00', recurrence: 'hourly' }).item;
  assert.equal(item.due_at, '2026-01-01T02:00:00.000Z');
  assert.equal(state.claimDue(owner), null);
  clock += 120_000;
  assert.equal(state.claimDue(group), null);
  const claim = state.claimDue(owner);
  assert.equal(claim.id, item.id);
  const disk = JSON.parse(fs.readFileSync(path.join(root, 'state', 'bear-followups.json'), 'utf8'));
  assert.equal(disk.items[0].delivery, 'sending');
  state.finishDelivery(claim, 'sent');
  assert.equal(state.claimDue(owner), null);
  clock += 3_600_000;
  const uncertain = state.claimDue(owner);
  assert.equal(uncertain.id, item.id);
  state = createBearState(root, { now: () => clock });
  state.haltUnknownDeliveries();
  assert.equal(state.claimDue(owner), null);
  assert.equal(state.followup('list', owner, {}).items[0].delivery, 'unknown');
});

test('role rules and migrated sticker assets follow the exact session scope', () => {
  const role = '# 卡片\n克制\n## 主人设定的全局行为规则\n### 1\n主人正文';
  assert.match(selectRoleText(role, 'v1'), /主人正文/);
  assert.doesNotMatch(selectRoleText(role, 'v1', { includeOwnerRules: false }), /主人正文/);
  const sticker = { id: 'local:bear-emoji/test.gif', desc: '主人表情', assetScope: owner, noteScope: owner };
  assert.equal(stickerForScope(sticker, group), null);
  assert.equal(stickerForScope(sticker, owner).desc, '主人表情');
  assert.doesNotMatch(JSON.stringify(formatStickerList([sticker], '', 30, group)), /主人表情/);
});

test('memory and journals use FTS in scope, even when local embeddings are unavailable', async (t) => {
  const root = fixture(t);
  const file = path.join(root, 'state', 'bear-memory.db');
  const db = new DatabaseSync(file);
  db.exec("CREATE VIRTUAL TABLE bear_search USING fts5(scope UNINDEXED,kind UNINDEXED,row_ref UNINDEXED,title UNINDEXED,content UNINDEXED,terms)"
    + ";CREATE TABLE memories(id TEXT,scope TEXT,kind TEXT,content TEXT,vector TEXT,vector_model TEXT)"
    + ";CREATE TABLE journal_entries(id TEXT PRIMARY KEY,scope TEXT,kind TEXT,day TEXT,title TEXT,content TEXT,source_key TEXT,metadata TEXT,created REAL,updated REAL,origin TEXT)");
  const values = db.prepare('INSERT INTO bear_search VALUES(?,?,?,?,?,?)');
  values.run(owner, 'memories', 'owner-1', '偏好', '爱喝红茶', terms('爱喝红茶').join(' '));
  values.run(group, 'memories', 'group-1', '偏好', '群内喝红茶的事', terms('群内喝红茶的事').join(' '));
  db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?)').run('owner-1', owner, '偏好', '爱喝红茶', '[1,0]', 'local-model');
  db.close();

  let attempted = false;
  const archive = createBearArchive(root, {
    getEmbedding: () => ({ url: 'http://127.0.0.1:9881', model: 'local-model' }),
    fetchImpl: async () => { attempted = true; throw new Error('loopback offline'); },
  });
  const memory = await archive.searchMemory(owner, { query: '红茶' });
  assert.equal(attempted, true);
  assert.equal(memory.mode, 'fts5');
  assert.deepEqual(memory.entries.map(row => row.id), ['owner-1']);
  assert.deepEqual((await archive.searchMemory(group, { query: '红茶' })).entries.map(row => row.id), ['group-1']);

  attempted = false;
  const disabled = createBearArchive(root, {
    getEmbedding: () => ({ enabled: false, url: 'http://127.0.0.1:9881', model: 'local-model' }),
    fetchImpl: async () => { attempted = true; throw new Error('vector search disabled'); },
  });
  assert.equal((await disabled.searchMemory(owner, { query: '红茶' })).entries[0].id, 'owner-1');
  assert.equal(attempted, false);
  const saved = archive.writeJournal(owner, { kind: 'diary', title: '红茶', content: '今天喝红茶', day: '2026-01-01' });
  assert.equal(archive.searchJournal(owner, { query: '红茶' }).entries[0].id, saved.id);
  assert.equal(archive.readJournal(owner, saved).entry.content, '今天喝红茶');
  assert.throws(() => archive.readJournal(group, saved), /没有/);
  assert.equal(archive.searchJournal(group, { query: '红茶' }).entries.length, 0);
});

test('TTS preserves only spoken text and accepts bounded WAV from the configured loopback service', async (t) => {
  const root = fixture(t);
  const phrase = cleanSpeech('**你好**（挥手），[来坐](https://example.invalid/)');
  assert.equal(phrase, '你好 ，来坐');
  assert.throws(() => cleanSpeech('长'.repeat(201)), /200/);
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const result = await synthesizeBearSpeech(root, { url: 'http://127.0.0.1:9880', token: 'fixture' }, phrase,
    async (url, opts) => {
      assert.equal(url.href, 'http://127.0.0.1:9880/v1/audio/speech');
      assert.equal(JSON.parse(opts.body).voice, 'bear');
      assert.equal(opts.redirect, 'error');
      return new Response(wav, { headers: { 'content-type': 'audio/wav' } });
    });
  assert.deepEqual(fs.readFileSync(result), wav);
  await assert.rejects(synthesizeBearSpeech(root, { url: 'http://example.invalid:9880', token: 'fixture' },
    phrase, () => assert.fail('remote TTS must not run')), /尚未配置/);
});

test('stdio MCP propagates only the bound QQ key and denies non-visible browser targets', async (t) => {
  const root = fixture(t);
  const token = 'fixture-console-token';
  fs.writeFileSync(path.join(root, 'state', 'console-token'), token);
  const observed = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    observed.push({ route: req.url, token: req.headers['x-console-token'], body });
    res.setHeader('content-type', 'application/json');
    if (body.tool === 'web_target') {
      res.statusCode = 403;
      res.end(JSON.stringify({ ok: false, error: '不可见链接' }));
    } else res.end(JSON.stringify({ ok: true, value: { received: true } }));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  t.after(() => fake.close());
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ consolePort: fake.address().port }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp-bear-tools.js', import.meta.url))],
    env: { QQ_BEAR_OBSERVED_SEQ: '34', QQ_BEAR_WEB_GRANT: 'fixture-approval', QQ_BRIDGE_SELF_KEY: owner, QQ_CAT_DATA_DIR: root },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'bear-tools-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    for (const name of ['bear_memory_note_save', 'bear_memory_note_forget', 'bear_relationship', 'bear_group_profile_save']) {
      assert.ok(tools.tools.some(tool => tool.name === name), name);
    }
    assert.equal(new Set(tools.tools.map(t => t.name)).size, tools.tools.length);
    assert.equal((await client.callTool({ name: 'bear_memory_search', arguments: { query: '红茶' } })).isError, undefined);
    const refused = await client.callTool({ name: 'bear_web_browse', arguments: { action: 'open', url: 'https://example.invalid/' } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /不可见/);
    for (const call of observed) {
      assert.equal(call.route, '/api/bear/tools');
      assert.equal(call.token, token);
      assert.equal(call.body.key, owner);
      assert.equal(call.body.observedSeq, 34);
    }
    assert.equal(observed[0].body.webGrant, undefined);
    assert.equal(observed[1].body.webGrant, 'fixture-approval');
    assert.equal(findPublicLinkOnMessage({ plain: '看 https://example.invalid/demo。' }, 'https://example.invalid/demo'), true);
    assert.equal(findPublicLinkOnMessage({ plain: '看 https://example.invalid/demo。' }, 'https://example.invalid'), false);
  } finally { await client.close(); }
});

test('offline browser preflight checks library files, isolates the worker and returns only safe version fields', async t => {
  const root = fixture(t);
  const config = { python: process.execPath, library: root };
  const failIfCalled = () => assert.fail('absent source must not execute');
  assert.deepEqual(browserFiles(config).missing, ['web', 'web_browser', 'tools']);
  assert.equal((await checkBrowser(config, failIfCalled)).reason, 'missing_files');
  const lib = path.join(root, 'bear_agent');
  fs.mkdirSync(lib);
  for (const file of ['web', 'web_browser', 'tools']) fs.writeFileSync(path.join(lib, file + '.py'), '# fixture');
  const command = browserCommand(config);
  assert.equal(command.args.includes('--check'), false);
  assert.ok(command.args.includes('-I') && command.args.includes('-B'));
  const result = await checkBrowser(config, async (binary, argv, { env }) => {
    assert.equal(binary, config.python);
    assert.ok(argv.includes('--check'));
    assert.equal(env.OPENAI_API_KEY, undefined);
    const versions = { python: '3.12', bear: '2.0', httpx: '0.28', playwright: '1.60', aiohttp: '3.14', extra: root };
    return { stdout: JSON.stringify({ ready: true, reason: 'ok', versions, privatePath: root }) };
  });
  assert.equal(result.ready, true);
  assert.equal(result.pinned, false);
  assert.equal(JSON.stringify(result).includes('privatePath'), false);
  assert.equal(result.versions.extra, undefined);
  assert.equal((await checkBrowser(config, async () => { throw new Error(root); })).reason, 'unavailable');
});

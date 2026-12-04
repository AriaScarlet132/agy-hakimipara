import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AgyApiClient,
  AGY_BACKEND_MODES,
  classifyCliError,
} from '../src/agy-client.js';
import { createTurnCollector, unwrap } from '../src/turn-collector.js';
import { AUTO_UPDATE_DISABLED, DEFAULT_BRANCH } from '../src/self-updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'assets') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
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

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimipara-cli-only-'));

try {
  console.log('Running CLI-only compliance, audit & regression tests...');

  await test('Static repository audit: zero executable LS RPC, internal CSRF/transcript reads, fallback model lists or --dangerously-skip-permissions', async () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'client-ls-runner.js')), false, 'src/client-ls-runner.js MUST be deleted');

    const forbiddenPatterns = [
      /client-ls-runner/,
      /discoverClientLanguageServer/,
      /callClientLsRpc/,
      /LanguageServerService/,
      /ConversationService/,
      /RefreshMcpServers/,
      /ANTIGRAVITY_LS_ADDRESS/,
      /ANTIGRAVITY_CSRF_TOKEN/,
      /x-antigravity-csrf-token/i,
      /x-codeium-csrf-token/i,
      /probeTranscriptLastPromptTokens/,
      /archiveClientConversationQuietly/,
      /client-ls-registry\.json/,
      /transcript_full\.jsonl/,
      /FALLBACK_AGY_MODELS/,
      /--dangerously-skip-permissions/,
    ];

    const scanTargets = [
      ...walkFiles(path.join(ROOT, 'src')),
      ...walkFiles(path.join(ROOT, 'scripts')),
      ...walkFiles(path.join(ROOT, 'hooks')),
      ...walkFiles(path.join(ROOT, 'sidecars')),
      ...walkFiles(path.join(ROOT, 'cat-workspace')),
      ...walkFiles(path.join(ROOT, 'public')),
      path.join(ROOT, 'config.example.json'),
      path.join(ROOT, 'package.json'),
    ];

    const violations = [];
    for (const file of scanTargets) {
      if (!fs.existsSync(file)) continue;
      if (path.resolve(file) === path.resolve(__dirname, 'test-cli-only.mjs')) continue;
      const ext = path.extname(file).toLowerCase();
      if (!['.js', '.mjs', '.cjs', '.json', '.html', '.ps1'].includes(ext)) continue;
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        // Allow negative assertion in test-agy-client.mjs verifying flag is absent
        if (path.basename(file) === 'test-agy-client.mjs' && line.includes("includes('--dangerously-skip-permissions'), false")) continue;
        for (const re of forbiddenPatterns) {
          if (re.test(line)) {
            violations.push(`${path.relative(ROOT, file)}:${i + 1} matched ${re}: ${line.trim().slice(0, 120)}`);
          }
        }
      }
    }
    assert.deepEqual(violations, [], `Found forbidden internal/LS references:\n${violations.join('\n')}`);
  });

  await test('agy models failure never returns hardcoded fallback models (missing / auth / quota / empty)', async () => {
    assert.deepEqual(AGY_BACKEND_MODES, ['agy-cli']);
    assert.equal(AUTO_UPDATE_DISABLED, true);
    assert.equal(DEFAULT_BRANCH, 'cli-only');

    // 1. Missing binary
    const missingClient = new AgyApiClient({
      binaryPath: path.join(tmpDir, 'does-not-exist-agy.exe'),
      workspaceDir: path.join(ROOT, 'cat-workspace'),
    });
    const resMissing = await missingClient.fetchAvailableModels({ force: true });
    assert.equal(resMissing.available, false);
    assert.equal(resMissing.source, 'unavailable');
    assert.equal(resMissing.errorCode, 'cli_missing');
    assert.deepEqual(resMissing.models, []);

    // 2. Auth required
    const authClient = new AgyApiClient({
      binaryPath: process.execPath,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      execFileImpl: (_bin, _args, _opts, cb) => cb(new Error('exit 1'), '', 'Error: authentication required. Please run agy to sign in.'),
    });
    const resAuth = await authClient.fetchAvailableModels({ force: true });
    assert.equal(resAuth.available, false);
    assert.equal(resAuth.source, 'unavailable');
    assert.equal(resAuth.errorCode, 'auth_required');
    assert.deepEqual(resAuth.models, []);

    // 3. Quota exhausted
    const quotaClient = new AgyApiClient({
      binaryPath: process.execPath,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      execFileImpl: (_bin, _args, _opts, cb) => cb(new Error('exit 1'), '', 'HTTP 429: quota exhausted for current subscription'),
    });
    const resQuota = await quotaClient.fetchAvailableModels({ force: true });
    assert.equal(resQuota.available, false);
    assert.equal(resQuota.errorCode, 'quota_exhausted');
    assert.deepEqual(resQuota.models, []);

    // 4. Reject non-agy-cli backend switching
    assert.throws(() => missingClient.setBackendMode('client-ls'), /agy-cli/);
    assert.throws(() => missingClient.setBackendMode('auto'), /agy-cli/);
  });

  await test('CLI missing, auth expired, quota exhausted stop safely with structured error & zero fallback', async () => {
    assert.equal(classifyCliError('authentication required'), 'auth_required');
    assert.equal(classifyCliError('HTTP 429 rate limit exceeded'), 'quota_exhausted');
    assert.equal(classifyCliError('', { spawnError: Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }) }), 'cli_missing');

    // Case A: CLI binary missing
    const missingApi = new AgyApiClient({
      binaryPath: path.join(tmpDir, 'missing-agy.exe'),
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile: path.join(tmpDir, 'missing-sessions.json'),
    });
    const sidMissing = 'cli-missing-sess';
    unwrap(await missingApi.sessions.create({ sessionId: sidMissing }), 'create missing');
    missingApi.events.follow(sidMissing);
    let missingReason = null;
    const ac1 = new AbortController();
    const wait1 = (async () => {
      for await (const env of missingApi.events.mux({}, ac1.signal)) {
        if (env.payload?.sessionId === sidMissing && env.payload?.event?.type === 'turn/end') {
          missingReason = env.payload.event.data?.reason;
          ac1.abort();
          break;
        }
      }
    })();
    unwrap(await missingApi.sessions.prompt({ sessionId: sidMissing, content: [{ type: 'text', text: 'hello' }] }), 'prompt missing');
    await wait1;
    assert.equal(missingReason?.kind, 'error');
    assert.equal(missingReason?.code, 'cli_missing');
    assert.equal(missingApi.getLiveStatus().binaryExists, false);

    // Case B & C: Real child mock CLI returning auth_required, quota_exhausted, missing usage, and hang-cancel
    const mockCliScript = path.join(tmpDir, 'mock-cli-scenarios.mjs');
    const pidFile = path.join(tmpDir, 'hang-child.pid');
    fs.writeFileSync(
      mockCliScript,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write('gemini-3.6-flash-medium\\tGemini 3.6 Flash (Medium)\\n');
  process.exit(0);
}
const printArg = args.find((a) => a.startsWith('--print=')) || '';
const prompt = printArg.slice('--print='.length);
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'pro-conv-101';

if (prompt.includes('__AUTH_EXPIRED__')) {
  process.stderr.write('Error: authentication required (session expired)\\n');
  process.exit(1);
}
if (prompt.includes('__QUOTA_OUT__')) {
  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'HTTP 429 quota exhausted', response: '' } }) + '\\n');
  process.exit(1);
}
if (prompt.includes('__NO_USAGE__')) {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-3.6-flash-medium', cwd: process.cwd(), tools: [] } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '收到无用量回包' } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '收到无用量回包' } }) + '\\n');
  process.exit(0);
}
if (prompt.includes('__HANG_PID__')) {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-3.6-flash-medium', cwd: process.cwd(), tools: [] } }) + '\\n');
  setInterval(() => {}, 5000);
}
`,
      'utf8',
    );

    const scenarioApi = new AgyApiClient({
      binaryPath: mockCliScript,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile: path.join(tmpDir, 'scenario-sessions.json'),
      defaultModel: 'gemini-3.6-flash-medium',
      spawnImpl: (_bin, args, opts) => spawn(process.execPath, [mockCliScript, ...args], opts),
      execFileImpl: (_bin, args, opts, cb) => execFile(process.execPath, [mockCliScript, ...args], opts, cb),
    });

    const runScenario = async (sid, text) => {
      unwrap(await scenarioApi.sessions.create({ sessionId: sid }), 'create scenario');
      scenarioApi.events.follow(sid);
      const collector = createTurnCollector();
      let end = null;
      const ac = new AbortController();
      const done = (async () => {
        for await (const env of scenarioApi.events.mux({}, ac.signal)) {
          if (env.payload?.sessionId === sid && env.payload?.type === 'session/event') {
            const res = collector.push(env.payload.event);
            if (res) {
              end = res;
              ac.abort();
              break;
            }
          }
        }
      })();
      unwrap(await scenarioApi.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text }] }), 'prompt scenario');
      await done;
      return end;
    };

    const authEnd = await runScenario('s-auth', '__AUTH_EXPIRED__');
    assert.equal(authEnd?.reason?.kind, 'error');
    assert.equal(authEnd?.reason?.code, 'auth_required');
    assert.equal(scenarioApi.getLiveStatus().cliAvailable, false);

    const quotaEnd = await runScenario('s-quota', '__QUOTA_OUT__');
    assert.equal(quotaEnd?.reason?.kind, 'error');
    assert.equal(quotaEnd?.reason?.code, 'quota_exhausted');
    assert.equal(scenarioApi.getLiveStatus().cliAvailable, false);

    // Unknown usage marked cleanly without touching any internal transcript
    const noUsageEnd = await runScenario('s-nousage', '__NO_USAGE__');
    assert.equal(noUsageEnd?.reason?.kind, 'completed');
    assert.equal(noUsageEnd?.text, '收到无用量回包');
    const noUsageStats = scenarioApi.getSessionContextStats('s-nousage');
    assert.equal(noUsageStats.lastPromptTokens, null);
    assert.equal(noUsageStats.usageStatus, 'unknown');

    // Cancellation kills spawned child process with zero leftover PIDs
    const sidHang = 's-hang';
    unwrap(await scenarioApi.sessions.create({ sessionId: sidHang }), 'create hang');
    scenarioApi.events.follow(sidHang);
    const waitInit = new Promise((resolve) => {
      const u = scenarioApi.subscribeLive((ev) => {
        if (ev.type === 'init' && ev.sessionId === sidHang) {
          u();
          resolve();
        }
      });
    });
    unwrap(await scenarioApi.sessions.prompt({ sessionId: sidHang, content: [{ type: 'text', text: '__HANG_PID__' }] }), 'prompt hang');
    await waitInit;
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(childPid > 0 && isPidAlive(childPid), 'Mock CLI child process should be running before cancel');
    const cancelRes = unwrap(await scenarioApi.callUnary('session.cancel', { sessionId: sidHang }), 'session.cancel');
    assert.equal(cancelRes.stopped, true);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(isPidAlive(childPid), false, `Child process PID ${childPid} MUST exit after cancel with no leftover process`);
  });

  await test('Bridge E2E runtime audit: legacy config migration, strict CLI-only APIs, disabled updater & zero honeypot LS RPC traffic', async () => {
    // 1. Start a local honeypot HTTP server masquerading as an Antigravity internal Language Server
    const honeypotHits = [];
    const honeypotServer = http.createServer((req, res) => {
      honeypotHits.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ workspaceInfos: [] }));
    });
    await new Promise((r) => honeypotServer.listen(0, '127.0.0.1', r));
    const honeypotPort = honeypotServer.address().port;

    // 2. Plant decoy daemon JSON in isolated HOME / USERPROFILE pointing to honeypotServer
    const fakeHome = path.join(tmpDir, 'audit-home');
    const daemonDir = path.join(fakeHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, `hub_${honeypotPort}.json`),
      JSON.stringify({ pid: process.pid, httpPort: honeypotPort, csrfToken: 'decoy-csrf-must-not-be-read', lsVersion: '9.9.9' }),
      'utf8',
    );

    // 3. Create real executable mock agy launcher for bridge subprocess
    const mockAgyJs = path.join(tmpDir, 'bridge-mock-agy.mjs');
    const modeFlagFile = path.join(tmpDir, 'mock-agy-fail-models.flag');
    fs.writeFileSync(
      mockAgyJs,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  if (fs.existsSync(${JSON.stringify(modeFlagFile)})) {
    process.stderr.write('Error: authentication required\\n');
    process.exit(1);
  }
  process.stdout.write([
    'gemini-3.6-flash-medium\\tGemini 3.6 Flash (Medium)',
    'gemini-3.1-pro-medium\\tGemini 3.1 Pro (Medium)',
  ].join('\\n') + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'e2e-conv-1', status: 'SUCCESS', response: 'ok' } }) + '\\n');
process.exit(0);
`,
      'utf8',
    );

    let mockAgyBin;
    if (process.platform === 'win32') {
      mockAgyBin = path.join(tmpDir, 'mock-agy.cmd');
      fs.writeFileSync(mockAgyBin, `@echo off\r\n"${process.execPath}" "${mockAgyJs}" %*\r\n`, 'utf8');
    } else {
      mockAgyBin = path.join(tmpDir, 'mock-agy');
      fs.writeFileSync(mockAgyBin, `#!/bin/sh\nexec "${process.execPath}" "${mockAgyJs}" "$@"\n`, { mode: 0o755 });
    }

    // 4. Seed legacy config.json with backend="dsh" and agy.backendMode="client-ls" to test forced migration
    const dataDir = path.join(tmpDir, 'audit-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const bridgePort = await getFreePort();
    const consoleToken = 'audit-console-token-0123456789abcdef';
    const cfgPath = path.join(dataDir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        backend: 'dsh',
        agy: {
          backendMode: 'client-ls',
          binaryPath: mockAgyBin,
          model: 'gemini-3.6-flash-medium',
        },
        consolePort: bridgePort,
        consoleToken,
        ownerQQ: '10001',
        allow: { private: ['10001'], groups: [] },
        allowAllWhenEmpty: false,
        onebot: { mode: 'ws-reverse', reversePath: '/onebot/v11/ws', accessToken: 'tok-audit' },
      }, null, 2),
      'utf8',
    );

    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'bridge.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        QQ_CAT_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let bridgeLogs = '';
    child.stdout.on('data', (d) => { bridgeLogs += d.toString('utf8'); });
    child.stderr.on('data', (d) => { bridgeLogs += d.toString('utf8'); });

    try {
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${bridgePort}/api/status`, {
            headers: { 'x-console-token': consoleToken },
            signal: AbortSignal.timeout(1000),
          });
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, `Bridge failed to start for audit:\n${bridgeLogs}`);

      // Verify legacy config migrated on disk with zero LS fallback retained
      const migratedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(migratedCfg.backend, 'agy-cli');
      assert.equal(migratedCfg.agy.backendMode, 'agy-cli');

      // Verify default mode is closed-agent on fresh dataDir
      const status = await (await fetch(`http://127.0.0.1:${bridgePort}/api/status`, {
        headers: { 'x-console-token': consoleToken },
      })).json();
      assert.equal(status.backend, 'agy-cli');
      assert.equal(status.mode, 'closed-agent');
      assert.equal(status.agy.backend, 'agy-cli');
      assert.equal(status.agy.binaryExists, true);
      assert.equal('clientLsConnected' in status.agy, false, 'Must not expose clientLsConnected');
      assert.equal('clientLsAddress' in status.agy, false, 'Must not expose clientLsAddress');

      // Verify /api/onebot/config exposes CLI-only fields
      const obCfg = await (await fetch(`http://127.0.0.1:${bridgePort}/api/onebot/config`, {
        headers: { 'x-console-token': consoleToken },
      })).json();
      assert.equal(obCfg.agy.backendMode, 'agy-cli');
      assert.equal('clientLsConnected' in obCfg.agy, false);

      // Verify POST /api/agy/config rejects non-agy-cli modes
      for (const badMode of ['client-ls', 'auto']) {
        const badRes = await fetch(`http://127.0.0.1:${bridgePort}/api/agy/config`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-console-token': consoleToken },
          body: JSON.stringify({ backendMode: badMode }),
        });
        assert.equal(badRes.status, 400, `POST /api/agy/config must reject backendMode=${badMode}`);
      }

      // Verify /api/engine/model returns real CLI models when available
      const modelsOk = await (await fetch(`http://127.0.0.1:${bridgePort}/api/engine/model?refresh=1`, {
        headers: { 'x-console-token': consoleToken },
      })).json();
      assert.equal(modelsOk.modelsAvailable, true);
      assert.equal(modelsOk.catalogSource, 'agy-cli');
      assert.equal(modelsOk.models.length, 2);

      // Verify /api/engine/model returns unavailable (and empty list) when agy models fails
      fs.writeFileSync(modeFlagFile, '1', 'utf8');
      const modelsFail = await (await fetch(`http://127.0.0.1:${bridgePort}/api/engine/model?refresh=1`, {
        headers: { 'x-console-token': consoleToken },
      })).json();
      assert.equal(modelsFail.modelsAvailable, false);
      assert.equal(modelsFail.catalogSource, 'unavailable');
      assert.deepEqual(modelsFail.models, []);
      assert.equal(modelsFail.modelsErrorCode, 'auth_required');

      // Verify manual compact & updater endpoints do not touch LS or allow auto-overwrite
      const compactRes = await (await fetch(`http://127.0.0.1:${bridgePort}/api/context-guard/compact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': consoleToken },
        body: JSON.stringify({ key: 'private:10001' }),
      })).json();
      assert.equal(compactRes.ok, true);

      const updCheck = await (await fetch(`http://127.0.0.1:${bridgePort}/api/system/update-check`, {
        headers: { 'x-console-token': consoleToken },
      })).json();
      assert.equal(updCheck.ok, true);
      assert.equal(updCheck.disabled, true);
      assert.equal(updCheck.hasUpdate, false);

      const updApplyRes = await fetch(`http://127.0.0.1:${bridgePort}/api/system/update-apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': consoleToken },
        body: JSON.stringify({}),
      });
      assert.equal(updApplyRes.status, 403, 'POST /api/system/update-apply MUST be blocked with 403 on CLI-only branch');

      // CRITICAL RUNTIME AUDIT: zero requests to decoy internal LS honeypot!
      assert.deepEqual(honeypotHits, [], `Bridge made unexpected internal LS RPC request(s): ${JSON.stringify(honeypotHits)}`);
    } finally {
      child.kill();
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 2000);
      });
      await new Promise((r) => honeypotServer.close(r));
    }
  });

  await test('agy-cli-settings.example.json enforces least privilege and disables G1 overage credits', async () => {
    const settingsPath = path.join(ROOT, 'agy-cli-settings.example.json');
    assert.ok(fs.existsSync(settingsPath), 'agy-cli-settings.example.json must exist');
    const cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(cfg.useG1Credits, false, 'useG1Credits must be false to prevent automatic overage billing');
    assert.equal(cfg.allowNonWorkspaceAccess, false);
    assert.equal(cfg.toolPermission, 'request-review');
    assert.ok(Array.isArray(cfg.permissions?.deny));
    for (const mustDeny of ['command(*)', 'write_file(*)', 'execute_url(*)', 'read_url(*)']) {
      assert.ok(cfg.permissions.deny.includes(mustDeny), `permissions.deny must include ${mustDeny}`);
    }
    assert.ok(Array.isArray(cfg.permissions?.allow));
    assert.equal(cfg.permissions.allow.includes('mcp(*)'), false, 'permissions.allow must NOT allow wildcard mcp(*)');
    assert.ok(cfg.permissions.allow.includes('mcp(onebot/*)'));
  });

  console.log(`\nAll ${passed} CLI-only compliance & regression tests passed!`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

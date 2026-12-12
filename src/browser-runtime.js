import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CODE_ROOT } from './runtime-paths.js';

const worker = path.join(CODE_ROOT, 'scripts', 'web-browser-worker.py');
const versions = path.join(CODE_ROOT, 'scripts', 'requirements-browser.txt');
const run = promisify(execFile);

function file(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  try { return fs.statSync(p).isFile(); }
  catch { return false; }
}

// No subprocess or network access during normal dashboard refreshes.
export function browserFiles(config) {
  const lib = typeof config?.library === 'string' && path.isAbsolute(config.library)
    ? path.join(config.library, 'bear_agent') : '';
  const items = { python: file(config?.python), worker: file(worker) && file(versions) };
  for (const name of ['web', 'web_browser', 'tools']) items[name] = !!lib && file(path.join(lib, name + '.py'));
  const missing = Object.keys(items).filter(k => !items[k]);
  return { ready: !missing.length, missing };
}

export function browserCommand(config, check = false) {
  const files = browserFiles(config);
  if (!files.ready) throw new Error('浏览器缺少运行文件 ' + files.missing.join('、'));
  const args = ['-I', '-B', '-u', '-X', 'utf8', worker, '--library', config.library];
  if (config.proxy) args.push('--proxy', String(config.proxy));
  if (check) args.push('--check');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(?:path|systemroot|windir|comspec|temp|tmp|tmpdir|localappdata|appdata|programfiles(?:\(x86\))?|userprofile|home|lang|lc_all|playwright_browsers_path|bear_browser_channel)$/i.test(k)));
  return { python: config.python, args, env };
}

let checking;
export async function checkBrowser(config, execute = run) {
  const files = browserFiles(config);
  if (!files.ready) return { ...files, reason: 'missing_files' };
  if (checking) return { ready: false, reason: 'busy' };
  checking = true;
  try {
    const { python, args, env } = browserCommand(config, true);
    const { stdout } = await execute(python, args, { windowsHide: true, env, timeout: 12000, maxBuffer: 16384 });
    const report = JSON.parse(stdout);
    // Whitelist fields. Never forward a traceback, local path or process output.
    const safe = value => typeof value === 'string' && /^[0-9a-z.-]{1,24}$/i.test(value) ? value : '';
    const versions = Object.fromEntries(['python', 'bear', 'aiohttp', 'httpx', 'playwright']
      .map(k => [k, safe(report.versions?.[k]) || 'missing']));
    return { ready: report.ready === true && !Object.values(versions).includes('missing'),
      reason: ['imports', 'proxy', 'dependencies', 'contract', 'ok'].includes(report.reason) ? report.reason : 'unavailable',
      versions, pinned: report.pinned === true };
  } catch {
    return { ready: false, reason: 'unavailable' };
  } finally { checking = false; }
}

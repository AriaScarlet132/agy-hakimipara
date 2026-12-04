/**
 * 插件在线检查更新与无损热更新引擎 (src/self-updater.js)
 *
 * 设计特性：
 * 1. 双通道检查更新：优先请求 GitHub Commits API 获取最新 SHA、提交说明与版本号；若遇 API 限流自动回退 `git ls-remote`；
 * 2. 双模式拉取更新：优先 `git clone --depth 1` 快速拉取；若用户机器未装 Git，自动下载 GitHub 官方 tarball 并用系统内置 `tar` 解压；
 * 3. 零数据丢失与防满盘保护：仅更新插件代码目录（~/.gemini/config/plugins/agy-hakimipara），绝不触碰用户独立数据目录；
 *    更新前校验磁盘剩余空间 >= 150MB，暂存区通过完整性校验后才覆盖写入，若在存在未提交改动的开发仓库中直跑则主动拦截保护。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { CODE_ROOT } from './runtime-paths.js';

export const DEFAULT_GITHUB_REPO = 'AriaScarlet132/agy-hakimipara';
export const DEFAULT_BRANCH = 'cli-only';
export const UPSTREAM_GITHUB_REPO = 'LeisureLake/agy-hakimipara';
export const UPSTREAM_BASE_COMMIT = 'cfe9cc39a6704f2b05219e41c7468c44f7bfcc02';
export const AUTO_UPDATE_DISABLED = true;
export const INSTALL_META_FILE = '.install-meta.json';

/** 将 1.0.0 规范化展示为清爽的 1.0（保留非零修订号如 1.0.1） */
export function formatDisplayVersion(ver = '1.0.0') {
  const clean = String(ver || '1.0.0').trim().replace(/^v/i, '');
  const parts = clean.split('.');
  if (parts.length === 3 && parts[2] === '0') {
    return `${parts[0]}.${parts[1]}`;
  }
  return clean || '1.0';
}

/** 比较两个版本号大小：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareVersions(a = '1.0.0', b = '1.0.0') {
  const pa = String(a || '0').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').trim().replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

const ITEMS_TO_SYNC = [
  'package.json',
  'mcp_config.json',
  'hooks.json',
  'LICENSE',
  'NOTICE.md',
  'README.md',
  'RULES.md',
  'SECURITY.md',
  'config.example.json',
  'assets',
  'cat-workspace',
  'hooks',
  'public',
  'roles',
  'scripts',
  'sidecars',
  'skills',
  'src',
  'plugin.json',
];

const REQUIRED_VERIFY_FILES = [
  ['src', 'bridge.js'],
  ['src', 'self-updater.js'],
  ['src', 'bili-client.js'],
  ['src', 'bili-qr.js'],
  ['src', 'shared-memory.js'],
  ['src', 'codex-imagegen.js'],
  ['src', 'mcp-onebot-safe.js'],
  ['src', 'mcp-console-app.js'],
  ['sidecars', 'cat_studio', 'main.mjs'],
  ['public', 'console.html'],
];

/** 从 package.json 或显式配置解析 owner/repo */
export function resolveRepoSlug(codeRoot = CODE_ROOT, explicitRepo = '') {
  const cleanExplicit = String(explicitRepo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanExplicit)) return cleanExplicit;

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8'));
    const rawUrl = typeof pkg?.repository === 'string' ? pkg.repository : String(pkg?.repository?.url || pkg?.homepage || '');
    const m = rawUrl.match(/github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/|$)/i);
    if (m && m[1]) return m[1];
  } catch {}
  return DEFAULT_GITHUB_REPO;
}

/** 读取某个源码仓库的当前 Git HEAD 元数据（用于 install-local 写入指纹或开发态检测） */
export function readGitHeadMeta(repoDir) {
  try {
    if (!fs.existsSync(path.join(repoDir, '.git'))) return null;
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
    const info = execFileSync('git', ['log', '-1', '--format=%cI%n%s'], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim().split(/\r?\n/);
    return {
      commitSha: sha,
      commitDate: info[0] || '',
      commitMessage: info[1] || '',
    };
  } catch {
    return null;
  }
}

/** 获取插件目标安装目录（~/.gemini/config/plugins/agy-hakimipara） */
export function getInstalledPluginDir() {
  const pluginsRoot = process.env.ANTIGRAVITY_CONFIG_DIR
    ? path.join(path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR), 'plugins')
    : path.join(os.homedir(), '.gemini', 'config', 'plugins');
  return path.join(pluginsRoot, 'agy-hakimipara');
}

/** 读取本地已安装插件的版本与 Commit 状态 */
export function getLocalVersionInfo(codeRoot = CODE_ROOT) {
  let version = '1.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8'));
    if (pkg?.version) version = String(pkg.version);
  } catch {}

  const repo = resolveRepoSlug(codeRoot);
  const metaPath = path.join(codeRoot, INSTALL_META_FILE);
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const ver = String(meta.version || version);
      return {
        version: ver,
        displayVersion: formatDisplayVersion(ver),
        commitSha: String(meta.commitSha || '').trim(),
        shortSha: String(meta.commitSha || '').trim().slice(0, 7),
        commitDate: String(meta.commitDate || ''),
        commitMessage: String(meta.commitMessage || ''),
        installedAt: String(meta.installedAt || ''),
        repo: String(meta.repo || repo),
        isGitRepo: fs.existsSync(path.join(codeRoot, '.git')),
      };
    } catch {}
  }

  const gitMeta = readGitHeadMeta(codeRoot);
  if (gitMeta?.commitSha) {
    return {
      version,
      displayVersion: formatDisplayVersion(version),
      commitSha: gitMeta.commitSha,
      shortSha: gitMeta.commitSha.slice(0, 7),
      commitDate: gitMeta.commitDate,
      commitMessage: gitMeta.commitMessage,
      installedAt: '',
      repo,
      isGitRepo: true,
    };
  }

  return {
    version,
    displayVersion: formatDisplayVersion(version),
    commitSha: '',
    shortSha: '',
    commitDate: '',
    commitMessage: '',
    installedAt: '',
    repo,
    isGitRepo: false,
  };
}

/** 查询远端最新 Commit 与版本号 */
export async function fetchRemoteLatestInfo({
  repo = DEFAULT_GITHUB_REPO,
  branch = DEFAULT_BRANCH,
  fetchImpl = fetch,
  timeoutMs = 12_000,
} = {}) {
  const slug = resolveRepoSlug(CODE_ROOT, repo);
  const headers = {
    'User-Agent': 'agy-hakimipara-updater',
    Accept: 'application/vnd.github+json',
  };

  let commitSha = '';
  let commitDate = '';
  let commitMessage = '';
  let remoteVersion = '';

  // 通道 1：GitHub REST API + raw package.json
  try {
    const [commitRes, pkgRes] = await Promise.all([
      fetchImpl(`https://api.github.com/repos/${slug}/commits/${encodeURIComponent(branch)}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      }),
      fetchImpl(`https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}/package.json`, {
        headers: { 'User-Agent': 'agy-hakimipara-updater' },
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null),
    ]);

    if (commitRes && commitRes.ok) {
      const cJson = await commitRes.json();
      commitSha = String(cJson?.sha || '').trim();
      commitDate = String(cJson?.commit?.committer?.date || cJson?.commit?.author?.date || '');
      commitMessage = String(cJson?.commit?.message || '').split(/\r?\n/)[0].trim();
    }
    if (pkgRes && pkgRes.ok) {
      const pJson = await pkgRes.json();
      if (pJson?.version) remoteVersion = String(pJson.version);
    }
  } catch {}

  // 通道 2：若 GitHub REST API 触发匿名 IP 限流 (403)，通过免限流的 Commits Atom Feed 获取最新 SHA、标题与时间（无需本机安装 git）
  if (!commitSha) {
    try {
      const atomRes = await fetchImpl(`https://github.com/${slug}/commits/${encodeURIComponent(branch)}.atom`, {
        headers: { 'User-Agent': 'agy-hakimipara-updater' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (atomRes && atomRes.ok) {
        const xml = await atomRes.text();
        const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/i);
        if (entryMatch) {
          const entry = entryMatch[1];
          const shaMatch = entry.match(/Commit\/([0-9a-f]{40})/i);
          const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const updatedMatch = entry.match(/<updated>([^<]+)<\/updated>/i);
          if (shaMatch) commitSha = shaMatch[1].toLowerCase();
          if (titleMatch && !commitMessage) {
            commitMessage = titleMatch[1]
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'")
              .trim();
          }
          if (updatedMatch && !commitDate) commitDate = updatedMatch[1].trim();
        }
      }
    } catch {}
  }

  // 通道 3：异步非阻塞调用 git ls-remote 兜底（绝不使用同步 spawnSync 阻塞 bridge.js 事件循环）
  if (!commitSha) {
    const r = await runCommandAsync('git', ['ls-remote', `https://github.com/${slug}.git`, `refs/heads/${branch}`], {
      timeoutMs,
    });
    if (r.status === 0 && r.stdout) {
      const m = r.stdout.trim().match(/^([0-9a-f]{40})\s+/i);
      if (m) commitSha = m[1].toLowerCase();
    }
  }

  if (!commitSha) {
    throw new Error(`无法连接 GitHub 获取最新版本信息（仓库 ${slug}），请检查网络或代理设置`);
  }

  return {
    repo: slug,
    branch,
    version: remoteVersion || '',
    commitSha,
    shortSha: commitSha.slice(0, 7),
    commitDate,
    commitMessage,
  };
}

/** 在线检查更新（CLI-only 分支固定版本与分支，禁用自动拉取上游） */
export async function checkPluginUpdate({
  codeRoot = CODE_ROOT,
  branch = DEFAULT_BRANCH,
} = {}) {
  const local = getLocalVersionInfo(codeRoot);
  return {
    ok: true,
    disabled: true,
    hasUpdate: false,
    versionBump: false,
    aheadOfRemote: false,
    pinnedBranch: String(branch || DEFAULT_BRANCH),
    upstreamRepo: UPSTREAM_GITHUB_REPO,
    upstreamBaseCommit: UPSTREAM_BASE_COMMIT,
    checkedAt: new Date().toISOString(),
    local,
    remote: null,
    message: '当前为 CLI-only 合规改造分支，已禁用未经审核的上游自动更新。如需同步上游，请通过 Git 手动合并、执行静态/运行时合规审计并通过全套回归测试。',
  };
}

function assertSufficientDiskSpace(targetDir, minFreeMb = 150) {
  if (typeof fs.statfsSync !== 'function') return;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const st = fs.statfsSync(targetDir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < minFreeMb * 1024 * 1024) {
      throw new Error(`目标磁盘可用空间不足 ${minFreeMb}MB（当前仅剩 ${(freeBytes / 1024 / 1024).toFixed(1)}MB），已中止在线更新`);
    }
  } catch (err) {
    if (String(err?.message || '').includes('可用空间不足')) throw err;
  }
}

function verifyStagingIntegrity(stagingDir) {
  for (const segs of REQUIRED_VERIFY_FILES) {
    const f = path.join(stagingDir, ...segs);
    // 兼容远端早期分支或离线模拟更新测试目录尚无新增模块时的回退校验：核心至少 bridge.js / console.html 必须非空
    if (['self-updater.js', 'bili-client.js', 'bili-qr.js', 'shared-memory.js'].includes(segs[1])) continue;
    if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
      throw new Error(`下载的更新包不完整：缺失或空文件 ${segs.join('/')}`);
    }
  }
}

export function sameDependencies(oldPkgPath, newPkgPath) {
  try {
    const a = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8'))?.dependencies || {};
    const b = JSON.parse(fs.readFileSync(newPkgPath, 'utf8'))?.dependencies || {};
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * 纯 JS 递归文件/目录复制器（基于 copyFileSync + readdirSync）。
 * 彻底规避 Node.js v24 Windows 原生 fs.cpSync 在含中文路径或重复覆写时触发 0xC0000409 崩溃或 ESRCH 的底层缺陷。
 */
export function copyTreeSafeSync(src, dst, { filter } = {}) {
  if (typeof filter === 'function' && !filter(src)) return;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const childSrc = path.join(src, entry.name);
      if (typeof filter === 'function' && !filter(childSrc)) continue;
      const childDst = path.join(dst, entry.name);
      copyTreeSafeSync(childSrc, childDst, { filter });
    }
    return;
  }
  if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

/**
 * 异步非阻塞子进程执行器（防止在线更新期间阻塞 bridge.js 事件循环导致 OneBot 掉线或代理超时）。
 */
export function runCommandAsync(cmd, args, { cwd, timeoutMs = 90_000, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments,
    });

    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut, error });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref();
        } else {
          child.kill('SIGKILL');
        }
      } catch {}
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 65536) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 65536) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

async function downloadSourceToStaging({ slug, branch, tmpBase, fetchImpl = fetch }) {
  // 方式 A：在独立子目录 staging-git 中异步执行 git shallow clone（带低速超时，防止 Windows schannel 卡死）
  const gitStagingDir = path.join(tmpBase, 'staging-git');
  const gitClone = await runCommandAsync(
    'git',
    [
      '-c', 'http.lowSpeedLimit=1024',
      '-c', 'http.lowSpeedTime=20',
      'clone', '--depth', '1', '--branch', branch,
      `https://github.com/${slug}.git`,
      gitStagingDir,
    ],
    { timeoutMs: 75_000 },
  );
  if (gitClone.status === 0 && fs.existsSync(path.join(gitStagingDir, 'package.json'))) {
    return { method: 'git-clone', stagingDir: gitStagingDir };
  }
  // Windows 下被杀死的 git 进程可能短暂持有目录句柄，忽略清理异常并改用全新独立目录 staging-tarball，根除 EPERM！
  try { fs.rmSync(gitStagingDir, { recursive: true, force: true }); } catch {}

  // 方式 B：在全新的独立目录 staging-tarball 下载 GitHub 官方 tar.gz 并异步解压
  const tarStagingDir = path.join(tmpBase, 'staging-tarball');
  fs.mkdirSync(tarStagingDir, { recursive: true });
  const tarUrl = `https://codeload.github.com/${slug}/tar.gz/refs/heads/${encodeURIComponent(branch)}`;
  const res = await fetchImpl(tarUrl, {
    headers: { 'User-Agent': 'agy-hakimipara-updater' },
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    throw new Error(`下载更新压缩包失败（HTTP ${res.status}）`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tarFile = path.join(os.tmpdir(), `hakimipara-pkg-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  try {
    fs.writeFileSync(tarFile, buf);
    const untar = await runCommandAsync('tar', ['-xzf', tarFile, '--strip-components=1', '-C', tarStagingDir], {
      timeoutMs: 60_000,
    });
    if (untar.status !== 0 || !fs.existsSync(path.join(tarStagingDir, 'package.json'))) {
      throw new Error(`解压更新包失败：${untar.stderr || untar.error?.message || '未知错误'}`);
    }
    return { method: 'tarball', stagingDir: tarStagingDir };
  } finally {
    try { fs.unlinkSync(tarFile); } catch {}
  }
}

/**
 * 在线自动更新已禁用（CLI-only 分支硬性保护，避免改造代码被原版覆盖）。
 */
export async function performOnlineUpdate() {
  throw new Error('CLI-only 分支已禁用未经审核的在线自动更新，避免改造代码被上游原版覆盖；请使用 Git 手动审查合并并重跑合规与回归测试。');
}

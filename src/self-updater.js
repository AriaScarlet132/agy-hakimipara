/**
 * 插件在线检查更新与无损热更新引擎 (src/self-updater.js)
 *
 * 设计特性：
 * 1. 双通道检查更新：优先请求 GitHub Commits API 获取最新 SHA、提交说明与版本号；若遇 API 限流自动回退 `git ls-remote`；
 * 2. 双模式拉取更新：优先 `git clone --depth 1` 快速拉取；若用户机器未装 Git，自动下载 GitHub 官方 tarball 并用系统内置 `tar` 解压；
 * 3. 零数据丢失与防满盘保护：仅更新插件代码目录（~/.gemini/config/plugins/antigravity-qq-cat），绝不触碰用户独立数据目录；
 *    更新前校验磁盘剩余空间 >= 150MB，暂存区通过完整性校验后才覆盖写入，若在存在未提交改动的开发仓库中直跑则主动拦截保护。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { CODE_ROOT } from './runtime-paths.js';

export const DEFAULT_GITHUB_REPO = 'LeisureLake/antigravity-qq-cat';
export const DEFAULT_BRANCH = 'main';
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
  'plugin.json',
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
];

const REQUIRED_VERIFY_FILES = [
  ['src', 'bridge.js'],
  ['src', 'self-updater.js'],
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

/** 获取插件目标安装目录（~/.gemini/config/plugins/antigravity-qq-cat） */
export function getInstalledPluginDir() {
  const pluginsRoot = process.env.ANTIGRAVITY_CONFIG_DIR
    ? path.join(path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR), 'plugins')
    : path.join(os.homedir(), '.gemini', 'config', 'plugins');
  return path.join(pluginsRoot, 'antigravity-qq-cat');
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
    'User-Agent': 'antigravity-qq-cat-updater',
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
        headers: { 'User-Agent': 'antigravity-qq-cat-updater' },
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

  // 通道 2：若 GitHub API 限流/不可达，回退使用 git ls-remote 获取最新 SHA
  if (!commitSha) {
    const r = spawnSync('git', ['ls-remote', `https://github.com/${slug}.git`, `refs/heads/${branch}`], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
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

/** 在线检查是否有可用更新 */
export async function checkPluginUpdate({
  codeRoot = CODE_ROOT,
  repo = '',
  branch = DEFAULT_BRANCH,
  fetchImpl = fetch,
} = {}) {
  const local = getLocalVersionInfo(codeRoot);
  const remote = await fetchRemoteLatestInfo({
    repo: repo || local.repo,
    branch,
    fetchImpl,
  });

  const effectiveRemoteVer = remote.version || local.version;
  const verCmp = compareVersions(effectiveRemoteVer, local.version);
  const localTs = local.commitDate ? Date.parse(local.commitDate) : NaN;
  const remoteTs = remote.commitDate ? Date.parse(remote.commitDate) : NaN;
  const sameSha = Boolean(local.commitSha) && local.commitSha.toLowerCase() === remote.commitSha.toLowerCase();

  let aheadOfRemote = false;
  let hasUpdate = false;
  if (verCmp > 0) {
    hasUpdate = true;
  } else if (verCmp < 0) {
    aheadOfRemote = true;
  } else {
    aheadOfRemote = !sameSha && Number.isFinite(localTs) && Number.isFinite(remoteTs) && localTs > remoteTs;
    hasUpdate = !local.commitSha ? false : (!sameSha && !aheadOfRemote);
  }

  return {
    ok: true,
    hasUpdate,
    versionBump: verCmp > 0,
    aheadOfRemote,
    checkedAt: new Date().toISOString(),
    local,
    remote: {
      ...remote,
      version: effectiveRemoteVer,
      displayVersion: formatDisplayVersion(effectiveRemoteVer),
    },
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
    // 兼容远端尚无 self-updater.js 的早期分支回退校验：至少 bridge.js / console.html 必须非空
    if (segs[1] === 'self-updater.js') continue;
    if (!fs.existsSync(f) || fs.statSync(f).size === 0) {
      throw new Error(`下载的更新包不完整：缺失或空文件 ${segs.join('/')}`);
    }
  }
}

function sameDependencies(oldPkgPath, newPkgPath) {
  try {
    const a = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8'))?.dependencies || {};
    const b = JSON.parse(fs.readFileSync(newPkgPath, 'utf8'))?.dependencies || {};
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

async function downloadSourceToStaging({ slug, branch, stagingDir, fetchImpl = fetch }) {
  // 方式 A：优先使用 git shallow clone（最快且保留精确 commit 信息）
  const gitClone = spawnSync(
    'git',
    ['clone', '--depth', '1', '--branch', branch, `https://github.com/${slug}.git`, stagingDir],
    { encoding: 'utf8', timeout: 90_000, windowsHide: true },
  );
  if (gitClone.status === 0 && fs.existsSync(path.join(stagingDir, 'package.json'))) {
    return { method: 'git-clone' };
  }

  // 方式 B：回退下载 GitHub 官方 tar.gz 并使用系统内置 tar 解压（无需本机安装 Git）
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const tarUrl = `https://codeload.github.com/${slug}/tar.gz/refs/heads/${encodeURIComponent(branch)}`;
  const res = await fetchImpl(tarUrl, {
    headers: { 'User-Agent': 'antigravity-qq-cat-updater' },
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    throw new Error(`下载更新压缩包失败（HTTP ${res.status}）`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tarFile = path.join(os.tmpdir(), `qq-cat-pkg-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  try {
    fs.writeFileSync(tarFile, buf);
    const untar = spawnSync('tar', ['-xzf', tarFile, '--strip-components=1', '-C', stagingDir], {
      encoding: 'utf8',
      timeout: 45_000,
      windowsHide: true,
    });
    if (untar.status !== 0 || !fs.existsSync(path.join(stagingDir, 'package.json'))) {
      throw new Error(`解压更新包失败：${untar.stderr || '未知错误'}`);
    }
    return { method: 'tarball' };
  } finally {
    try { fs.unlinkSync(tarFile); } catch {}
  }
}

/**
 * 执行一键在线无损更新：
 * 拉取最新源码 -> 校验完整性 -> 按需补装新增依赖 -> 覆盖更新已安装插件目录 -> 写入 .install-meta.json
 */
export async function performOnlineUpdate({
  codeRoot = CODE_ROOT,
  targetPluginDir = '',
  repo = '',
  branch = DEFAULT_BRANCH,
  fetchImpl = fetch,
  sourceTarballDir = '', // 仅供离线单元测试注入本地模拟上游目录
} = {}) {
  const dstDir = targetPluginDir ? path.resolve(targetPluginDir) : getInstalledPluginDir();

  // 安全保护：若当前直接在带有 .git 的本地开发仓库运行且目标也是该开发仓库，检查是否有未提交改动
  if (path.resolve(codeRoot) === dstDir && fs.existsSync(path.join(dstDir, '.git'))) {
    const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: dstDir, encoding: 'utf8', windowsHide: true });
    if (dirty.status === 0 && dirty.stdout.trim()) {
      throw new Error('当前处于 Git 开发仓库且存在未提交的本地修改，已拒绝覆盖以保护你的代码');
    }
  }

  assertSufficientDiskSpace(path.dirname(dstDir), 150);

  const localBefore = getLocalVersionInfo(dstDir);
  const slug = resolveRepoSlug(codeRoot, repo || localBefore.repo);
  let remoteInfo = null;

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-online-update-'));
  const stagingDir = path.join(tmpBase, 'staging');

  try {
    let method = 'local-mock';
    if (sourceTarballDir && fs.existsSync(sourceTarballDir)) {
      fs.cpSync(sourceTarballDir, stagingDir, { recursive: true, force: true });
      const pkg = JSON.parse(fs.readFileSync(path.join(stagingDir, 'package.json'), 'utf8'));
      remoteInfo = {
        repo: slug,
        branch,
        version: String(pkg.version || '1.0.0'),
        commitSha: 'ffffffffffffffffffffffffffffffffffffffff',
        shortSha: 'fffffff',
        commitDate: new Date().toISOString(),
        commitMessage: 'offline test update',
      };
    } else {
      remoteInfo = await fetchRemoteLatestInfo({ repo: slug, branch, fetchImpl });
      const dl = await downloadSourceToStaging({ slug, branch, stagingDir, fetchImpl });
      method = dl.method;
      const gitHead = readGitHeadMeta(stagingDir);
      if (gitHead?.commitSha) {
        remoteInfo.commitSha = gitHead.commitSha;
        remoteInfo.shortSha = gitHead.commitSha.slice(0, 7);
        remoteInfo.commitDate = gitHead.commitDate || remoteInfo.commitDate;
        remoteInfo.commitMessage = gitHead.commitMessage || remoteInfo.commitMessage;
      }
    }

    verifyStagingIntegrity(stagingDir);

    fs.mkdirSync(dstDir, { recursive: true });
    const depsUnchanged = fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk'))
      && sameDependencies(path.join(dstDir, 'package.json'), path.join(stagingDir, 'package.json'));

    for (const rel of ITEMS_TO_SYNC) {
      const srcItem = path.join(stagingDir, rel);
      if (!fs.existsSync(srcItem)) continue;
      fs.cpSync(srcItem, path.join(dstDir, rel), {
        recursive: true,
        force: true,
        dereference: true,
        filter: (p) => !p.includes('node_modules') && !p.endsWith('.tmp') && !p.endsWith('.bak'),
      });
    }
    try { fs.rmSync(path.join(dstDir, 'roles', '小鲸鱼.md'), { force: true }); } catch {}

    if (!depsUnchanged) {
      const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund'];
      const npmRes = process.platform === 'win32'
        ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${npmArgs.join(' ')}"`], {
            cwd: dstDir,
            encoding: 'utf8',
            timeout: 180_000,
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        : spawnSync('npm', npmArgs, {
            cwd: dstDir,
            encoding: 'utf8',
            timeout: 180_000,
            windowsHide: true,
          });
      if (npmRes.status !== 0) {
        throw new Error(`安装更新后的 npm 依赖失败：${(npmRes.stderr || npmRes.stdout || '').slice(0, 300)}`);
      }
    }

    let finalVersion = remoteInfo.version || localBefore.version || '1.0.0';
    try {
      const newPkg = JSON.parse(fs.readFileSync(path.join(dstDir, 'package.json'), 'utf8'));
      if (newPkg?.version) finalVersion = String(newPkg.version);
    } catch {}

    const metaPayload = {
      version: finalVersion,
      commitSha: remoteInfo.commitSha,
      commitDate: remoteInfo.commitDate,
      commitMessage: remoteInfo.commitMessage,
      installedAt: new Date().toISOString(),
      repo: slug,
      branch,
      method,
    };
    fs.writeFileSync(path.join(dstDir, INSTALL_META_FILE), `${JSON.stringify(metaPayload, null, 2)}\n`, 'utf8');

    verifyStagingIntegrity(dstDir);

    return {
      ok: true,
      updated: localBefore.commitSha.toLowerCase() !== remoteInfo.commitSha.toLowerCase(),
      method,
      depsReinstalled: !depsUnchanged,
      targetDir: dstDir,
      previous: localBefore,
      current: getLocalVersionInfo(dstDir),
    };
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

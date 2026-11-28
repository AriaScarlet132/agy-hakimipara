#!/usr/bin/env node
/**
 * Antigravity QQ 猫猫插件本地安装器 (scripts/install-local.mjs)
 *
 * 将当前开源插件安装到 ~/.gemini/config/plugins/antigravity-qq-cat（真实目录复制，不使用 NTFS Junction），
 * 并自动安装生产环境依赖，安装后即可直接在 Antigravity 客户端侧边栏打开「QQ 猫猫控制台」！
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

export function installLocalPlugin({ destRoot = '' } = {}) {
  const pluginsDir = destRoot
    ? path.resolve(destRoot)
    : path.join(
        process.env.ANTIGRAVITY_CONFIG_DIR
          ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
          : path.join(os.homedir(), '.gemini', 'config'),
        'plugins',
      );
  const dstDir = path.join(pluginsDir, 'antigravity-qq-cat');

  if (fs.existsSync(dstDir) && fs.lstatSync(dstDir).isSymbolicLink()) {
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
  fs.mkdirSync(dstDir, { recursive: true });

  const itemsToCopy = [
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
    'sidecars',
    'skills',
    'src',
  ];

  for (const rel of itemsToCopy) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(dstDir, rel), {
      recursive: true,
      force: true,
      dereference: true,
      filter: (p) => !p.includes('node_modules') && !p.endsWith('.tmp') && !p.endsWith('.bak'),
    });
  }

  // 若本地仓库已装好 node_modules，直接快速同步纯 JS 依赖；否则在目标目录执行 npm install --omit=dev
  const srcNodeModules = path.join(repoRoot, 'node_modules');
  const dstNodeModules = path.join(dstDir, 'node_modules');
  if (fs.existsSync(path.join(srcNodeModules, '@modelcontextprotocol', 'sdk'))) {
    fs.cpSync(srcNodeModules, dstNodeModules, {
      recursive: true,
      force: true,
      dereference: true,
    });
  } else {
    execSync('npm install --omit=dev --no-audit --no-fund', {
      cwd: dstDir,
      stdio: 'inherit',
    });
  }

  // 更新已安装 sidecar.json 的轻微缩进/换行以触发客户端 sidecar_manager 热重载并同步更新 Electron 代理端口（切勿直接强杀 Sidecar PID，否则会导致 Electron 代理仍指向旧随机端口报 ERR_CONNECTION_REFUSED）
  const installedSidecarJson = path.join(dstDir, 'sidecars', 'cat_studio', 'sidecar.json');
  if (fs.existsSync(installedSidecarJson)) {
    try {
      const scObj = JSON.parse(fs.readFileSync(installedSidecarJson, 'utf8'));
      scObj.description = `Antigravity QQ 猫猫常驻桥接服务与客户端内嵌管理面板（已同步于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）。`;
      fs.writeFileSync(installedSidecarJson, `${JSON.stringify(scObj, null, 2)}\n`, 'utf8');
    } catch {}
  }

  return { dstDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { dstDir } = installLocalPlugin();
  console.log(`[install] ✅ 已成功将 Antigravity QQ 猫猫插件安装至: ${dstDir}`);
  console.log(`  客户端面板入口: [QQ 猫猫控制台](sidecar://antigravity-qq-cat/cat_studio/)`);
  console.log(`  插件管理页入口: [QQ 猫猫](customization://antigravity-qq-cat)`);
  console.log(`  独立数据目录  : ${path.join(os.homedir(), '.gemini', 'antigravity-qq-cat')}`);
}

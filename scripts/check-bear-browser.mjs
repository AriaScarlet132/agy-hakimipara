import path from 'node:path';
import { resolveDataDir } from '../src/runtime-paths.js';
import { readBearJson } from '../src/bear-tools-state.js';
import { checkBrowser } from '../src/browser-runtime.js';

try {
  const config = readBearJson(path.join(resolveDataDir(), 'config.json'), {});
  const result = await checkBrowser(config.bearBrowser);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ready) process.exitCode = 1;
} catch {
  console.error('浏览器配置不可用，请核对数据目录和 config.json。');
  process.exitCode = 1;
}

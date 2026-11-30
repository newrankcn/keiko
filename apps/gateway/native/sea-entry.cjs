'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');

// 打包时替换固定版本；SEA 内只加载启动入口，业务代码保持原有 ESM 文件布局。
const expectedVersion = '__KEIKO_VERSION__';
const root = process.platform === 'darwin'
  ? path.resolve(path.dirname(process.execPath), '../../..') : path.dirname(process.execPath);
const app = process.platform === 'darwin' ? path.join(root, 'keiko.app/Contents/Resources/app') : path.join(root, 'app');

(async () => {
  const diskRequire = createRequire(path.join(app, 'package.json'));
  const { readManifest } = diskRequire('./native/manifest.cjs');
  const manifest = readManifest(root, { version: expectedVersion, verifyFiles: false });
  if (process.versions.node !== manifest.nodeVersion ||
    JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version !== expectedVersion) {
    throw new Error('Native runtime or application version does not match');
  }
  // 内部模式在 CLI、Gateway 和搜索服务装配前分流，只保留 fork 创建的专用 IPC。
  if (process.argv[2] === '--keiko-extension-host') {
    const { runExtensionHost } = await import(pathToFileURL(path.join(app, 'dist/extension-host.js')).href);
    runExtensionHost(process.argv[3] || '');
    return;
  }
  // 在加载业务代码前固定宿主搜索二进制；grep/find 由 Keiko 调用，不依赖 Pi 的工具下载。
  const ripgrep = path.join(app, 'native-tools/ripgrep', process.platform === 'win32' ? 'rg.exe' : 'rg');
  if (!fs.lstatSync(ripgrep).isFile() || fs.lstatSync(ripgrep).isSymbolicLink()) {
    throw new Error(`Bundled ripgrep is invalid: ${ripgrep}`);
  }
  fs.accessSync(ripgrep, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
  process.env.KEIKO_RG_PATH = ripgrep;
  if (process.platform !== 'win32') process.title = 'keiko';
  const { runGatewayCli } = await import(pathToFileURL(path.join(app, 'dist/cli.js')).href);
  process.exitCode = await runGatewayCli(process.argv.slice(2));
})().catch((error) => {
  console.error(`Keiko: ${error.message}`);
  process.exitCode = 1;
});

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 启动入口默认校验宿主，跨平台打包可显式指定目标；不加载业务代码，也不执行安装副作用。 */
function readManifest(root, { version, verifyFiles = true, platform = process.platform, arch = process.arch } = {}) {
  const manifestFile = path.join(root, 'native-manifest.json');
  if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink() ||
    !fs.lstatSync(manifestFile).isFile() || fs.lstatSync(manifestFile).isSymbolicLink()) {
    throw new Error('Native artifact must contain a regular manifest');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.managedBy !== 'keiko-native-artifact-v1' ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(manifest.version) ||
    (version && manifest.version !== version) || manifest.nodeVersion !== '24.21.0' ||
    !['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch) ||
    manifest.platform !== platform || manifest.arch !== arch ||
    !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('Native artifact platform, architecture or version does not match');
  }
  if (platform === 'linux' && process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) {
    throw new Error('Native Keiko requires glibc Linux');
  }
  const executable = platform === 'darwin' ? 'keiko.app/Contents/MacOS/keiko'
    : platform === 'win32' ? 'keiko.exe' : 'keiko';
  const appRoot = platform === 'darwin' ? 'keiko.app/Contents/Resources/app' : 'app';
  if (manifest.executable !== executable || manifest.appRoot !== appRoot ||
    (platform === 'darwin' && (manifest.macosApp !== 'keiko.app' ||
      manifest.macosRegisterExecutable !== 'keiko.app/Contents/Helpers/keiko-register')) ||
    (platform === 'win32' ? manifest.windowsServiceExecutable !== 'keiko-service.exe'
      : manifest.windowsServiceExecutable !== undefined)) {
    throw new Error('Native artifact entry paths are invalid');
  }
  const names = new Set();
  // 必需资源查询与重复路径检查共用目标平台的大小写规则。
  const nameKey = (value) => platform === 'linux' ? value : value.toLowerCase();
  const digest = crypto.createHash('sha256');
  for (const file of [...manifest.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    safeRelative(file.path);
    const key = nameKey(file.path);
    if (names.has(key) || !/^[a-f0-9]{64}$/.test(file.sha256) || ![0o644, 0o755].includes(file.mode)) {
      throw new Error('Native artifact file list is invalid');
    }
    names.add(key);
    digest.update(`${file.path}\0${file.mode}\0${file.sha256}\n`);
    if (verifyFiles) {
      const parts = file.path.split('/');
      for (let index = 1; index <= parts.length; index++) {
        const stat = fs.lstatSync(path.join(root, ...parts.slice(0, index)));
        if (stat.isSymbolicLink() || (index === parts.length ? !stat.isFile() : !stat.isDirectory())) {
          throw new Error(`Native artifact contains an invalid path: ${file.path}`);
        }
      }
      if (crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file.path))).digest('hex') !== file.sha256) {
        throw new Error(`Native artifact checksum mismatch: ${file.path}`);
      }
    }
  }
  if (digest.digest('hex') !== manifest.digest || !manifest.files.some((file) => file.path === executable) ||
    !manifest.files.some((file) => file.path === `${appRoot}/dist/cli.js`) ||
    (manifest.windowsServiceExecutable && !manifest.files.some((file) => file.path === manifest.windowsServiceExecutable))) {
    throw new Error('Native artifact manifest checksum or entry is invalid');
  }
  // 迁移链是运行资源，所有原生产物必须包含三个角色的基线与 journal。
  for (const role of ['global', 'agent', 'telemetry']) {
    for (const resource of ['0000_baseline.sql', 'meta/_journal.json']) {
      if (!names.has(nameKey(`${appRoot}/drizzle/${role}/${resource}`))) throw new Error(`Native artifact is missing ${role} migration resource: ${resource}`);
    }
  }
  if (verifyFiles) {
    const actual = listFiles(root).filter((file) => file !== 'native-manifest.json');
    const expected = new Set(manifest.files.map((file) => file.path));
    if (actual.length !== expected.size || actual.some((file) => !expected.has(file))) {
      throw new Error('Native artifact contains unmanaged files');
    }
  } else {
    // 快速启动仍检查入口路径，完整内容验证在打包和服务安装时执行。
    for (const relative of [executable, `${appRoot}/dist/cli.js`,
      ...(manifest.windowsServiceExecutable ? [manifest.windowsServiceExecutable] : [])]) {
      const parts = relative.split('/');
      for (let index = 1; index <= parts.length; index++) {
        const stat = fs.lstatSync(path.join(root, ...parts.slice(0, index)));
        if (stat.isSymbolicLink() || (index === parts.length ? !stat.isFile() : !stat.isDirectory())) {
          throw new Error(`Native entry is invalid: ${relative}`);
        }
      }
    }
  }
  return manifest;
}

function safeRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || /[\u0000-\u001f\u007f:]/.test(value) ||
    value.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('Unsafe native resource path');
}

function listFiles(root, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(path.join(root, entry.name), name));
    else if (entry.isFile() && !entry.isSymbolicLink()) files.push(name);
    else throw new Error(`Native artifact contains a special file: ${name}`);
  }
  return files;
}

module.exports = { readManifest, listFiles };

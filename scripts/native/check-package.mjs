import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readPayloadArchive } from './payload-archive.mjs';
import { checkRipgrepManifest } from './ripgrep.mjs';
import { legacyNativePackages } from '../release/common.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 只读检查一个平台的发布资源；缺失、版本不匹配或摘要错误时拒绝打包，不隐式生成产物。 */
function checkPackage(packageRoot, version) {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  if (manifest.version !== version) throw new Error(`平台包版本 ${manifest.version} 与 keiko ${version} 不一致`);
  // 开发清单不声明宿主限制；pnpm 在发布时将 publishConfig 平台字段写回顶层。
  const os = manifest.publishConfig?.os ?? manifest.os;
  const cpu = manifest.publishConfig?.cpu ?? manifest.cpu;
  const libc = manifest.publishConfig?.libc ?? manifest.libc;
  const artifact = path.join(packageRoot, 'artifact');
  const missing = ['distribution.json', 'payload.tar.gz'].filter((file) => !fs.existsSync(path.join(artifact, file)));
  if (missing.length) throw new Error(`缺少原生产物：${missing.map((file) => path.join(artifact, file)).join(', ')}`);
  const distribution = JSON.parse(fs.readFileSync(path.join(artifact, 'distribution.json'), 'utf8'));
  if (distribution.version !== manifest.version) {
    throw new Error(`产物版本 ${distribution.version} 与平台包 ${manifest.version} 不一致，需要重新打包`);
  }
  if (!Array.isArray(os) || !os.includes(distribution.platform) ||
    !Array.isArray(cpu) || !cpu.includes(distribution.arch) ||
    (distribution.platform === 'linux' && (!Array.isArray(libc) || libc.length !== 1 || libc[0] !== 'glibc')) ||
    !/^[a-f0-9]{64}$/.test(distribution.digest) ||
    crypto.createHash('sha256').update(fs.readFileSync(path.join(artifact, 'payload.tar.gz'))).digest('hex') !== distribution.archiveSha256) {
    throw new Error('原生产物的平台、架构或归档摘要与包清单不一致');
  }
  const payload = readPayloadArchive(path.join(artifact, 'payload.tar.gz'));
  checkRipgrepManifest(payload);
  if (payload.version !== distribution.version || payload.platform !== distribution.platform ||
    payload.arch !== distribution.arch || payload.digest !== distribution.digest) {
    throw new Error('归档内原生产物清单与分发元数据不一致');
  }
}

/** prepack 检查当前包；--current 检查宿主，--all 读取完整构建清单的六个平台，不依赖 npm 开发包声明。 */
function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && !['--all', '--current'].includes(args[0]))) {
    throw new Error('Usage: node scripts/native/check-package.mjs [--all | --current]');
  }
  const gateway = JSON.parse(fs.readFileSync(path.join(repo, 'apps/gateway/package.json'), 'utf8'));
  const roots = args[0] === '--all'
    ? legacyNativePackages.map((pkg) => path.join(repo, pkg.directory))
    : args[0] === '--current'
      ? [path.join(repo, 'native', `${process.platform}-${process.arch}`)]
      : [process.cwd()];
  const failures = [];
  const passed = [];
  for (const root of roots) {
    try { checkPackage(root, gateway.version); passed.push(path.basename(root)); }
    catch (error) { failures.push(`[${path.basename(root)}] ${error.message}`); }
  }
  console.log(`原生产物检查：${passed.length}/${roots.length} 个目标通过${passed.length ? `（${passed.join(', ')}）` : ''}，版本 ${gateway.version}`);
  if (failures.length) {
    const scopeHint = args[0] === '--all'
      ? '\n这是六平台发布检查。本机打包后可执行 pnpm native:check:current 检查当前目标；完整发布需补齐全部目标。'
      : '';
    throw new Error(`${failures.join('\n')}${scopeHint}\npnpm build 按代码版本生成业务归档，pnpm build:source 只编译工作区源码。旧原生产物可执行 pnpm native:pack:all 生成六个平台，` +
      '或用 pnpm native:pack --target <platform-arch> 准备指定目标。已有旧输出时加 --force；所有 artifact 目录需位于对应 native 包内再发布。');
  }
  console.log(`原生产物检查通过：${roots.length} 个平台包，版本 ${gateway.version}`);
}

try { main(); }
catch (error) { console.error(`native:check: ${error.message}`); process.exitCode = 1; }

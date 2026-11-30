import fs from 'node:fs';
import path from 'node:path';
import { repo, packages, readJson, releaseTag, main } from './common.mjs';

const usage = '用法：pnpm version:set <完整版本> | pnpm version:sync；版本须为完整 SemVer，如 0.2.9 或 0.2.9-alpha.1';

/**
 * 校验并写入指定 package.json 的 version 字段，保留既有字段顺序与 2 空格缩进格式。
 * @param {string} file 清单文件绝对路径
 * @param {string} version 已通过完整 SemVer 校验的目标版本
 * @returns {boolean} 版本号是否发生实际变更
 */
function writeManifestVersion(file, version) {
  const manifest = readJson(file);
  if (manifest.version === version) return false;
  const updated = 'version' in manifest
    ? { ...manifest, version }
    : { name: manifest.name, version, ...manifest };
  fs.writeFileSync(file, JSON.stringify(updated, null, 2) + '\n');
  return true;
}

/** 写入前预检六个业务包的名称与公开属性，避免写到一半因清单异常中断。 */
function assertBusinessPackageManifests() {
  for (const pkg of packages) {
    const file = path.join(repo, pkg.directory, 'package.json');
    const manifest = readJson(file);
    if (manifest.name !== pkg.name || manifest.private) {
      throw new Error(`发布包清单属性不匹配：${pkg.name}（${pkg.directory}/package.json），请先确认包名称及公开属性`);
    }
  }
}

/** 同步根目录 package.json 与六个业务包版本；不修改锁文件、构建记录或 Git 状态。 */
async function syncVersion() {
  const [command, argument, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || (command !== 'set' && command !== 'sync')) throw new Error(usage);
  if (command === 'set' && !argument) throw new Error(usage);
  if (command === 'sync' && argument) throw new Error(usage);

  const rootFile = path.join(repo, 'package.json');
  const version = command === 'set' ? argument : readJson(rootFile).version;
  const tag = releaseTag(version);
  assertBusinessPackageManifests();

  const targets = [
    ...(command === 'set' ? [{ label: 'package.json', file: rootFile }] : []),
    ...packages.map((pkg) => ({ label: `${pkg.directory}/package.json`, file: path.join(repo, pkg.directory, 'package.json') })),
  ];
  const updated = [];
  for (const target of targets) {
    if (writeManifestVersion(target.file, version)) updated.push(target.label);
  }
  console.log(`发布版本 ${version}（渠道 ${tag}）：已更新 ${updated.length} 个清单，共核对 ${targets.length} 个清单。`);
  if (updated.length > 0) {
    for (const label of updated) console.log(`  - ${label}`);
  }
}

await main('version', syncVersion);

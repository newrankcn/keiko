import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { packages, readJson, run, runPnpm } from './common.mjs';

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const jsonBytes = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

/** 从原始锁定图导出生产闭包；不解析浮动范围，完整保留 peer 身份和全部目标的 optional 条件。 */
export function createDependencySnapshot(source, version, sourceSha256, registry, archives) {
  const lockBytes = fs.readFileSync(path.join(source, 'pnpm-lock.yaml'));
  const lock = YAML.parse(lockBytes.toString());
  if (String(lock.lockfileVersion) !== '9.0' || !lock.importers || !lock.packages || !lock.snapshots) {
    throw new Error('生产快照只接受 pnpm 9.0 锁文件格式');
  }
  const byDirectory = new Map(packages.map((pkg) => [pkg.directory, pkg]));
  const nodes = {};
  const importers = {};
  const selectedSnapshots = {};
  const selectedPackages = {};
  function reference(name, ref, parent) {
    if (typeof ref !== 'string') throw new Error(`无效锁定依赖：${name}`);
    if (ref.startsWith('link:')) {
      const directory = path.posix.normalize(path.posix.join(parent, ref.slice(5)));
      const pkg = byDirectory.get(directory);
      if (!pkg || pkg.name !== name) throw new Error(`生产依赖引用未发布的 workspace：${name}`);
      return visitWorkspace(pkg);
    }
    const id = `${name}@${ref}`;
    if (nodes[id]) return id;
    const base = `${name}@${ref.split('(')[0]}`;
    const metadata = lock.packages[base];
    const snapshot = lock.snapshots[id];
    if (!metadata?.resolution?.integrity || !snapshot) throw new Error(`生产依赖缺少锁定身份或完整性摘要：${id}`);
    if (metadata.resolution.tarball) assertPublicSource(metadata.resolution.tarball);
    const node = nodes[id] = { name, version: ref.split('(')[0], resolution: metadata.resolution,
      dependencies: {}, optionalDependencies: {} };
    for (const key of ['peerDependencies', 'peerDependenciesMeta', 'bundledDependencies', 'os', 'cpu', 'libc']) {
      if (metadata[key] !== undefined) node[key] = metadata[key];
    }
    selectedSnapshots[id] = snapshot;
    selectedPackages[base] = metadata;
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [dependency, selected] of Object.entries(snapshot[group] ?? {})) {
        node[group][dependency] = reference(dependency, selected, parent);
      }
    }
    return id;
  }
  function visitWorkspace(pkg) {
    const id = `workspace:${pkg.name}`;
    if (nodes[id]) return id;
    const importer = lock.importers[pkg.directory];
    if (!importer) throw new Error(`锁文件缺少 workspace：${pkg.name}`);
    const node = nodes[id] = { name: pkg.name, version, resolution: { workspace: pkg.directory },
      dependencies: {}, optionalDependencies: {} };
    importers[pkg.directory] = {};
    for (const group of ['dependencies', 'optionalDependencies']) {
      if (importer[group]) importers[pkg.directory][group] = importer[group];
      for (const [dependency, selection] of Object.entries(importer[group] ?? {})) {
        node[group][dependency] = reference(dependency, selection.version, pkg.directory);
      }
    }
    return id;
  }
  const root = visitWorkspace(packages.find((pkg) => pkg.name === 'keiko'));
  if (packages.some((pkg) => !nodes[`workspace:${pkg.name}`])) throw new Error('六个业务包未全部进入 Gateway 生产闭包');
  const ordered = (value) => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')));
  return {
    snapshot: { schemaVersion: 1, serviceVersion: version, sourceSha256, lockfileSha256: sha256(lockBytes), registry, root,
      businessPackages: archives.map(({ name, sha256 }) => ({ name, sha256 })), packages: ordered(nodes) },
    lock: { ...lock, importers: ordered(importers), packages: ordered(selectedPackages), snapshots: ordered(selectedSnapshots) },
  };
}

/** 将已核验的业务归档还原为私有冻结输入；仓库仅维护原锁文件，派生输入不进入 OSS。 */
export async function writeProductionInput(directory, archiveDirectory, graph, registry) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), jsonBytes({ name: 'keiko-production-input', private: true, packageManager: 'pnpm@11.10.0' }));
  fs.writeFileSync(path.join(directory, '.npmrc'), `registry=${registry}\n`);
  // 冻结安装要求工作区覆盖规则与派生锁文件一致，即使被覆盖的依赖只用于构建。
  const { overrides } = graph.lock;
  fs.writeFileSync(path.join(directory, 'pnpm-workspace.yaml'), YAML.stringify({ packages: packages.map((pkg) => pkg.directory),
    supportedArchitectures: { os: ['darwin', 'linux', 'win32'], cpu: ['x64', 'arm64'], libc: ['glibc'] },
    optimisticRepeatInstall: false, allowBuilds: { '*': false }, ...(overrides ? { overrides } : {}) }));
  fs.writeFileSync(path.join(directory, 'pnpm-lock.yaml'), YAML.stringify({ ...graph.lock, importers: { '.': {}, ...graph.lock.importers } }));
  for (const pkg of packages) {
    const destination = path.join(directory, pkg.directory);
    fs.mkdirSync(destination, { recursive: true });
    const archive = graph.snapshot.businessPackages.find((entry) => entry.name === pkg.name);
    const filename = `${pkg.name.replace('@', '').replace('/', '-')}-${graph.snapshot.serviceVersion}.tgz`;
    const file = path.join(archiveDirectory, filename);
    if (sha256(fs.readFileSync(file)) !== archive.sha256) throw new Error(`生产输入的业务包摘要不符：${pkg.name}`);
    await run('tar', ['-xf', file, '--strip-components=1', '-C', destination]);
    const manifestFile = path.join(destination, 'package.json');
    const manifest = readJson(manifestFile);
    delete manifest.devDependencies;
    delete manifest.scripts;
    // 仅私有装配输入恢复 workspace 关联；公开归档仍保留精确的业务依赖版本。
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, selection] of Object.entries(graph.lock.importers[pkg.directory][group] ?? {})) {
        manifest[group][name] = selection.specifier;
      }
    }
    fs.writeFileSync(manifestFile, jsonBytes(manifest));
  }
  fs.writeFileSync(path.join(directory, 'dependency-snapshot.json'), jsonBytes(graph.snapshot));
}

/** 构建端用标准 pnpm 冻结安装完整生产闭包；禁止生命周期脚本和宿主缓存生成目标二进制。 */
export async function installProductionInput(directory) {
  const before = fs.readFileSync(path.join(directory, 'pnpm-lock.yaml'));
  await runPnpm(['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile',
    '--optimistic-repeat-install=false', '--package-import-method=copy'], { cwd: directory,
    env: { CI: 'true', npm_config_side_effects_cache: 'false' } });
  if (!before.equals(fs.readFileSync(path.join(directory, 'pnpm-lock.yaml')))) throw new Error('生产装配改写了冻结锁文件');
  // 最终包清单恢复标准版本声明，不携带仅在构建端有效的 workspace specifier。
  const snapshot = readJson(path.join(directory, 'dependency-snapshot.json'));
  for (const pkg of packages) {
    const file = path.join(directory, pkg.directory, 'package.json');
    const manifest = readJson(file);
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, id] of Object.entries(snapshot.packages[`workspace:${pkg.name}`][group])) {
        if (id.startsWith('workspace:')) manifest[group][name] = snapshot.serviceVersion;
      }
    }
    fs.writeFileSync(file, jsonBytes(manifest));
  }
  return snapshot;
}

/** 只保存无认证的上游身份，避免派生快照泄露 registry 凭据。 */
function assertPublicSource(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('锁定依赖来源必须是不含凭据的 HTTP(S) URL');
  }
}

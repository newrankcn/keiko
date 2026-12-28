import fs from 'node:fs';
import path from 'node:path';

/** 只读解析目标生产依赖；缺少必需平台资源或 dist 时抛错，返回的 copyTo 才实际复制普通 node_modules。 */
export function planProductionTree(gatewayRoot, { platform, arch, dependencySnapshot }) {
  const target = `${platform}-${arch}`;
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    throw new Error(`Unsupported production tree target: ${target}`);
  }
  const graph = new Map();
  const primary = new Map();

  function visit(source, identity) {
    source = fs.realpathSync(source);
    if (graph.has(source)) {
      const existing = graph.get(source);
      if (dependencySnapshot && existing.identity !== identity) throw new Error(`生产依赖的 peer 身份发生合并：${identity}`);
      return existing;
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const locked = dependencySnapshot?.packages[identity];
    if (dependencySnapshot && (!locked || locked.name !== manifest.name || locked.version !== manifest.version)) {
      throw new Error(`实际生产依赖与冻结快照不符：${identity}`);
    }
    if ((manifest.name === 'keiko' || manifest.name.startsWith('@keiko/')) && !fs.existsSync(path.join(source, 'dist'))) {
      throw new Error(`Build is missing for ${manifest.name}; run pnpm build:source before native:pack`);
    }
    if (manifest.name === 'better-sqlite3' && !fs.existsSync(path.join(source, 'prebuilds', `${target}.node`))) {
      throw new Error(`SQLite prebuild is missing for ${target}`);
    }
    if (manifest.name === '@earendil-works/pi-tui') {
      const filename = `${platform}-platform${platform === 'linux' ? '-x11' : ''}.node`;
      if (!fs.existsSync(path.join(source, 'native', platform, 'prebuilds', target, filename))) {
        throw new Error(`Pi TUI native helper is missing for ${target}: ${filename}`);
      }
    }
    const node = { source, identity, manifest, edges: new Map() };
    graph.set(source, node);
    if (!primary.has(manifest.name) && source !== fs.realpathSync(gatewayRoot)) primary.set(manifest.name, node);
    const optional = manifest.optionalDependencies ?? {};
    const bundleList = manifest.bundleDependencies ?? manifest.bundledDependencies ?? [];
    const bundled = new Set(bundleList === true ? Object.keys(manifest.dependencies ?? {}) : bundleList || []);
    const dependencies = locked ? { ...locked.dependencies, ...locked.optionalDependencies }
      : { ...manifest.dependencies, ...manifest.peerDependencies, ...optional };
    for (const name of Object.keys(dependencies).sort()) {
      // npm 自带其包工具依赖，完整复制原包的 node_modules，避免重新解析另一版工具链。
      if (bundled.has(name)) continue;
      if (name.startsWith('@keiko/native-')) continue;
      // esbuild 依赖按平台分包；目标二进制虽声明 optional，打包时仍是必需资源。
      const esbuildBinary = manifest.name === 'esbuild' && name === `@esbuild/${target}`;
      if (manifest.name === 'esbuild' && name.startsWith('@esbuild/') && !esbuildBinary) continue;
      const expected = locked && dependencySnapshot.packages[dependencies[name]];
      if (locked && !expected) throw new Error(`冻结快照的依赖边不存在：${identity} -> ${name}`);
      if (expected && !matchesTarget(expected, platform, arch)) {
        if (name in locked.optionalDependencies && !esbuildBinary) continue;
        throw new Error(`冻结快照的必需依赖不支持目标：${name}`);
      }
      const resolved = findDependency(source, name);
      if (!resolved) {
        if (esbuildBinary) {
          throw new Error(`Required ${name}@${dependencies[name]} is missing; run pnpm install --frozen-lockfile --optimistic-repeat-install=false to refresh platform dependencies`);
        }
        if (!locked && (name in optional || manifest.peerDependenciesMeta?.[name]?.optional)) continue;
        throw new Error(`Production dependency is missing: ${manifest.name} -> ${name}`);
      }
      const dependency = JSON.parse(fs.readFileSync(path.join(resolved, 'package.json'), 'utf8'));
      if (!matchesTarget(dependency, platform, arch)) {
        if (esbuildBinary) throw new Error(`esbuild binary does not support ${target}: ${name}`);
        if (name in optional) continue;
        throw new Error(`Production dependency does not support this target: ${name}`);
      }
      node.edges.set(name, visit(resolved, locked ? dependencies[name] : undefined));
    }
    if (manifest.name === 'esbuild') {
      const binary = node.edges.get(`@esbuild/${target}`);
      if (!binary || binary.manifest.version !== manifest.version ||
        !fs.existsSync(path.join(binary.source, platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'))) {
        throw new Error(`esbuild ${manifest.version} binary is missing or incompatible for ${target}`);
      }
    }
    return node;
  }

  const root = visit(gatewayRoot, dependencySnapshot?.root);
  if (!fs.existsSync(path.join(root.source, 'dist/cli.js'))) throw new Error('Gateway build is missing; run pnpm build:source first');
  if (!fs.existsSync(path.join(root.source, 'dist/update-worker.mjs'))) throw new Error('Gateway update-worker build is missing; run pnpm build:source first');
  if (!fs.existsSync(path.join(root.source, 'dist/web/index.html'))) throw new Error('Gateway Web UI build is missing; run pnpm build:source before native:pack');
  if (!fs.existsSync(path.join(root.source, 'skills/keiko-guide/SKILL.md'))) throw new Error('Gateway builtin keiko-guide is missing');
  for (const role of ['global', 'agent', 'telemetry']) {
    for (const resource of ['0000_baseline.sql', 'meta/_journal.json']) {
      if (!fs.existsSync(path.join(root.source, 'drizzle', role, resource))) throw new Error(`Gateway ${role} migration resource is missing: ${resource}`);
    }
  }
  const top = new Map([...primary, ...root.edges]);
  function emit(node, directory, scopes) {
    copyPackage(node, directory, false, platform, arch);
    const local = new Map();
    for (const [name, dependency] of node.edges) {
      const accessible = scopes.map((scope) => scope.get(name)).find(Boolean);
      if (accessible?.source !== dependency.source) local.set(name, dependency);
    }
    for (const [name, dependency] of local) {
      emit(dependency, path.join(directory, 'node_modules', name), [local, ...scopes]);
    }
  }
  // 所有根依赖已提升；确认入口所需的解析映射没有别名冲突。
  for (const [name, node] of root.edges) {
    if (top.get(name)?.source !== node.source) {
      throw new Error(`Cannot flatten a root dependency alias: ${name}`);
    }
  }
  return {
    packageCount: graph.size,
    copyTo(destination) {
      copyPackage(root, destination, true, platform, arch);
      for (const [name, node] of top) emit(node, path.join(destination, 'node_modules', name), [top]);
    },
    /**
     * 仅将指定外部根包及其传递运行时依赖闭包复制到 destination/node_modules/。
     * 供完整服务包在 esbuild 打包纯 JS 依赖后保留原生二进制、WASM 与 npm 工具链，
     * 同时仍复用完整依赖图校验与平台/架构裁剪逻辑。
     */
    copyExternalsTo(destination, externalNames) {
      const wanted = new Set(externalNames);
      const retained = new Set();
      const collect = (node) => {
        if (retained.has(node.source)) return;
        retained.add(node.source);
        for (const dependency of node.edges.values()) collect(dependency);
      };
      for (const node of graph.values()) {
        if (wanted.has(node.manifest.name)) collect(node);
      }
      const retainedTop = new Map();
      for (const [name, node] of top) {
        if (retained.has(node.source)) retainedTop.set(name, node);
      }
      for (const node of graph.values()) {
        if (wanted.has(node.manifest.name) && !retainedTop.has(node.manifest.name)) {
          retainedTop.set(node.manifest.name, node);
        }
      }
      fs.mkdirSync(path.join(destination, 'node_modules'), { recursive: true });
      for (const [name, node] of retainedTop) {
        emit(node, path.join(destination, 'node_modules', name), [retainedTop]);
      }
    },
    identities: [...new Set([...graph.values()].map((node) => node.identity).filter(Boolean))].sort(),
  };
}

function findDependency(directory, name) {
  for (let current = directory; ; current = path.dirname(current)) {
    const candidate = path.join(current, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (path.dirname(current) === current) return undefined;
  }
}

// 仅列出已核对入口及资源读取方式的版本。升级第三方包后先复审，未知版本保留原文件。
const developmentDirectories = new Map([
  ['fastify@5.12.3', ['docs', 'examples', 'test', 'test-d']],
  ['pino@10.3.1', ['benchmarks', 'docs', 'examples', 'test', 'test-d']],
  ['fast-json-stringify@7.0.1', ['benchmark', 'examples', 'test']],
  ['find-my-way@9.9.0', ['benchmark', 'test']],
  ['avvio@9.3.0', ['examples', 'test']],
  ['thread-stream@4.2.0', ['test']],
  ['@fastify/ajv-compiler@4.0.6', ['benchmark', 'test']],
  ['@fastify/merge-json-schemas@0.2.1', ['test']],
  ['light-my-request@6.6.0', ['benchmark', 'test']],
  ['pino-abstract-transport@3.0.0', ['test']],
  ['sonic-boom@4.2.1', ['test']],
  ['fast-uri@3.1.7', ['benchmark', 'test']],
  ['undici@8.12.3', ['docs']],
]);
const licenseResource = /^(?:license|licence|notice|copying|unlicense|third[-_ ]?party)/i;
const typescriptDevelopmentFiles = new Set([
  'lib/_tsc.js', 'lib/_tsserver.js', 'lib/_typingsInstaller.js',
  'lib/tsc.js', 'lib/tsserver.js', 'lib/tsserverlibrary.js',
  'lib/watchGuard.js', 'lib/cancellationToken.js',
]);

/** 受管安装仅依赖 TypeScript 解析 API。npm 的 docs 和 man 仍由 help 及 help-search 读取。 */
function isDevelopmentResource(packageId, relative) {
  const [first] = relative.split('/');
  if (licenseResource.test(path.posix.basename(relative))) return false;
  if (packageId === 'typescript@5.9.3') {
    return first === 'bin' || typescriptDevelopmentFiles.has(relative) || /^lib\/[^/]+\/diagnosticMessages\.generated\.json$/.test(relative);
  }
  if (packageId === '@anthropic-ai/sdk@0.129.0') return /^src\/.+\.[cm]?ts$/.test(relative);
  return developmentDirectories.get(packageId)?.includes(first) ?? false;
}

/** 裁剪目标运行树的开发文件，保留许可、运行资源与所有动态入口需要的源码。 */
function copyPackage(node, destination, gateway, platform, arch) {
  fs.mkdirSync(destination, { recursive: true });
  const bundleList = node.manifest.bundleDependencies ?? node.manifest.bundledDependencies ?? [];
  const hasBundle = bundleList === true || Array.isArray(bundleList) && bundleList.length > 0;
  const isInternal = gateway || node.manifest.name.startsWith('@keiko/');
  const isPiCodingAgent = node.manifest.name === '@earendil-works/pi-coding-agent';
  const packageId = node.manifest.name + '@' + node.manifest.version;
  for (const entry of fs.readdirSync(node.source)) {
    if (['.git', '.DS_Store'].includes(entry) || entry === 'node_modules' &&
      !hasBundle) continue;
    if (isInternal) {
      if (!['dist', 'native', 'package.json'].includes(entry) && !(gateway && ['skills', 'drizzle'].includes(entry)) &&
        !/^(license|licence|notice|copying|readme)/i.test(entry)) continue;
      if (!gateway && entry === 'native') continue;
    }
    if (node.manifest.name === 'better-sqlite3' &&
      !['lib', 'prebuilds', 'package.json'].includes(entry) && !/^(license|licence|notice|copying)/i.test(entry)) continue;
    fs.cpSync(path.join(node.source, entry), path.join(destination, entry), {
      recursive: true, dereference: true,
      filter: (source) => {
        if (path.basename(source) === 'node_modules' && !hasBundle || path.basename(source) === '.git') return false;
        const sourceStat = fs.lstatSync(source);
        if (sourceStat.isSymbolicLink()) {
          const relative = path.relative(node.source, fs.realpathSync(source));
          if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Package resource escapes its root: ${source}`);
        }
        const relative = path.relative(node.source, source).split(path.sep).join('/');
        // 原生安装树只用于运行；不影响独立 npm 开发包的类型声明，也不删除可由 jiti 加载的 TS 源码。
        if (/\.d\.[cm]?ts$/i.test(relative)) return false;
        if (/\.(?:[cm]?js|d\.[cm]?ts)\.map$/i.test(relative)) return false;
        // 仍走访被裁剪的目录以保留其中单独分发的许可文件。空目录不会写入发行归档。
        if (!sourceStat.isDirectory() && isDevelopmentResource(packageId, relative)) return false;
        if (isPiCodingAgent &&
          // Keiko 使用 dist/index.js SDK；独立 Pi CLI/RPC 的 bundle 不在宿主运行入口中。
          ['docs/images', 'dist/bundle'].some((directory) => relative === directory || relative.startsWith(`${directory}/`))) return false;
        if (node.manifest.name === 'better-sqlite3') {
          if (relative.startsWith('prebuilds/')) return relative === `prebuilds/${platform}-${arch}.node`;
        }
        if (node.manifest.name === '@earendil-works/pi-tui') {
          // Pi 将六目标助手放在同一 npm 包内，必须同时筛选操作系统目录与 prebuild 架构。
          const nativePlatform = /^native\/(darwin|linux|win32)(?:\/|$)/.exec(relative)?.[1];
          if (nativePlatform && nativePlatform !== platform) return false;
          const prebuilds = `native/${platform}/prebuilds/`;
          if (relative.startsWith(prebuilds)) {
            const selected = `${prebuilds}${platform}-${arch}`;
            return relative === selected || relative.startsWith(`${selected}/`);
          }
        }
        if (node.manifest.name === 'esbuild') {
          // postinstall 可能把宿主二进制硬链接到 bin/esbuild 或写入下载缓存，不能跨目标复制。
          if (relative === 'bin/esbuild' || relative.startsWith('lib/downloaded-') || relative === 'npm-install') return false;
        }
        return true;
      },
    });
  }
  if (node.manifest.name === 'esbuild') {
    const entry = path.join(destination, 'bin/esbuild');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    // CLI 与 API 共用平台包二进制；信号终止沿用原生 CLI 的退出语义。
    const binaryPath = `@esbuild/${platform}-${arch}/${platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'}`;
    fs.writeFileSync(entry, '#!/usr/bin/env node\n' +
      `const result = require('node:child_process').spawnSync(require.resolve('${binaryPath}'), process.argv.slice(2), { stdio: 'inherit' });\n` +
      'if (result.error) throw result.error;\n' +
      'if (result.signal) process.kill(process.pid, result.signal);\nelse process.exitCode = result.status ?? 1;\n');
    fs.chmodSync(entry, 0o755);
  }
}

function matchesTarget(manifest, platform, arch) {
  const accepts = (values, target) => !values ||
    (!values.includes(`!${target}`) && (!values.some((value) => !value.startsWith('!')) || values.includes(target)));
  return accepts(manifest.os, platform) && accepts(manifest.cpu, arch) &&
    (platform !== 'linux' || accepts(manifest.libc, 'glibc'));
}

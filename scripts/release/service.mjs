import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setGlobalProxyFromEnv } from 'node:http';
import { KEIKO_DISTRIBUTION_TARGETS, keikoDistributionDirectory, isKeikoServiceBundleManifest } from '../../packages/protocol/src/gateway/distribution.ts';
import { repo, releaseRoot, releaseRecord, readJson, run, checkToolchain, withReleaseLock, main, timed, checkInterrupted } from './common.mjs';
import { jsonBytes, sha256, installProductionInput } from './dependency-snapshot.mjs';
import { verifyBusinessInputs } from './record.mjs';
import { createTarArchive, createZipArchive, extractTarArchive, distributionFiles, commitDistributionOutputs } from './archive.mjs';
import { loadNodeRuntime, assertTargetBinary, NODE_VERSION, NODE_TARGETS } from './node-runtime.mjs';
import { loadRipgrep, copyRipgrep, RIPGREP_VERSION, RIPGREP_TARGETS } from '../native/ripgrep.mjs';
import { planProductionTree } from '../native/production-tree.mjs';
import { bundleServiceApp, SERVICE_EXTERNAL_PACKAGES } from '../native/bundle-service-app.mjs';
import { checkWindowsServiceToolchain, buildWindowsServiceLauncher } from '../native/windows-service.mjs';
import { exportServiceArtifacts } from './service-export.mjs';

/** 记录业务构建时的 Node/rg 定义用于溯源，不限制后续装配使用当前定义。 */
export function serviceRuntimeIdentity() {
  return sha256(jsonBytes({ node: { version: NODE_VERSION, targets: NODE_TARGETS },
    ripgrep: { version: RIPGREP_VERSION, targets: RIPGREP_TARGETS } }));
}

/** 记录业务构建时的装配脚本摘要用于溯源，不作为后续装配的准入条件。 */
export function serviceAssemblyIdentity(root = repo) {
  return sha256(jsonBytes([
    'scripts/release/service.mjs', 'scripts/release/service-export.mjs', 'scripts/release/distribution-export.mjs', 'scripts/release/archive.mjs',
    'scripts/release/node-runtime.mjs', 'scripts/release/common.mjs', 'scripts/release/dependency-snapshot.mjs',
    'scripts/release/record.mjs', 'scripts/native/production-tree.mjs', 'scripts/native/bundle-service-app.mjs', 'scripts/native/ripgrep.mjs',
    'scripts/native/download.mjs', 'scripts/native/windows-service.mjs', 'packages/protocol/src/gateway/distribution.ts',
    'packages/protocol/src/gateway/runtime-resources.ts',
  ].map((file) => ({ file, sha256: sha256(fs.readFileSync(path.join(root, file))) }))));
}

/** 目标必须显式选择；默认业务构建不装配本机或六平台，重复目标和未知参数均报错。 */
export function parseServiceTargets(args) {
  const targets = [];
  let all = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--all' && !all && !targets.length) all = true;
    else if (args[index] === '--target' && !all && KEIKO_DISTRIBUTION_TARGETS.includes(args[index + 1])) {
      const target = args[++index];
      if (targets.includes(target)) throw new Error(`目标重复：${target}`);
      targets.push(target);
    } else throw new Error('用法：pnpm release:service --target <平台-架构> [--target <平台-架构>]；全部服务目标使用 --all');
  }
  if (!all && !targets.length) throw new Error('请通过 --target 选择服务包目标，或显式使用 --all');
  return all ? [...KEIKO_DISTRIBUTION_TARGETS] : targets;
}

/** 只检查所选目标必需的宿主工具；跨平台装配不调用 SEA、swiftc、codesign 或桌面助手。 */
export async function checkServiceToolchain(targets) {
  if (!['darwin', 'linux', 'win32'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('不支持的服务构建宿主');
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) throw new Error('Linux 构建宿主须使用 glibc');
  if (process.platform === 'win32' && targets.some((target) => !target.startsWith('win32-'))) throw new Error('Unix 服务包须在 Linux 或 macOS 装配以保留执行位');
  await run('tar', ['--version'], { capture: true });
  if (targets.some((target) => target.startsWith('win32-'))) {
    for (const target of targets.filter((target) => target.startsWith('win32-'))) checkWindowsServiceToolchain(target.split('-')[1]);
    if (process.platform === 'linux') await run('unzip', ['-v'], { capture: true });
  }
}

/** 使用当前脚本从已校验的六包和冻结输入装配服务包；所有目标成功后才提交记录和渠道候选。 */
export async function assembleServiceArtifacts(record, targets) {
  const expectedSnapshot = await verifyBusinessInputs(record);
  await checkServiceToolchain(targets);
  const timeoutMs = Number(process.env.KEIKO_NODE_DOWNLOAD_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 4_294_967_295) throw new Error('KEIKO_NODE_DOWNLOAD_TIMEOUT_MS 必须为有效的正整数毫秒');
  if (process.env.NODE_USE_ENV_PROXY !== '0') setGlobalProxyFromEnv();
  const work = fs.mkdtempSync(path.join(releaseRoot, '.service-'));
  const candidates = [];
  try {
    const input = path.join(work, 'production');
    await extractTarArchive(path.join(releaseRoot, record.production.input.file), input);
    const snapshotFile = path.join(input, 'dependency-snapshot.json');
    if (sha256(fs.readFileSync(snapshotFile)) !== record.production.snapshot.sha256) throw new Error('冻结输入内的依赖快照与构建记录不符');
    const snapshot = await installProductionInput(input);
    if (sha256(jsonBytes(snapshot)) !== sha256(jsonBytes(expectedSnapshot))) throw new Error('生产装配使用了不同的依赖快照');
    for (const target of targets) {
      checkInterrupted();
      const targetWork = path.join(work, target);
      fs.mkdirSync(targetWork);
      const [platform, arch] = target.split('-');
      const tree = planProductionTree(path.join(input, 'apps/gateway'), { platform, arch, dependencySnapshot: snapshot });
      const runtime = await loadNodeRuntime(target, targetWork, timeoutMs);
      const rg = await loadRipgrep(target, targetWork, timeoutMs);
      const stagedApp = path.join(targetWork, 'staged-app');
      tree.copyTo(stagedApp);
      const payload = path.join(targetWork, 'payload');
      const app = path.join(payload, 'app');
      await bundleServiceApp({
        stagedAppDir: stagedApp,
        outputAppDir: app,
        repoRoot: repo,
        externals: SERVICE_EXTERNAL_PACKAGES,
      });
      tree.copyExternalsTo(app, SERVICE_EXTERNAL_PACKAGES);
      // 完整生产依赖树仅用于 esbuild 打包解析，打包完成后立即释放临时目录。
      fs.rmSync(stagedApp, { recursive: true, force: true });
      const nodePath = platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node';
      fs.mkdirSync(path.dirname(path.join(payload, nodePath)), { recursive: true });
      fs.copyFileSync(runtime.node, path.join(payload, nodePath));
      fs.chmodSync(path.join(payload, nodePath), 0o755);
      fs.copyFileSync(runtime.license, path.join(payload, 'runtime/LICENSE'));
      copyRipgrep(rg, app);
      fs.writeFileSync(path.join(payload, 'dependency-snapshot.json'), jsonBytes(snapshot));
      fs.writeFileSync(path.join(payload, 'production-closure.json'), jsonBytes({ schemaVersion: 1, target, packages: tree.identities }));
      const bin = path.join(payload, 'bin');
      fs.mkdirSync(bin);
      if (platform === 'win32') {
        fs.writeFileSync(path.join(bin, 'keiko.cmd'), '@echo off\r\n"%~dp0..\\runtime\\node.exe" "%~dp0..\\app\\dist\\cli.js" %*\r\nexit /b %errorlevel%\r\n');
        buildWindowsServiceLauncher(arch, path.join(bin, 'keiko-service.exe'), targetWork, path.join(input, 'apps/gateway/native/windows-service.c'));
      } else {
        fs.writeFileSync(path.join(bin, 'keiko'), '#!/bin/sh\nkeiko_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P) || exit 1\nexec "$keiko_root/runtime/bin/node" "$keiko_root/app/dist/cli.js" "$@"\n');
        fs.chmodSync(path.join(bin, 'keiko'), 0o755);
      }
      for (const command of ['npm', 'npx']) {
        const entry = `../app/node_modules/npm/bin/${command}-cli.js`;
        if (!fs.existsSync(path.resolve(bin, entry))) throw new Error(`完整服务包缺少 npm 工具入口：${command}`);
        if (platform === 'win32') {
          fs.writeFileSync(path.join(bin, `${command}.cmd`), `@echo off\r\n"%~dp0..\\runtime\\node.exe" "%~dp0..\\app\\node_modules\\npm\\bin\\${command}-cli.js" %*\r\nexit /b %errorlevel%\r\n`);
        } else {
          fs.writeFileSync(path.join(bin, command), `#!/bin/sh\nkeiko_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P) || exit 1\nexec "$keiko_root/runtime/bin/node" "$keiko_root/app/node_modules/npm/bin/${command}-cli.js" "$@"\n`);
          fs.chmodSync(path.join(bin, command), 0o755);
        }
      }
      const files = distributionFiles(payload);
      for (const file of files) {
        if (file.path === nodePath || file.path.endsWith('.node') || file.path.endsWith('/rg') ||
          file.path.endsWith('/rg.exe') || file.path.endsWith('/keiko-service.exe') ||
          /node_modules\/@esbuild\/[^/]+\/(?:bin\/esbuild|esbuild.exe)$/.test(file.path)) {
          assertTargetBinary(path.join(payload, file.path), target);
        }
      }
      const bundle = { schemaVersion: 1, kind: 'service', serviceVersion: record.version, target,
        sourceSha256: record.source.sha256, businessSha256: record.businessSha256,
        dependencySnapshotSha256: record.production.snapshot.sha256, controlProtocol: { minimum: 1, maximum: 1 },
        node: { version: runtime.version, path: nodePath, archiveSha256: runtime.archiveSha256 },
        ripgrep: { version: rg.version, path: `app/native-tools/ripgrep/${rg.binary}`, archiveSha256: rg.archiveSha256 },
        cli: 'app/dist/cli.js', ...(platform === 'win32' ? { windowsServiceLauncher: 'bin/keiko-service.exe' } : {}), files };
      if (!isKeikoServiceBundleManifest(bundle)) throw new Error('服务包内描述无效');
      fs.writeFileSync(path.join(payload, 'keiko-service.json'), jsonBytes(bundle));
      const filename = `keiko-${record.version}-${target}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
      const output = path.join(targetWork, 'output');
      fs.mkdirSync(output);
      const archive = path.join(output, filename);
      if (platform === 'win32') createZipArchive(payload, archive);
      else await createTarArchive(payload, archive);
      const artifact = { path: `${keikoDistributionDirectory(record.version, target)}/${filename}`, size: fs.statSync(archive).size,
        sha256: sha256(fs.readFileSync(archive)), purpose: ['install', 'update'] };
      const manifest = { schemaVersion: 1, kind: 'service', serviceVersion: record.version, target,
        sourceSha256: bundle.sourceSha256, businessSha256: bundle.businessSha256,
        dependencySnapshotSha256: bundle.dependencySnapshotSha256, controlProtocol: bundle.controlProtocol,
        node: { version: runtime.version, archiveSha256: runtime.archiveSha256 },
        ripgrep: { version: rg.version, archiveSha256: rg.archiveSha256 },
        artifacts: [artifact], ...(record.releaseNotes ? { releaseNotes: record.releaseNotes } : {}),
        signing: { status: 'unsigned' }, licenses: '完整包内各软件包许可及 runtime/LICENSE' };
      fs.writeFileSync(path.join(output, 'manifest.json'), jsonBytes(manifest));
      const manifestSha256 = sha256(jsonBytes(manifest));
      fs.writeFileSync(path.join(output, 'SHA256SUMS'), `${artifact.sha256}  ${filename}\n${manifestSha256}  manifest.json\n`);
      candidates.push({ target, directory: output, manifestSha256, artifact });
      console.log(`完整服务包：${target} ${(artifact.size / 1024 ** 2).toFixed(2)} MiB；未执行目标程序`);
    }
    // 所有目标准备成功后一起替换所选本地目标和记录，失败时恢复本批旧内容。
    const services = new Map((record.services ?? []).map((service) => [service.target, service]));
    const outputs = candidates.map(({ target, directory, manifestSha256, artifact }) => {
      const relative = `bundles/${record.version}/${target}`;
      services.set(target, { target, directory: relative, manifestSha256, artifact });
      return { source: directory, destination: path.join(releaseRoot, relative) };
    });
    record.services = [...services.values()].sort((a, b) => a.target.localeCompare(b.target));
    const stagedRecord = path.join(work, 'release.json');
    fs.writeFileSync(stagedRecord, jsonBytes(record), { flag: 'wx', mode: 0o600 });
    outputs.push({ source: stagedRecord, destination: releaseRecord });
    checkInterrupted();
    commitDistributionOutputs(outputs);
    await exportServiceArtifacts(record);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:service', () => timed('服务包装配', async () => {
    const targets = parseServiceTargets(process.argv.slice(2));
    await checkToolchain();
    await withReleaseLock(async () => { await assembleServiceArtifacts(readJson(releaseRecord), targets); });
  }));
}

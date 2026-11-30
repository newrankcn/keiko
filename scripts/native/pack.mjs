import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setGlobalProxyFromEnv } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { injectSea } from './inject-sea.mjs';
import { readPayloadArchive } from './payload-archive.mjs';
import { planProductionTree } from './production-tree.mjs';
import { downloadArchive } from './download.mjs';
import { RIPGREP_VERSION, loadRipgrep, copyRipgrep, checkRipgrepManifest } from './ripgrep.mjs';
import { buildWindowsServiceLauncher, checkWindowsServiceToolchain } from './windows-service.mjs';
import {
  run, main as runMain, mapConcurrent, timed, checkInterrupted, stopChildren,
} from '../release/common.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const gateway = path.join(repo, 'apps/gateway');
const require = createRequire(path.join(repo, 'package.json'));
const { readManifest, listFiles } = require(path.join(gateway, 'native/manifest.cjs'));
const NODE_VERSION = '24.21.0';
// 只缓存未经 SEA 注入的官方归档，文件名同时隔离 Node 版本、平台和架构。
const nodeArchiveCache = process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/keiko/node-archives')
  : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'keiko/cache/node-archives')
  : path.join(os.homedir(), '.cache/keiko/node-archives');
// 固定官方发行包校验值；升级运行时必须同时更新版本、六个摘要和规格。
const targets = {
  'darwin-arm64': ['tar.gz', 'bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057'],
  'darwin-x64': ['tar.gz', '1462cb3b3046b815cf8ea436d3da450ec1a9f11dac7e5a46b0ada5305d7e8097'],
  'linux-arm64': ['tar.xz', '6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2'],
  'linux-x64': ['tar.xz', 'fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6'],
  'win32-arm64': ['zip', '8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921'],
  'win32-x64': ['zip', '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541'],
};

/** 宿主生成 SEA blob，再注入显式目标运行时；不执行异平台程序，不修改版本或发布 npm 包。 */
async function pack() {
  const { selected, force } = parseTargets(process.argv.slice(2));
  const hostTarget = `${process.platform}-${process.arch}`;
  if (!Object.hasOwn(targets, hostTarget)) throw new Error(`Unsupported build host: ${hostTarget}`);
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) {
    throw new Error('The official build runtime requires glibc Linux');
  }
  if (selected.some((target) => target.startsWith('darwin-')) && process.platform !== 'darwin') {
    throw new Error('macOS targets require a macOS build host with swiftc and codesign; use --target for Linux or Windows');
  }
  if (selected.some((target) => target.startsWith('linux-')) && process.platform === 'win32') {
    throw new Error('Linux targets require a Unix build host to preserve executable file modes; use macOS or glibc Linux');
  }
  if (selected.some((target) => target.startsWith('win32-')) && process.env.KEIKO_WINDOWS_SIGN_THUMBPRINT && process.platform !== 'win32') {
    throw new Error('Windows certificate signing requires a Windows host with signtool; omit KEIKO_WINDOWS_SIGN_THUMBPRINT for unsigned cross-platform output');
  }
  for (const target of selected.filter((target) => target.startsWith('win32-'))) checkWindowsServiceToolchain(target.split('-')[1]);
  const timeoutMs = Number(process.env.KEIKO_NODE_DOWNLOAD_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 4_294_967_295) {
    throw new Error('KEIKO_NODE_DOWNLOAD_TIMEOUT_MS must be an integer between 1 and 4294967295');
  }
  const version = JSON.parse(fs.readFileSync(path.join(gateway, 'package.json'), 'utf8')).version;
  // 在下载或写入前预检全部目标，避免打包后才发现目标依赖未安装或旧输出需要 --force。
  const plans = selected.map((target) => {
    const [platform, arch] = target.split('-');
    const packageRoot = path.join(repo, 'native', target);
    if (JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version !== version) {
      throw new Error(`Native package and gateway versions must match: ${target}`);
    }
    const output = path.join(packageRoot, 'artifact');
    if (fs.existsSync(output)) {
      const stat = fs.lstatSync(output);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing to replace a non-directory artifact: ${output}`);
      if (!force) throw new Error(`Output exists: ${output}; pass --force to replace it`);
    }
    return { target, platform, arch, output, packageCount: planProductionTree(gateway, { platform, arch }).packageCount };
  });
  // 原生下载默认复用现有环境代理；仅影响打包进程，显式设为 0 时保留 Node 自身设置。
  if (process.env.NODE_USE_ENV_PROXY !== '0') setGlobalProxyFromEnv();
  console.log(`Preparing ${selected.length} target(s) on ${hostTarget}: ${selected.join(', ')}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-native-'));
  try {
    const runtimes = new Map();
    const hostRuntime = await loadRuntime(hostTarget, work, runtimes, timeoutMs);
    const entry = path.join(work, 'sea-entry.cjs');
    fs.writeFileSync(entry, fs.readFileSync(path.join(gateway, 'native/sea-entry.cjs'), 'utf8').replace('__KEIKO_VERSION__', version));
    const blob = path.join(work, 'sea.blob');
    const config = path.join(work, 'sea-config.json');
    fs.writeFileSync(config, JSON.stringify({
      main: entry, output: blob, disableExperimentalSEAWarning: true,
      useSnapshot: false, useCodeCache: false, execArgvExtension: 'none',
    }));
    console.log(`Generating SEA blob with host Node ${NODE_VERSION}`);
    await run(hostRuntime.node, ['--experimental-sea-config', config]);
    // 父进程准备只读运行时与一次 blob；目标子进程只写自己的临时目录。
    const searchTools = new Map();
    for (const plan of plans) {
      await loadRuntime(plan.target, work, runtimes, timeoutMs);
      searchTools.set(plan.target, await loadRipgrep(plan.target, work, timeoutMs));
    }
    const prepared = await mapConcurrent(plans, 2, async (plan) => {
      const job = path.join(work, `job-${plan.target}.json`);
      fs.writeFileSync(job, JSON.stringify({
        target: plan.target, runtime: runtimes.get(plan.target), ripgrep: searchTools.get(plan.target), blob, work, version,
      }));
      console.log(`Packing ${plan.target} (${plan.packageCount} production packages)`);
      await run(process.execPath, [fileURLToPath(import.meta.url), '--worker', job]);
      return { ...plan, distribution: path.join(work, plan.target, 'artifact') };
    });
    // 全部选定目标准备好后才开始替换输出；每个目录仍独立原子替换。
    checkInterrupted();
    for (const { target, output, distribution } of prepared) {
      replaceOutput(distribution, output);
      console.log(`Prepared ${target}: ${output}`);
    }
  } finally {
    await stopChildren();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** 内部目标子进程入口；只生成临时产物，不提交 artifact，隔离 postject 的进程全局诊断。 */
async function buildWorker() {
  if (process.argv.length !== 4) throw new Error('原生打包子进程需要一个任务文件');
  const { target, runtime, ripgrep, blob, work, version } = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  if (!Object.hasOwn(targets, target)) throw new Error(`Unsupported worker target: ${target}`);
  const [platform, arch] = target.split('-');
  const tree = planProductionTree(gateway, { platform, arch });
  const distribution = await timed(`${target} 打包`, () =>
    buildTarget({ target, platform, arch, tree }, runtime, ripgrep, blob, work, version));
  const size = fs.statSync(path.join(distribution, 'payload.tar.gz')).size;
  console.log(`原生归档大小：${target} ${(size / 1024 ** 2).toFixed(2)} MiB`);
}

/** 默认当前目标；--all 与 --target 互斥，防止拼写错误悄悄生成宿主产物。 */
function parseTargets(args) {
  let selected;
  let force = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--force' && !force) force = true;
    else if (arg === '--all' && !selected) selected = Object.keys(targets);
    else if (arg === '--target' && !selected && Object.hasOwn(targets, args[index + 1])) selected = [args[++index]];
    else throw new Error('Usage: pnpm native:pack [--all | --target <platform-arch>] [--force]');
  }
  return { selected: selected ?? [`${process.platform}-${process.arch}`], force };
}

/** 校验并复用官方缓存，只提取可执行文件与许可；同次调用复用运行时，下载支持中断，不执行异平台程序。 */
async function loadRuntime(target, work, runtimes, timeoutMs) {
  checkInterrupted();
  if (runtimes.has(target)) return runtimes.get(target);
  const [platform, arch] = target.split('-');
  const [extension, checksum] = targets[target];
  const stem = `node-v${NODE_VERSION}-${platform === 'win32' ? 'win' : platform}-${arch}`;
  const archiveName = `${stem}.${extension}`;
  const cachedArchive = path.join(nodeArchiveCache, archiveName);
  let bytes;
  try {
    bytes = fs.readFileSync(cachedArchive);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (bytes) {
    if (sha256(bytes) === checksum) {
      console.log(`Using cached Node archive: ${cachedArchive}`);
    } else {
      console.warn(`Node archive cache checksum does not match; downloading again: ${cachedArchive}`);
      bytes = undefined;
    }
  }
  if (!bytes) {
    const url = `https://nodejs.org/dist/v${NODE_VERSION}/${archiveName}`;
    bytes = await downloadArchive(url, timeoutMs, `Node for ${target}`);
    if (sha256(bytes) !== checksum) throw new Error(`Official Node archive checksum does not match: ${target}`);
    fs.mkdirSync(nodeArchiveCache, { recursive: true, mode: 0o700 });
    const temporary = `${cachedArchive}.${crypto.randomUUID()}.tmp`;
    // 同目录临时文件原子提交；失败清理临时文件，保留已有缓存，多个进程不会共享写入中的文件。
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, cachedArchive);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  const archive = path.join(work, archiveName);
  fs.writeFileSync(archive, bytes);
  const members = [`${stem}/${platform === 'win32' ? 'node.exe' : 'bin/node'}`, `${stem}/LICENSE`];
  // macOS / Windows 的 libarchive tar 支持 zip；Linux GNU tar 交叉准备 Windows 时使用 unzip。
  if (extension === 'zip' && process.platform === 'linux') {
    await run('unzip', ['-q', archive, ...members, '-d', work]);
  } else {
    await run('tar', ['-xf', archive, '-C', work, ...members]);
  }
  const root = path.join(work, stem);
  const runtime = { root, node: path.join(root, platform === 'win32' ? 'node.exe' : 'bin/node') };
  runtimes.set(target, runtime);
  return runtime;
}

/** 生成单目标资源、签名及归档；版本/路径/摘要按目标校验，不启动异平台程序。 */
async function buildTarget({ target, platform, arch, tree }, runtime, ripgrep, blob, work, version) {
  const payload = path.join(work, target, 'payload');
  const appRelative = platform === 'darwin' ? 'keiko.app/Contents/Resources/app' : 'app';
  const executableRelative = platform === 'darwin' ? 'keiko.app/Contents/MacOS/keiko'
    : platform === 'win32' ? 'keiko.exe' : 'keiko';
  const app = path.join(payload, appRelative);
  tree.copyTo(app);
  copyRipgrep(ripgrep, app);
  checkInterrupted();
  const manifest = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  delete manifest.optionalDependencies;
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.copyFileSync(path.join(runtime.root, 'LICENSE'), path.join(app, 'NODE-LICENSE'));
  const executable = path.join(payload, executableRelative);
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.copyFileSync(runtime.node, executable);
  fs.chmodSync(executable, 0o755);
  if (platform === 'darwin') execFileSync('codesign', ['--remove-signature', executable]);
  if (platform === 'win32') removeWindowsSignature(executable);
  await injectSea(executable, fs.readFileSync(blob), platform);
  checkInterrupted();
  if (platform === 'darwin') packageMacOS(payload, version, arch);
  const windowsServiceExecutable = platform === 'win32' ? 'keiko-service.exe' : undefined;
  if (windowsServiceExecutable) {
    buildWindowsServiceLauncher(arch, path.join(payload, windowsServiceExecutable), path.dirname(payload));
  }
  if (platform === 'win32' && process.env.KEIKO_WINDOWS_SIGN_THUMBPRINT) {
    for (const file of [executable, path.join(payload, windowsServiceExecutable)]) {
      execFileSync('signtool', ['sign', '/fd', 'SHA256', '/sha1', process.env.KEIKO_WINDOWS_SIGN_THUMBPRINT, file], { stdio: 'inherit' });
    }
  }
  const ripgrepRelative = `${appRelative}/native-tools/ripgrep/${ripgrep.binary}`;
  const files = listFiles(payload).sort().map((relative) => {
    const stat = fs.statSync(path.join(payload, relative));
    return { path: relative, sha256: sha256(fs.readFileSync(path.join(payload, relative))),
      mode: relative === executableRelative || relative === windowsServiceExecutable || relative === ripgrepRelative || (stat.mode & 0o111) ? 0o755 : 0o644 };
  });
  const digest = crypto.createHash('sha256');
  for (const file of files) digest.update(`${file.path}\0${file.mode}\0${file.sha256}\n`);
  fs.writeFileSync(path.join(payload, 'native-manifest.json'), JSON.stringify({
    schemaVersion: 1, managedBy: 'keiko-native-artifact-v1', version, nodeVersion: NODE_VERSION,
    ripgrepVersion: RIPGREP_VERSION,
    platform, arch, digest: digest.digest('hex'), executable: executableRelative, appRoot: appRelative,
    ...(platform === 'darwin' ? { macosApp: 'keiko.app', macosRegisterExecutable: 'keiko.app/Contents/Helpers/keiko-register' } : {}),
    ...(windowsServiceExecutable ? { windowsServiceExecutable } : {}),
    files,
  }, null, 2) + '\n');
  const nativeManifest = readManifest(payload, { version, platform, arch });
  checkRipgrepManifest(nativeManifest);
  // npm 会忽略嵌套 node_modules，因此完整产物以归档保存，解包后仍保持签名布局。
  const distribution = path.join(work, target, 'artifact');
  fs.mkdirSync(distribution);
  const archiveOutput = path.join(distribution, 'payload.tar.gz');
  // macOS 同时关闭 AppleDouble 与 PAX 扩展属性/ACL/文件标志，避免跨平台解包夹带资源或逐文件告警。
  await timed(`${target} 归档压缩`, () => run('tar', [
    ...(process.platform === 'darwin' ? ['--disable-copyfile', '--no-xattrs', '--no-acls', '--no-fflags'] : []),
    '-czf', archiveOutput, '-C', payload, '.',
  ], { env: { COPYFILE_DISABLE: '1' } }));
  checkInterrupted();
  readPayloadArchive(archiveOutput);
  fs.writeFileSync(path.join(distribution, 'distribution.json'), JSON.stringify({
    version, platform, arch, digest: nativeManifest.digest,
    archiveSha256: sha256(fs.readFileSync(archiveOutput)),
  }, null, 2) + '\n');
  return distribution;
}

/** 注入前移除 Windows PE 的原始签名，无需宿主签名工具；无签名时不改写，格式或证书边界异常时拒绝处理。 */
function removeWindowsSignature(executable) {
  const bytes = fs.readFileSync(executable);
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Invalid Windows PE executable: ${executable}`);
  }
  const peOffset = bytes.readUInt32LE(0x3c);
  const optionalOffset = peOffset + 24;
  if (optionalOffset + 2 > bytes.length || bytes.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`Invalid Windows PE header: ${executable}`);
  }
  const optionalSize = bytes.readUInt16LE(peOffset + 20);
  const magic = bytes.readUInt16LE(optionalOffset);
  const directoryOffset = magic === 0x20b ? 112 : magic === 0x10b ? 96 : 0;
  // PE32 / PE32+ 的第五项为安全目录，其地址是证书的文件偏移，而非内存 RVA。
  const securityOffset = optionalOffset + directoryOffset + 4 * 8;
  if (!directoryOffset || optionalSize < directoryOffset + 5 * 8 ||
    optionalOffset + optionalSize > bytes.length ||
    bytes.readUInt32LE(optionalOffset + directoryOffset - 4) < 5) {
    throw new Error(`Invalid Windows PE security directory: ${executable}`);
  }
  const certificateOffset = bytes.readUInt32LE(securityOffset);
  const certificateSize = bytes.readUInt32LE(securityOffset + 4);
  if (certificateOffset === 0 && certificateSize === 0) return;
  if (certificateOffset < optionalOffset + optionalSize || certificateOffset % 8 !== 0 ||
    certificateSize === 0 || certificateOffset + certificateSize > bytes.length) {
    throw new Error(`Invalid Windows PE certificate table: ${executable}`);
  }
  bytes.fill(0, securityOffset, securityOffset + 8);
  // 修改文件后清除旧 PE 校验值；证书后仍有数据时保留其文件偏移。
  bytes.writeUInt32LE(0, optionalOffset + 64);
  if (certificateOffset + certificateSize === bytes.length) {
    fs.writeFileSync(executable, bytes.subarray(0, certificateOffset));
  } else {
    bytes.fill(0, certificateOffset, certificateOffset + certificateSize);
    fs.writeFileSync(executable, bytes);
  }
}

/** 在包目录内原子替换一个目标；提交失败恢复旧目录，准备阶段不会改动已安装输出。 */
function replaceOutput(distribution, output) {
  const staging = `${output}.${crypto.randomUUID()}.tmp`;
  const backup = `${output}.${crypto.randomUUID()}.old`;
  try {
    fs.cpSync(distribution, staging, { recursive: true });
    if (fs.existsSync(output)) fs.renameSync(output, backup);
    try { fs.renameSync(staging, output); }
    catch (error) {
      if (fs.existsSync(backup)) fs.renameSync(backup, output);
      throw error;
    }
    fs.rmSync(backup, { recursive: true, force: true });
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

/** 在 macOS 宿主交叉编译目标架构注册助手，依次签名嵌套代码与应用；不执行注册助手。 */
function packageMacOS(payload, version, arch) {
  const bundle = path.join(payload, 'keiko.app');
  const helper = path.join(bundle, 'Contents/Helpers/keiko-register');
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  // 注册助手仅调用系统 API，不使用参数包等新运行时特性；Intel 目标跳过兼容库，避免 ARM 工具链归档缺少 x86_64。
  const compatibilityArgs = arch === 'x64' ? ['-runtime-compatibility-version', 'none'] : [];
  execFileSync('swiftc', [path.join(gateway, 'native/register.swift'), '-target',
    `${arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.5`, ...compatibilityArgs,
    '-framework', 'CoreServices', '-o', helper], { stdio: 'inherit' });
  fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>ai.keiko.gateway</string>
<key>CFBundleName</key><string>keiko</string>
<key>CFBundleDisplayName</key><string>keiko</string>
<key>CFBundleExecutable</key><string>keiko</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version.split('-')[0]}</string>
<key>LSMinimumSystemVersion</key><string>13.5</string>
<key>LSUIElement</key><true/>
</dict></plist>\n`);
  const identity = process.env.KEIKO_MACOS_SIGN_IDENTITY || '-';
  for (const relative of listFiles(bundle)) {
    const file = path.join(bundle, relative);
    const descriptor = fs.openSync(file, 'r');
    const magic = Buffer.alloc(4);
    try { fs.readSync(descriptor, magic, 0, 4, 0); } finally { fs.closeSync(descriptor); }
    if (['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'bebafeca'].includes(magic.toString('hex'))) {
      execFileSync('codesign', ['--force', '--sign', identity,
        ...(identity === '-' ? [] : ['--options', 'runtime', '--timestamp']),
        '--entitlements', path.join(gateway, 'native/entitlements.plist'), file], { stdio: 'inherit' });
    }
  }
  execFileSync('codesign', ['--force', '--sign', identity,
    ...(identity === '-' ? [] : ['--options', 'runtime', '--timestamp']),
    '--entitlements', path.join(gateway, 'native/entitlements.plist'), bundle], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' });
}

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

await runMain('native:pack', () => process.argv[2] === '--worker'
  ? buildWorker() : timed('原生打包', pack));

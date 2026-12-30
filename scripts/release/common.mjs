import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const releaseRoot = path.join(repo, '.keiko-release');
export const releaseRecord = path.join(releaseRoot, 'release.json');
export const pnpmVersion = '11.10.0';
// 六个业务包固定依赖顺序；完整服务包另行装配，不再作为 npm 平台包归档。
export const packages = [
  { name: '@keiko/protocol', directory: 'packages/protocol' },
  { name: '@keiko/workspace', directory: 'packages/workspace' },
  { name: '@keiko/mcp-runtime', directory: 'packages/mcp-runtime' },
  { name: '@keiko/extension-runtime', directory: 'packages/extension-runtime' },
  { name: '@keiko/pi-runtime', directory: 'packages/pi-runtime' },
  { name: 'keiko', directory: 'apps/gateway' },
];

export const npmPackages = packages;
/** 旧原生工具仅保留显式手工入口，不参与新构建、发布或 OSS 导出。 */
export const legacyNativePackages = ['darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']
  .map((target) => ({ name: `@keiko/native-${target}`, directory: `native/${target}`, target }));

let interrupted;
const children = new Map();
const interruption = new AbortController();
/** 原生下载与子进程共享中断信号；只在用户中断时取消，不将普通任务失败误记为中断。 */
export const interruptionSignal = interruption.signal;

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const archiveName = (name, version) => `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;

/**
 * 校验 Windows PowerShell 安装脚本字节内容必须无 UTF-8 BOM 且仅含纯 ASCII：
 * 1. HTTP 响应缺少 charset 时，Windows PowerShell 5.1 的 `irm | iex` 会把 UTF-8 BOM（EF BB BF）解码为 `ï»¿` 并拼在第 1 行前，导致头部 `[CmdletBinding()]/param(...)` 语法解析失败；
 * 2. 无 BOM 的 `.ps1` 在本地 `-File` 执行时会按系统 ANSI 代码页（中文 Windows 为 GBK/CP936）解码，非 ASCII 字节可能产生乱码或吞掉后续符号。
 * @param {Buffer | Uint8Array} bytes 安装脚本原始字节
 * @param {string} label 用于报错定位的文件路径或名称
 */
export function assertPowerShellInstallerBytes(bytes, label) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error(`PowerShell 安装脚本不得包含 UTF-8 BOM（会破坏 irm | iex 解析）：${label}`);
  }
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] > 0x7f) {
      throw new Error(`PowerShell 安装脚本必须保持纯 ASCII（字节偏移 ${index} 存在非 ASCII 字节 0x${bytes[index].toString(16)}）：${label}`);
    }
  }
}

/** 在最后一次异步操作后、提交完整记录前仍检查中断，防止取消后标记构建成功。 */
export function checkInterrupted() {
  if (interrupted) throw new Error(`操作被 ${interrupted} 中断`);
}

/** 按固定并发执行并保持输入顺序；首个失败停止派发，所有已启动任务收口后再抛出原错误。 */
export async function mapConcurrent(items, concurrency, operation) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并发数必须是正整数');
  const results = new Array(items.length);
  let next = 0;
  let failure;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        checkInterrupted();
        results[index] = await operation(items[index], index);
      } catch (error) {
        if (!failed) { failed = true; failure = error; }
      }
    }
  }));
  if (failed) throw failure;
  checkInterrupted();
  return results;
}

/** 输出阶段实际耗时，失败时也保留耗时；不改变操作的返回值或异常。 */
export async function timed(label, operation) {
  const started = performance.now();
  console.log(`开始：${label}`);
  try { return await operation(); }
  finally { console.log(`${label}耗时：${((performance.now() - started) / 1000).toFixed(1)} 秒`); }
}

/** 显示压缩归档大小与合计；仅读取已有文件，不改变构建记录或归档格式。 */
export function reportArchiveSizes(archives, directory) {
  let total = 0;
  for (const archive of archives) {
    const size = fs.statSync(path.join(directory, path.basename(archive.file))).size;
    total += size;
    console.log(`归档大小：${archive.name} ${(size / 1024 ** 2).toFixed(2)} MiB`);
  }
  console.log(`归档总体积：${(total / 1024 ** 2).toFixed(2)} MiB（${archives.length} 个包）`);
}

/** 只接受完整 SemVer；拒绝增量、前导零和会被 pnpm 打包剥离的构建元数据。 */
export function releaseTag(version) {
  const match = typeof version === 'string' && version.length <= 256 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match || match.slice(1, 4).some((part) => !Number.isSafeInteger(Number(part))) ||
    match[4]?.split('.').some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error('版本必须是完整 SemVer，如 0.1.13 或 0.1.13-beta.1；不支持 patch、v 前缀或 +metadata');
  }
  if (!match[4]) return 'latest';
  const first = match[4].split('.')[0];
  if (/^\d+$/.test(first)) return 'next';
  // x、v1 等会被 npm 解释为版本范围，不能用作 dist-tag。
  if (/^(?:[vV]\d+|[xX])$/.test(first)) throw new Error('预发布首段不能用作 npm 渠道，请使用 alpha、beta、rc 等命名标识');
  return first;
}

/** 从根 package.json 读取完整发布版本；六个业务包须名称正确、与根版本一致且可公开发布，只读校验，不同步清单或锁文件。 */
export function readReleaseVersion(directory = repo) {
  const version = readJson(path.join(directory, 'package.json')).version;
  releaseTag(version);
  for (const pkg of packages) {
    const manifest = readJson(path.join(directory, pkg.directory, 'package.json'));
    if (manifest.name !== pkg.name || manifest.version !== version || manifest.private) {
      throw new Error(`发布包版本或属性不匹配：${pkg.name}；请通过 pnpm version:sync 或 pnpm version:set ${version} 同步六个业务包，并确认包名称及公开属性`);
    }
  }
  return version;
}

/** 读取指定目录下 pnpm 的有效 registry 并规范化尾斜杠；项目 .npmrc 可缺省，认证仍交给 pnpm。 */
export async function projectRegistry(directory = repo) {
  const { stdout } = await runPnpm(['config', 'get', 'registry'], { cwd: directory, capture: true });
  let url;
  try { url = new URL(stdout.trim()); }
  catch { throw new Error('pnpm 未返回有效的 registry URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('pnpm 的有效 registry 必须是不含凭据的 HTTP(S) 地址');
  }
  return `${url.href.replace(/\/+$/, '')}/`;
}

/** Windows 下优先使用系统自带的 System32/tar.exe（bsdtar），避免 Git Bash / MSYS2 的 GNU tar 误解析盘符路径或无法解压 .zip。 */
function resolveCommand(command) {
  if (command === 'tar' && process.platform === 'win32') {
    const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(systemTar)) return systemTar;
  }
  return command;
}

/** 参数不经过 shell，env 仅覆盖子进程环境；非零退出默认中止，查询可保留失败结果，始终等 close 后返回。 */
export async function run(command, args, { capture = false, allowFailure = false, cwd = repo, env = {} } = {}) {
  checkInterrupted();
  const current = spawn(resolveCommand(command), args, {
    cwd, env: { ...process.env, FORCE_COLOR: '0', ...env },
    detached: process.platform !== 'win32',
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });
  const completion = new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let error;
    current.stdout?.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    current.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    // spawn 的 error 后仍会触发 close；等待 close 才移除追踪，避免提前清理共享目录。
    current.once('error', (cause) => { error = cause; });
    current.once('close', (status, signal) => {
      children.delete(current);
      resolve({ status, signal, stdout, stderr, error });
    });
  });
  children.set(current, completion);
  const result = await completion;
  if (result.error) throw result.error;
  if (interrupted || result.signal || (result.status !== 0 && !allowFailure)) {
    throw new Error(`${command} ${args.join(' ')} 失败（${interrupted ?? result.signal ?? result.status}）` +
      (capture ? `\n${result.stderr || result.stdout}` : ''));
  }
  return result;
}

/** 向所有仍运行的进程树转发信号；Unix 使用进程组，Windows 使用 taskkill 清理后代。 */
function signalChildren(signal) {
  for (const current of children.keys()) {
    if (!current.pid || current.exitCode !== null || current.signalCode !== null) continue;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(current.pid), '/T', '/F'], { stdio: 'ignore' });
      } else process.kill(-current.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') {
        console.error(`子进程中断失败：${error.message}`);
        current.kill(signal);
      }
    }
  }
}

/** 清理前终止残余进程并等待 close；操作队列本身仍须等待所有已启动任务完成。 */
export async function stopChildren() {
  signalChildren('SIGTERM');
  await Promise.all([...children.values()]);
}

/** 使用启动本脚本的 pnpm 入口，兼容 Windows 的 .cmd 启动器且不依赖 shell 转义。 */
export function runPnpm(args, options) {
  const entry = process.env.npm_execpath;
  return entry && /\.(?:cjs|mjs|js)$/.test(entry)
    ? run(process.execPath, [entry, ...args], options)
    : run(entry || 'pnpm', args, options);
}

/** 版本不符合项目要求时，在任何版本或产物写入前拒绝继续。 */
export async function checkToolchain() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 18)) {
    throw new Error('需要 Node.js >= 24.18.0');
  }
  const { stdout } = await runPnpm(['--version'], { capture: true });
  if (stdout.trim() !== pnpmVersion) throw new Error(`需要 pnpm ${pnpmVersion}，当前为 ${stdout.trim()}`);
}

/** 防止 scope 配置把查询或上传转向其他 registry；不修改用户的 pnpm 配置。 */
export async function checkScopedRegistry(registry) {
  const { stdout } = await runPnpm(['config', 'get', '@keiko:registry'], { capture: true });
  const value = stdout.trim();
  if (value && !['undefined', 'null'].includes(value) && `${value.replace(/\/+$/, '')}/` !== registry) {
    throw new Error('@keiko:registry 与当前有效的 registry 不一致，请先统一配置');
  }
}

/** 归档摘要同时用于本地完整性、registry SRI 和仅提供 SHA-1 的私有仓库核对。 */
export async function archiveHashes(file) {
  const sha256 = crypto.createHash('sha256');
  const sha1 = crypto.createHash('sha1');
  const sha512 = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) {
    sha256.update(chunk); sha1.update(chunk); sha512.update(chunk);
  }
  return { sha256: sha256.digest('hex'), sha1: sha1.digest('hex'), integrity: `sha512-${sha512.digest('base64')}` };
}

/** 核对 tgz 的版本、依赖、平台和可选说明；releaseNotes 为 null 时主包不得携带旧说明。 */
export async function checkArchive(file, pkg, version, registry, releaseNotes) {
  const { stdout } = await run('tar', ['-xOf', file, 'package/package.json'], { capture: true });
  const manifest = JSON.parse(stdout);
  if (manifest.name !== pkg.name || manifest.version !== version || manifest.private) {
    throw new Error(`npm 归档名称、版本或发布属性不正确：${file}`);
  }
  if (manifest.publishConfig?.registry && `${manifest.publishConfig.registry.replace(/\/+$/, '')}/` !== registry) {
    throw new Error(`publishConfig.registry 与项目 registry 不一致：${pkg.name}`);
  }
  const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
  for (const dependency of packages) {
    if (dependency.name in dependencies && dependencies[dependency.name] !== version) {
      throw new Error(`发布依赖未对齐：${pkg.name} -> ${dependency.name}`);
    }
  }
  if (!pkg.target && Object.keys(dependencies).some((name) => name.startsWith('@keiko/native-'))) {
    throw new Error(`npm 业务包不得依赖旧原生安装包：${pkg.name}`);
  }
  if (pkg.name === 'keiko') {
    if (!manifest.bin || Object.keys(manifest.bin).length !== 1 ||
      typeof manifest.bin.keiko !== 'string' || manifest.bin.keiko.replace(/^\.\//, '') !== 'dist/cli.js') {
      throw new Error('keiko 业务包必须包含统一 CLI 入口 ./dist/cli.js');
    }
    if (!isDeepStrictEqual(manifest.keikoRelease ?? null, releaseNotes)) {
      throw new Error('keiko 归档内的发布说明与构建快照不一致');
    }
    // 内置指南与代码一同交付；只核对归档成员，不执行应用或 Skill。
    const { stdout: members } = await run('tar', ['-tf', file], { capture: true });
    const paths = new Set(members.split(/\r?\n/));
    const resources = ['dist/cli.js', 'dist/index.js', 'dist/web/index.html', 'dist/update-worker.mjs'];
    // 旧冻结业务归档没有文档入口，仍可装配；含入口的新版必须同时交付独立解析器与许可。
    if (paths.has('package/dist/infrastructure/attachment-document-reader.js')) {
      resources.push('dist/attachment-document-worker.mjs', 'dist/attachment-document-NOTICES.md');
    }
    for (const resource of resources) {
      if (!paths.has(`package/${resource}`)) throw new Error(`keiko 归档缺少运行资源：${resource}`);
    }
    for (const resource of ['SKILL.md', 'references/profile.md', 'references/memory.md', 'references/configuration.md']) {
      if (!paths.has(`package/skills/keiko-guide/${resource}`)) throw new Error(`keiko 归档缺少内置指南资源：${resource}`);
    }
    for (const role of ['global', 'agent', 'telemetry']) {
      for (const resource of ['0000_baseline.sql', 'meta/_journal.json']) {
        if (!paths.has(`package/drizzle/${role}/${resource}`)) throw new Error(`keiko 归档缺少 ${role} 迁移资源：${resource}`);
      }
    }
  }
  if (pkg.target) {
    const [platform, arch] = pkg.target.split('-');
    if (manifest.os?.length !== 1 || manifest.os[0] !== platform || manifest.cpu?.length !== 1 ||
      manifest.cpu[0] !== arch || (platform === 'linux' && (manifest.libc?.length !== 1 || manifest.libc[0] !== 'glibc'))) {
      throw new Error(`npm 归档的平台限制不正确：${pkg.name}`);
    }
  }
}

/** 构建、发布与导出共享排他锁；进程被强制杀死时保留锁，须确认无操作运行后人工移除。 */
export async function withReleaseLock(operation) {
  checkInterrupted();
  fs.mkdirSync(releaseRoot, { recursive: true });
  const lock = path.join(releaseRoot, 'operation.lock');
  let descriptor;
  try { descriptor = fs.openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`已有构建或发布操作；若进程已退出，请移除 ${lock} 后重试`);
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    return await operation();
  } finally {
    await stopChildren();
    fs.closeSync(descriptor);
    fs.rmSync(lock, { force: true });
  }
}

/** 转发中断并等待子进程退出，让失败路径清理锁与临时目录；不吞掉命令失败。 */
export async function main(label, operation) {
  const onSignal = (signal) => {
    interrupted = signal;
    interruption.abort();
    signalChildren(signal);
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try { await operation(); checkInterrupted(); }
  catch (error) { console.error(`${label}: ${error.message}`); process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1; }
  finally {
    await stopChildren();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

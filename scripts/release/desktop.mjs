import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import {
  repo,
  releaseRoot,
  releaseRecord,
  readJson,
  readReleaseVersion,
  run,
  runPnpm,
  releaseTag,
  withReleaseLock,
  main,
  checkToolchain,
  timed,
} from './common.mjs';
import { assertBusinessRecord, verifyBusinessInputs } from './record.mjs';
import { assembleServiceArtifacts } from './service.mjs';
import { sha256 } from './dependency-snapshot.mjs';
import { createTarArchive, distributionFiles, extractTarArchive } from './archive.mjs';
import { isKeikoDistributionManifest, isKeikoServiceBundleManifest } from '../../packages/protocol/src/gateway/distribution.ts';
import {
  KEIKO_DESKTOP_UPDATE_TARGETS,
  keikoDesktopUpdateArtifactName,
  readKeikoDesktopUpdatePublicKey,
} from '../../packages/protocol/src/desktop-update.ts';
import { DESKTOP_UPDATE_BUILD_RECORD, desktopFileDigest } from './desktop-updates.mjs';

const VALID_TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'];
const desktopDir = path.join(repo, 'apps/desktop');
const UPDATER_METADATA_PATTERN = /^(?:latest|alpha|beta|rc|next)(?:-[a-z0-9]+)*\.yml$/i;

/**
 * 判定 electron-builder 输出文件是否应纳入桌面发行目录：
 * - 剔除 builder-debug.yml 等非更新清单 .yml；
 * - 剔除无任何更新器消费的 *.dmg.blockmap；
 * - 其余 *.blockmap 仅在正式签名模式（可启用差分自动更新）下保留。
 * @param {string} filename 文件名
 * @param {{ signed: boolean }} options 签名状态
 */
export function shouldCollectDesktopArtifact(filename, { signed }) {
  if (/\.dmg\.blockmap$/i.test(filename)) return false;
  if (/\.blockmap$/i.test(filename)) return Boolean(signed);
  if (/\.yml$/i.test(filename)) return UPDATER_METADATA_PATTERN.test(filename);
  return /\.(?:dmg|zip|exe)$/i.test(filename);
}

/**
 * 根据目标平台与签名状态构造按需裁剪后的 electron-builder 目标覆写：
 * - macOS 无正式签名/公证时仅构建 dmg（跳过 181 MB zip），仍生成 latest-mac.yml 供版本检查；
 * - macOS 正式签名+公证时同时构建 dmg 与 zip，并关闭 dmg 的 blockmap/updateInfo（由 zip 负责自动更新）；
 * - Windows 无正式签名时关闭 differentialPackage（跳过无用的 .exe.blockmap 计算，仍生成 latest.yml）。
 * @param {{ isMac: boolean; hasMacOfficialCert: boolean; hasMacNotarize: boolean; hasWinOfficialCert: boolean }} options
 */
export function buildDesktopTargetOverrides({
  isMac,
  hasMacOfficialCert,
  hasMacNotarize,
  hasWinOfficialCert,
}) {
  if (isMac) {
    return {
      mac: {
        // 无正式证书时禁用自动搜索本机未知证书，交由 afterPack 执行确定性 ad-hoc 签名。
        ...(hasMacOfficialCert ? {} : { identity: null }),
        notarize: hasMacNotarize,
        target: hasMacNotarize ? [{ target: 'dmg' }, { target: 'zip' }] : [{ target: 'dmg' }],
      },
      ...(hasMacNotarize ? { dmg: { writeUpdateInfo: false } } : {}),
    };
  }
  return {
    ...(hasWinOfficialCert ? {} : { nsis: { differentialPackage: false } }),
  };
}

/**
 * 基于 `apps/desktop/electron-builder.yml` 显式合并运行时配置，避免使用 `extends` 时被
 * `electron-builder` 的 `deepAssign` 拼接 `mac.target` / `extraResources` 等数组，
 * 导致未签名 macOS 仍误构建 zip 及冗余 blockmap。
 * @param {Record<string, any>} baseConfig 解析后的 `electron-builder.yml` 基础配置
 * @param {{ version: string; outputDir: string; serviceResource: { from: string; to: string }; updateHelper?: { from: string; to: string }; channel: string; isMac: boolean; hasMacOfficialCert: boolean; hasMacNotarize: boolean; hasWinOfficialCert: boolean }} options
 */
export function buildDesktopRuntimeConfig(baseConfig, {
  version,
  outputDir,
  serviceResource,
  updateHelper,
  channel,
  isMac,
  hasMacOfficialCert,
  hasMacNotarize,
  hasWinOfficialCert,
}) {
  const overrides = buildDesktopTargetOverrides({
    isMac,
    hasMacOfficialCert,
    hasMacNotarize,
    hasWinOfficialCert,
  });
  const baseResources = Array.isArray(baseConfig.extraResources) ? baseConfig.extraResources : [];
  return {
    ...baseConfig,
    extraMetadata: {
      ...baseConfig.extraMetadata,
      version,
    },
    directories: {
      ...baseConfig.directories,
      output: outputDir,
    },
    extraResources: [...baseResources, serviceResource, ...(updateHelper ? [updateHelper] : [])],
    ...(overrides.mac ? { mac: { ...baseConfig.mac, ...overrides.mac } } : {}),
    ...(overrides.dmg ? { dmg: { ...baseConfig.dmg, ...overrides.dmg } } : {}),
    ...(overrides.nsis ? { nsis: { ...baseConfig.nsis, ...overrides.nsis } } : {}),
    publish: {
      provider: 'github',
      owner: 'newrankcn',
      repo: 'keiko',
      channel: channel === 'stable' ? 'latest' : channel,
    },
  };
}

/**
 * 解析命令行选项；应用版本只读根 package.json 并校验六个业务包一致，不回写版本号。
 */
function parseOptions(args) {
  const version = readReleaseVersion();
  const tag = releaseTag(version);
  const options = {
    version,
    channel: tag === 'latest' ? 'stable' : tag,
    source: 'github',
    target: undefined,
  };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`缺少参数值：${flag}`);
    if (flag === '--target') options.target = value;
    else if (flag === '--channel') options.channel = value === 'latest' ? 'stable' : value;
    else if (flag === '--source') options.source = value;
    else throw new Error(`未知选项：${flag}`);
  }
  if (!VALID_TARGETS.includes(options.target)) {
    throw new Error('用法：pnpm release:desktop --target <darwin-arm64|darwin-x64|win32-x64|win32-arm64>');
  }
  const isMac = options.target.startsWith('darwin-');
  if ((isMac && process.platform !== 'darwin') || (!isMac && process.platform !== 'win32')) {
    throw new Error(`桌面目标 ${options.target} 必须在对应操作系统（${isMac ? 'macOS' : 'Windows'}）上构建。`);
  }
  if (!['stable', 'beta', 'alpha'].includes(options.channel)) {
    throw new Error(`不支持的桌面渠道：${options.channel}`);
  }
  if (!['github', 'newrankcn'].includes(options.source)) {
    throw new Error(`不支持的默认发行源：${options.source}`);
  }
  return options;
}

/** 确保对应目标的固定完整服务包已装配就绪；缺失时按需装配，存在则校验后复用。 */
async function ensureServiceTarget(record, target) {
  const selected = record.services?.find((item) => item.target === target);
  const relative = `bundles/${record.version}/${target}`;
  const directory = path.join(releaseRoot, relative);
  const filename = `keiko-${record.version}-${target}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
  if (selected && selected.directory === relative && ['manifest.json', filename, 'SHA256SUMS'].every((f) => fs.existsSync(path.join(directory, f)))) {
    console.log(`复用已装配服务包：${target}`);
    return;
  }
  console.log(`自动装配桌面所需的服务包：${target}`);
  await checkToolchain();
  await timed('桌面所需服务包装配', () => assembleServiceArtifacts(record, [target]));
}

/** 校验并将固定服务包解压到临时目录，供 electron-builder 的 extraResources 嵌入。 */
async function stageVerifiedServiceBundle(record, target, destination) {
  assertBusinessRecord(record);
  const selected = record.services?.find((item) => item.target === target);
  if (!selected || selected.directory !== `bundles/${record.version}/${target}`) {
    throw new Error(`未找到已装配的服务目标记录：${target}`);
  }
  const directory = path.join(releaseRoot, selected.directory);
  const manifestBytes = fs.readFileSync(path.join(directory, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (
    !isKeikoDistributionManifest(manifest) ||
    manifest.kind !== 'service' ||
    manifest.target !== target ||
    manifest.serviceVersion !== record.version ||
    sha256(manifestBytes) !== selected.manifestSha256 ||
    manifest.sourceSha256 !== record.source.sha256 ||
    manifest.businessSha256 !== record.businessSha256 ||
    manifest.dependencySnapshotSha256 !== record.production.snapshot.sha256
  ) {
    throw new Error('固定服务清单与业务构建记录不符，请重新执行 pnpm build。');
  }
  const artifact = manifest.artifacts[0];
  const archive = path.join(directory, path.basename(artifact.path));
  const content = fs.readFileSync(archive);
  if (content.length !== artifact.size || sha256(content) !== artifact.sha256) {
    throw new Error('固定服务归档完整性校验失败。');
  }
  await extractTarArchive(archive, destination);
  const bundle = readJson(path.join(destination, 'keiko-service.json'));
  if (!isKeikoServiceBundleManifest(bundle) || bundle.serviceVersion !== record.version || bundle.target !== target) {
    throw new Error('解包后的服务描述与目标不符。');
  }
  const actualFiles = distributionFiles(destination).filter((file) => file.path !== 'keiko-service.json');
  if (JSON.stringify(actualFiles) !== JSON.stringify(bundle.files)) {
    throw new Error('服务完整包文件清单与实际内容不符。');
  }
}

/** 读取同次打包的最终应用；Mac 归档须包含已签完的 bundle，不能重签或复用另一份输出。 */
async function collectDesktopUpdate({ options, builderOut, outputDir, isMac, signingMode, key }) {
  const name = isMac ? 'Keiko.app' : 'Keiko.exe';
  const directories = fs.readdirSync(builderOut, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(builderOut, entry.name, name)));
  if (directories.length !== 1) throw new Error(`预期同次打包只生成一份 ${name}。`);
  const unpackedDir = path.join(builderOut, directories[0].name);
  const installedApp = isMac ? path.join(unpackedDir, name) : unpackedDir;
  const resources = path.join(installedApp, isMac ? 'Contents/Resources' : 'resources');
  const identity = readJson(path.join(resources, 'desktop-build-meta.json'));
  if (identity.appVersion !== options.version || identity.target !== options.target ||
      identity.channel !== options.channel || identity.signingMode !== signingMode) {
    throw new Error('桌面更新目标与实际打包信息不匹配。');
  }
  const file = keikoDesktopUpdateArtifactName(options.version, options.target);
  const destination = path.join(outputDir, file);
  if (isMac) {
    // Electron framework 内有相对符号链接，不能使用只接收普通文件的服务包归档器。
    await run('/usr/bin/tar', ['-czf', destination, '--disable-copyfile', '--no-xattrs', '--no-acls', '--no-fflags',
      '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '-C', unpackedDir, name]);
  }
  const installSize = directoryFileBytes(installedApp) + (isMac ? 0 : fs.statSync(path.join(resources, 'service.tar')).size);
  const asset = { file, size: fs.statSync(destination).size, sha256: await desktopFileDigest(destination) };
  fs.writeFileSync(path.join(outputDir, DESKTOP_UPDATE_BUILD_RECORD), `${JSON.stringify({
    version: options.version,
    channel: options.channel,
    target: options.target,
    keySha256: sha256(key.export({ type: 'spki', format: 'der' })),
    artifact: { ...asset, signingMode, installSize },
  })}\n`);
  return asset;
}

function directoryFileBytes(directory) {
  let bytes = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) bytes += directoryFileBytes(target);
    else if (entry.isFile()) bytes += fs.statSync(target).size;
    else if (!entry.isSymbolicLink()) throw new Error('桌面候选包含不支持的文件类型。');
  }
  return bytes;
}

/**
 * 标准 Electron 桌面打包流程（基于 electron-vite + electron-builder）：
 * - 复用固定完整服务包作为 extraResources/service；
 * - 无证书时自动 ad-hoc 签（macOS）或未签名打 NSIS（Windows）；
 * - 注入标准证书环境变量（CSC_LINK / CSC_KEY_PASSWORD / APPLE_ID 等）后自动正式签名与公证；
 * - 输出安装器、electron-updater 元数据和已启用的独立更新产物到 release/desktop/<version>/<target>/。
 */
async function buildDesktop(options) {
  const configuredKey = process.env.KEIKO_DESKTOP_UPDATE_PUBLIC_KEY?.trim();
  const key = configuredKey && KEIKO_DESKTOP_UPDATE_TARGETS.includes(options.target)
    ? readKeikoDesktopUpdatePublicKey(configuredKey) : null;
  if (key && options.channel !== (releaseTag(options.version) === 'latest' ? 'stable' : releaseTag(options.version))) {
    throw new Error('桌面独立更新通道必须与发版版本一致。');
  }
  const publicKey = key ? key.export({ type: 'spki', format: 'pem' }) : '';
  if (!fs.existsSync(releaseRecord)) {
    throw new Error('缺少固定业务构建记录，请先执行 pnpm build。');
  }
  const record = readJson(releaseRecord);
  if (record?.version !== options.version) {
    throw new Error(`桌面版本 ${options.version} 与固定业务构建版本 ${record?.version ?? '未知'} 不一致；请先执行 pnpm build。`);
  }
  await verifyBusinessInputs(record);
  await ensureServiceTarget(record, options.target);

  // 按拓扑顺序先编译 @keiko/desktop 及其工作区依赖（如 @keiko/protocol），避免干净工作区缺少 dist/ 产物与类型声明。
  await timed('编译 @keiko/desktop', () => runPnpm(['--filter', '@keiko/desktop...', '-r', 'run', 'build'], {
    cwd: repo,
    env: { KEIKO_DESKTOP_UPDATE_PUBLIC_KEY: publicKey },
  }));

  const work = fs.mkdtempSync(path.join(releaseRoot, '.desktop-electron-'));
  const stagedService = path.join(work, 'service');
  const builderOut = path.join(work, 'dist-release');
  try {
    await timed('解包并核验随附服务包', () => stageVerifiedServiceBundle(record, options.target, stagedService));

    const [platform, arch] = options.target.split('-');
    const isMac = platform === 'darwin';
    const hasMacOfficialCert = isMac && Boolean(process.env.CSC_LINK || process.env.CSC_NAME);
    const hasMacNotarize = hasMacOfficialCert && Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID);
    const hasWinOfficialCert = !isMac && Boolean(process.env.CSC_LINK || process.env.WIN_CSC_LINK);
    const isSignedDesktop = isMac ? hasMacNotarize : hasWinOfficialCert;
    const updateHelper = key && isMac && !isSignedDesktop
      ? await timed('构建 macOS 一次性更新助手', async () => {
          const destination = path.join(work, 'keiko-mac-updater');
          await run('/usr/bin/xcrun', ['clang', '-arch', arch, '-mmacosx-version-min=12.0', '-O2',
            path.join(desktopDir, 'macos', 'update-helper.c'), '-o', destination]);
          await run('/usr/bin/codesign', ['--force', '--sign', '-', destination]);
          return { from: destination, to: 'keiko-mac-updater' };
        })
      : undefined;

    // Windows NSIS 默认先将 app-64.7z 解压到临时目录再 CopyFiles 二次拷贝；
    // 将随附服务包打包为单个未压缩 service.tar（交由外层 7z 一次固实压缩），
    // 安装时由 build/installer.nsh 一次直接解压至 resources/service，消除小文件二次拷贝与临时目录删除开销。
    const serviceResource = isMac
      ? { from: stagedService, to: 'service' }
      : await timed('归档 Windows 随附服务包 (service.tar)', async () => {
          const serviceTar = path.join(work, 'service.tar');
          await createTarArchive(stagedService, serviceTar, { compress: false });
          return { from: serviceTar, to: 'service.tar' };
        });

    // 直接解析基础配置并显式合并，避免 `extends` 触发 deepAssign 数组拼接导致目标裁剪失效。
    const runtimeConfigPath = path.join(work, 'electron-builder.runtime.json');
    const baseConfig = YAML.parse(fs.readFileSync(path.join(desktopDir, 'electron-builder.yml'), 'utf8'));
    if (!baseConfig || typeof baseConfig !== 'object' || Array.isArray(baseConfig)) {
      throw new Error('无法解析 apps/desktop/electron-builder.yml 基础配置。');
    }
    const runtimeConfig = buildDesktopRuntimeConfig(baseConfig, {
      version: options.version,
      outputDir: builderOut,
      serviceResource,
      updateHelper,
      channel: options.channel,
      isMac,
      hasMacOfficialCert,
      hasMacNotarize,
      hasWinOfficialCert,
    });
    fs.writeFileSync(runtimeConfigPath, `${JSON.stringify(runtimeConfig, null, 2)}\n`, 'utf8');

    const builderArgs = [
      'exec',
      'electron-builder',
      isMac ? '--mac' : '--win',
      arch === 'arm64' ? '--arm64' : '--x64',
      '--config',
      runtimeConfigPath,
      '--publish',
      'never',
    ];

    const builderEnv = {
      KEIKO_DESKTOP_CHANNEL: options.channel,
      KEIKO_DESKTOP_SOURCE: options.source,
      KEIKO_DESKTOP_UPDATE_PUBLIC_KEY: publicKey,
    };

    await timed(`Electron 打包 (${options.target})`, () =>
      runPnpm(builderArgs, { cwd: desktopDir, env: builderEnv }),
    );

    const outputDir = path.join(repo, 'release', 'desktop', options.version, options.target);
    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });

    const copied = [];
    for (const entry of fs.readdirSync(builderOut, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!shouldCollectDesktopArtifact(entry.name, { signed: isSignedDesktop })) continue;
      const src = path.join(builderOut, entry.name);
      const dst = path.join(outputDir, entry.name);
      fs.copyFileSync(src, dst);
      copied.push({ file: entry.name, size: fs.statSync(dst).size, sha256: await desktopFileDigest(dst) });
    }
    if (copied.length === 0) {
      throw new Error('electron-builder 未生成任何桌面安装包产物。');
    }

    const signingStatus = isSignedDesktop ? 'signed' : 'unsigned';
    if (key) {
      const asset = await timed('核对桌面独立更新产物', () =>
        collectDesktopUpdate({ options, builderOut, outputDir, isMac, signingMode: signingStatus, key }),
      );
      if (isMac) copied.push(asset);
    }

    const sums = copied
      .sort((a, b) => a.file.localeCompare(b.file))
      .map((item) => `${item.sha256}  ${item.file}\n`)
      .join('');
    fs.writeFileSync(path.join(outputDir, 'SHA256SUMS'), sums, 'utf8');

    console.log(`桌面产物已生成：${outputDir}（${signingStatus}，共 ${copied.length} 个文件）；未自动上传或发布。`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:desktop', async () => {
    const parsed = parseOptions(process.argv.slice(2));
    await withReleaseLock(async () => buildDesktop(parsed));
  });
}

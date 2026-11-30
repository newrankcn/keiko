import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repo, releaseRoot, releaseRecord, readJson, readReleaseVersion, run, releaseTag, withReleaseLock, main, checkInterrupted, checkToolchain, timed } from './common.mjs';
import { assertBusinessRecord, verifyBusinessInputs } from './record.mjs';
import { assembleServiceArtifacts } from './service.mjs';
import { sha256, jsonBytes } from './dependency-snapshot.mjs';
import { distributionFiles, extractTarArchive, createZipArchive, commitDistributionOutputs } from './archive.mjs';
import {
  DEFAULT_KEIKO_DISTRIBUTION_SOURCE, keikoDistributionDirectory,
  isKeikoDistributionManifest, isKeikoServiceBundleManifest,
} from '../../packages/protocol/src/gateway/distribution.ts';
import { assertTargetBinary } from './node-runtime.mjs';
import { stageDistributionExport } from './distribution-export.mjs';

const targets = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'];
const defaultSource = DEFAULT_KEIKO_DISTRIBUTION_SOURCE;
// 源码摘要与快照复制共用排除规则，避免本机依赖链接或构建缓存进入发行输入。
const excludedSourceNames = new Set(['node_modules', 'bin', 'obj', '.vs']);
const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** 应用版本只读根 package.json 并校验六个业务包一致；缺少服务目标时按需装配，不修改版本或重新编译业务代码。 */
function options(args) {
  const value = { appVersion: readReleaseVersion(), source: defaultSource };
  const tag = releaseTag(value.appVersion);
  value.channel = tag === 'latest' ? 'stable' : tag;
  const names = { '--target': 'target', '--source': 'source', '--channel': 'channel', '--sign-identity': 'signIdentity',
    '--notary-profile': 'notaryProfile', '--windows-certificate': 'certificate', '--iscc': 'iscc' };
  for (let index = 0; index < args.length; index++) {
    const key = names[args[index]], argument = args[++index];
    if (!key || !argument || argument.startsWith('--') || value[key] && !['source', 'channel'].includes(key)) throw new Error('无效或重复桌面打包选项');
    value[key] = argument;
  }
  if (!targets.includes(value.target)) throw new Error('用法：pnpm release:desktop --target <darwin-arm64|darwin-x64|win32-x64|win32-arm64>；应用版本读取根 package.json');
  const source = new URL(value.source);
  if (/[\u0000-\u0020\\%]/.test(value.source) || source.protocol !== 'https:' || source.username || source.password || source.search || source.hash) throw new Error('桌面发行源须为无凭据 HTTPS 静态根');
  value.source = source.href.replace(/\/+$/, '') + '/';
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(value.channel)) throw new Error('桌面渠道无效');
  if (value.channel === 'latest') value.channel = 'stable';
  const mac = value.target.startsWith('darwin-');
  if ((mac && process.platform !== 'darwin') || (!mac && process.platform !== 'win32')) throw new Error('桌面包须在对应操作系统原生构建，不与服务发版绑定');
  if (mac && Boolean(value.signIdentity) !== Boolean(value.notaryProfile)) throw new Error('正式 macOS 签名须同时提供 --sign-identity 与 --notary-profile；省略两者明确输出 unsigned');
  if (mac && value.certificate || !mac && (value.signIdentity || value.notaryProfile)) throw new Error('签名选项与目标平台不符');
  if (value.certificate && !/^[a-fA-F0-9]{40}$/.test(value.certificate)) throw new Error('Windows 证书须为已安装证书的 SHA-1 指纹，不接受私钥或密码');
  return value;
}

/** 在服务装配前按工程 global.json 只读解析 SDK，避免准备服务包后才发现版本不可用。 */
async function checkWindowsDesktopSdk() {
  const cwd = path.join(repo, 'apps/desktop/windows');
  const minimum = readJson(path.join(cwd, 'global.json')).sdk.version;
  let result;
  try {
    result = await run('dotnet', ['--version'], { cwd, capture: true, allowFailure: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Windows 桌面打包未找到 dotnet，请确认已安装 ${minimum} 或更高的正式版 .NET SDK；运行时不能代替 SDK。`);
  }
  if (result.status !== 0) {
    throw new Error(`Windows 桌面 SDK 预检失败：工程接受 ${minimum} 或更高的正式版 .NET SDK，允许跨主/次版本。请用 dotnet --list-sdks 核对；运行时不能代替 SDK。`);
  }
  console.log(`Windows 桌面 SDK：${result.stdout.trim()}`);
}

/** 记录本次宿主与打包源码摘要，用于产物溯源及复制期间的一致性核对。 */
function hostIdentity(root = repo) {
  const files = [];
  const visit = (relative) => {
    for (const name of fs.readdirSync(path.join(root, 'apps/desktop', relative)).sort()) {
      if (excludedSourceNames.has(name)) continue;
      const member = path.posix.join(relative, name), absolute = path.join(root, 'apps/desktop', member), stat = fs.lstatSync(absolute);
      if (stat.isDirectory()) visit(member);
      else if (stat.isFile()) files.push({ path: `apps/desktop/${member}`, sha256: sha256(fs.readFileSync(absolute)) });
      else throw new Error(`桌面源码不接受链接或特殊文件：${member}`);
    }
  };
  visit('');
  return sha256(jsonBytes([...files,
    { path: 'scripts/release/desktop.mjs', sha256: sha256(fs.readFileSync(path.join(root, 'scripts/release/desktop.mjs'))) }]));
}

/** 在桌面构建持有的发行锁内补齐所选服务目标；完整目标交由嵌入阶段校验后复用，不吞掉损坏错误。 */
async function ensureServiceInput(record, target) {
  const selected = record.services?.find((item) => item.target === target);
  const relative = `bundles/${record.version}/${target}`;
  if (selected && selected.directory !== relative) throw new Error('构建记录中的服务目标路径无效');
  const directory = path.join(releaseRoot, relative);
  const filename = `keiko-${record.version}-${target}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
  if (selected && ['manifest.json', filename, 'SHA256SUMS'].every((name) => fs.existsSync(path.join(directory, name)))) {
    console.log(`复用所选服务目标，嵌入前核验完整性：${target}`);
    return;
  }
  console.log(`所选服务目标尚未准备完整，自动装配：${target}`);
  await checkToolchain();
  await timed('桌面所需服务包装配', () => assembleServiceArtifacts(record, [target]));
}

/** 消费固定完整服务包；核验来源、资源及宿主所需的自动连接入口，拒绝复用不兼容的旧业务构建。 */
async function serviceInput(record, target, destination) {
  assertBusinessRecord(record);
  const selected = record.services?.find((item) => item.target === target);
  if (!selected || selected.directory !== `bundles/${record.version}/${target}`) throw new Error('所选服务目标尚未准备完成或记录路径无效');
  const directory = path.join(releaseRoot, selected.directory);
  const manifestBytes = fs.readFileSync(path.join(directory, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  if (!isKeikoDistributionManifest(manifest) || manifest.kind !== 'service' || manifest.target !== target || manifest.serviceVersion !== record.version ||
    sha256(manifestBytes) !== selected.manifestSha256 || manifest.sourceSha256 !== record.source.sha256 ||
    manifest.businessSha256 !== record.businessSha256 || manifest.dependencySnapshotSha256 !== record.production.snapshot.sha256) throw new Error('固定服务清单与业务构建身份不符');
  const artifact = manifest.artifacts[0];
  const archive = path.join(directory, path.basename(artifact.path));
  const content = fs.readFileSync(archive);
  if (content.length !== artifact.size || sha256(content) !== artifact.sha256) throw new Error('固定服务完整包摘要不符');
  const sums = `${artifact.sha256}  ${path.basename(artifact.path)}\n${selected.manifestSha256}  manifest.json\n`;
  if (fs.readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8') !== sums) throw new Error('固定服务摘要清单不符');
  await extractTarArchive(archive, destination);
  const bundle = readJson(path.join(destination, 'keiko-service.json'));
  if (!isKeikoServiceBundleManifest(bundle) || bundle.serviceVersion !== record.version || bundle.target !== target ||
    bundle.sourceSha256 !== manifest.sourceSha256 || bundle.businessSha256 !== manifest.businessSha256 ||
    bundle.dependencySnapshotSha256 !== manifest.dependencySnapshotSha256) throw new Error('包内服务身份不符');
  if (JSON.stringify(distributionFiles(destination).filter((file) => file.path !== 'keiko-service.json')) !== JSON.stringify(bundle.files)) throw new Error('服务完整包文件清单与实际内容不符');
  const required = ['app/dist/infrastructure/desktop-context.js', 'app/dist/transport/http/routes/browser-authorization.js', 'app/dist/update-worker.mjs'];
  if (required.some((relative) => !bundle.files.some((file) => file.path === relative)) ||
    !fs.readFileSync(path.join(destination, bundle.cli), 'utf8').includes('__desktop-console') ||
    !fs.readFileSync(path.join(destination, 'app/dist/transport/http/server.js'), 'utf8').includes('registerBrowserAuthorizationRoutes')) {
    throw new Error('固定服务构建缺少桌面自动连接入口或独立协调器，请先执行 pnpm build，再重新打包桌面');
  }
  return { manifest, bundle };
}

async function buildMac(value, record, work, identity, sourceRoot) {
  const app = path.join(work, 'application/Keiko.app');
  const resources = path.join(app, 'Contents/Resources');
  const executable = path.join(app, 'Contents/MacOS/Keiko');
  const { manifest, bundle } = await serviceInput(record, value.target, path.join(resources, 'service'));
  // 图标随私有源码快照复制，在 APP 签名前纳入资源封存。
  for (const name of ['Keiko.icns', 'TrayIcon.png', 'TrayIcon@2x.png']) {
    fs.copyFileSync(path.join(sourceRoot, 'apps/desktop/assets/macos', name), path.join(resources, name));
  }
  const minimum = macOSMinimum(fs.readFileSync(path.join(resources, 'service', bundle.node.path)));
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  await run('swiftc', ['-O', '-swift-version', '5', '-target', `${value.target.endsWith('arm64') ? 'arm64' : 'x86_64'}-apple-macosx${minimum}`,
    '-framework', 'AppKit', path.join(sourceRoot, 'apps/desktop/macos/Keiko.swift'), '-o', executable]);
  assertTargetBinary(executable, value.target);
  const description = desktopDescription(value, record, identity, { kind: 'system', minimumSystemVersion: minimum });
  fs.writeFileSync(path.join(resources, 'keiko-desktop.json'), jsonBytes(description));
  fs.writeFileSync(path.join(app, 'Contents/Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    '<key>CFBundleIdentifier</key><string>cn.newrank.keiko.desktop</string><key>CFBundleName</key><string>Keiko</string>' +
    '<key>CFBundleExecutable</key><string>Keiko</string><key>CFBundlePackageType</key><string>APPL</string>' +
    '<key>CFBundleIconFile</key><string>Keiko.icns</string>' +
    '<key>CFBundleShortVersionString</key><string>' + xml(value.appVersion.split('-')[0]) + '</string>' +
    '<key>CFBundleVersion</key><string>' + xml(value.appVersion.split('-')[0]) + '</string>' +
    '<key>LSMinimumSystemVersion</key><string>' + minimum + '</string><key>LSUIElement</key><true/></dict></plist>');
  // 先签随附 Mach-O，再重建服务文件摘要；最后签 APP 封存资源，避免签名后摘要失效。
  for (const file of bundle.files) {
      const absolute = path.join(resources, 'service', file.path);
      const header = fs.readFileSync(absolute).subarray(0, 4);
      if (header.length !== 4 || header.readUInt32LE() !== 0xfeedfacf) continue;
      await run('codesign', ['--force', ...(value.signIdentity ? ['--options', 'runtime', '--timestamp'] : []), '--sign', value.signIdentity ?? '-',
        ...(file.path === bundle.node.path ? ['--entitlements', path.join(sourceRoot, 'apps/desktop/macos/node.entitlements.plist')] : []), absolute]);
  }
  bundle.files = distributionFiles(path.join(resources, 'service')).filter((file) => file.path !== 'keiko-service.json');
  fs.writeFileSync(path.join(resources, 'service/keiko-service.json'), jsonBytes(bundle));
  if (value.signIdentity) {
    await run('codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', value.signIdentity, app]);
    const notary = path.join(work, 'notary.zip'); createZipArchive(path.dirname(app), notary);
    await run('xcrun', ['notarytool', 'submit', notary, '--keychain-profile', value.notaryProfile, '--wait']);
    await run('xcrun', ['stapler', 'staple', app]);
  } else await run('codesign', ['--force', '--sign', '-', app]);
  await verifyMacPackagedApplication(app, Boolean(value.signIdentity));
  const output = path.join(work, 'output'); fs.mkdirSync(output);
  const zip = `Keiko-${value.appVersion}-${value.target}.zip`;
  createZipArchive(path.dirname(app), path.join(output, zip));
  // 最终更新归档只保存普通文件；必须以实际解压结果证明签名资源和公证票据未在归档时丢失。
  const roundtrip = path.join(work, 'zip-verification');
  await run('/usr/bin/ditto', ['-x', '-k', path.join(output, zip), roundtrip]);
  if (JSON.stringify(distributionFiles(roundtrip)) !== JSON.stringify(distributionFiles(path.dirname(app)))) {
    throw new Error('macOS 更新归档往返后的文件内容或执行位不一致');
  }
  await verifyMacPackagedApplication(path.join(roundtrip, 'Keiko.app'), Boolean(value.signIdentity));
  const disk = path.join(work, 'disk'); fs.mkdirSync(disk);
  const diskApplication = path.join(disk, 'Keiko.app');
  fs.cpSync(app, diskApplication, { recursive: true });
  await verifyMacPackagedApplication(diskApplication, Boolean(value.signIdentity));
  fs.symlinkSync('/Applications', path.join(disk, 'Applications'));
  const dmg = `Keiko-${value.appVersion}-${value.target}.dmg`;
  await run('hdiutil', ['create', '-volname', 'Keiko', '-srcfolder', disk, '-ov', '-format', 'UDZO', path.join(output, dmg)]);
  if (value.signIdentity) {
    await run('codesign', ['--timestamp', '--sign', value.signIdentity, path.join(output, dmg)]);
    await run('xcrun', ['notarytool', 'submit', path.join(output, dmg), '--keychain-profile', value.notaryProfile, '--wait']);
    await run('xcrun', ['stapler', 'staple', path.join(output, dmg)]);
    await run('codesign', ['--verify', '--strict', path.join(output, dmg)]);
    await run('xcrun', ['stapler', 'validate', path.join(output, dmg)]);
  }
  await run('hdiutil', ['verify', path.join(output, dmg)]);
  let certificateSha256;
  if (value.signIdentity) {
    const prefix = path.join(work, 'signing-certificate-');
    await run('codesign', ['--display', '--extract-certificates', prefix, app]);
    certificateSha256 = sha256(fs.readFileSync(prefix + '0'));
  }
  return { output, manifest, certificateSha256, hostRuntime: description.hostRuntime, artifacts: [artifact(value, output, dmg, ['install']), artifact(value, output, zip, ['update'])] };
}

/** 在原件、最终 ZIP 解出件及 DMG 输入副本上核验封存；正式发行还须携带有效公证票据。 */
async function verifyMacPackagedApplication(application, signed) {
  await run('codesign', ['--verify', '--deep', '--strict', application]);
  if (signed) await run('xcrun', ['stapler', 'validate', application]);
}

async function buildWindows(value, record, work, identity, sourceRoot) {
  const payload = path.join(work, 'application');
  const { manifest } = await serviceInput(record, value.target, path.join(payload, 'resources/service'));
  const hostRuntime = { kind: 'dotnet', version: '10.0.0' };
  fs.writeFileSync(path.join(payload, 'resources/keiko-desktop.json'), jsonBytes(desktopDescription(value, record, identity, hostRuntime)));
  const packages = path.join(work, 'nuget');
  await run('dotnet', ['publish', path.join(sourceRoot, 'apps/desktop/windows/Keiko.csproj'), '-c', 'Release',
    '-r', value.target === 'win32-arm64' ? 'win-arm64' : 'win-x64', '--self-contained', 'true', '-o', payload,
    `-p:BaseIntermediateOutputPath=${path.join(work, 'obj')}${path.sep}`, `-p:BaseOutputPath=${path.join(work, 'bin')}${path.sep}`,
    `-p:RestorePackagesPath=${packages}`],
    { cwd: path.join(sourceRoot, 'apps/desktop/windows') });
  // 自包含运行时的许可不一定自动进入 publish 输出，显式保留包根的许可/第三方声明。
  for (const name of ['microsoft.netcore.app.runtime', 'microsoft.windowsdesktop.app.runtime']) {
    const packageRoot = path.join(packages, `${name}.${value.target === 'win32-arm64' ? 'win-arm64' : 'win-x64'}`, hostRuntime.version);
    const notices = fs.readdirSync(packageRoot).filter((name) => /^(?:license(?:\.txt)?|thirdpartynotices(?:\.txt)?)$/i.test(name));
    if (!notices.some((name) => /^license/i.test(name))) throw new Error(`自包含运行时缺少许可：${name}`);
    const destination = path.join(payload, 'licenses', name); fs.mkdirSync(destination, { recursive: true });
    for (const file of notices) fs.copyFileSync(path.join(packageRoot, file), path.join(destination, file));
  }
  assertTargetBinary(path.join(payload, 'Keiko.exe'), value.target);
  if (value.certificate) for (const name of ['Keiko.exe']) {
    await run('signtool.exe', ['sign', '/sha1', value.certificate, '/fd', 'SHA256', '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256', path.join(payload, name)]);
  }
  const hostFiles = { schemaVersion: 1, appVersion: value.appVersion, hostSourceSha256: identity,
    files: distributionFiles(payload).filter((file) => !file.path.startsWith('resources/service/')) };
  const hostFilesBytes = jsonBytes(hostFiles);
  fs.writeFileSync(path.join(payload, 'resources/keiko-desktop-files.json'), hostFilesBytes);
  const output = path.join(work, 'output'); fs.mkdirSync(output);
  await run(value.iscc ?? 'ISCC.exe', ['/Q', `/DAppVersion=${value.appVersion}`, `/DTargetArch=${value.target.split('-')[1]}`,
    `/DSourceDir=${payload}`, `/DOutputPath=${output}`,
    ...(value.certificate ? [`/DSignCertificate=${value.certificate}`, `/Skeiko=signtool.exe sign /sha1 ${value.certificate} /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $f`] : []),
    path.join(sourceRoot, 'apps/desktop/windows/installer.iss')]);
  const exe = `Keiko-${value.appVersion}-${value.target}-setup.exe`;
  if (value.certificate) {
    await run('signtool.exe', ['verify', '/pa', path.join(output, exe)]);
  }
  let certificateSha256;
  if (value.certificate) {
    const quote = (text) => "'" + text.replace(/'/g, "''") + "'";
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $hash=[Security.Cryptography.SHA256]::Create(); " +
      '$a=Get-AuthenticodeSignature -LiteralPath ' + quote(path.join(output, exe)) + '; ' +
      '$b=Get-AuthenticodeSignature -LiteralPath ' + quote(path.join(payload, 'Keiko.exe')) + '; ' +
      "if($a.Status -ne 'Valid' -or $b.Status -ne 'Valid' -or $a.SignerCertificate.Thumbprint -ne $b.SignerCertificate.Thumbprint){throw 'Desktop signing mismatch'}; " +
      "[BitConverter]::ToString($hash.ComputeHash($a.SignerCertificate.RawData)).Replace('-','').ToLowerInvariant()"], { capture: true });
    certificateSha256 = stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(certificateSha256)) throw new Error('桌面签名证书摘要无效');
  }
  return { output, manifest, certificateSha256, hostFilesSha256: sha256(hostFilesBytes), hostRuntime,
    artifacts: [artifact(value, output, exe, ['install', 'update'])] };
}

function desktopDescription(value, record, identity, hostRuntime) {
  return { schemaVersion: 1, kind: 'desktop', appVersion: value.appVersion, serviceVersion: record.version, hostSourceSha256: identity,
    hostRuntime, target: value.target, controlProtocol: { minimum: 1, maximum: 1 }, serviceDirectory: 'service', source: value.source, channel: value.channel };
}
function artifact(value, output, name, purpose) {
  const bytes = fs.readFileSync(path.join(output, name));
  return { path: `${keikoDistributionDirectory(value.appVersion, value.target)}/${name}`, size: bytes.length, sha256: sha256(bytes), purpose };
}
/** APP 的最低系统版本取宿主与随附 Node 的较高值，不能仅按 Swift 代码声明低版本支持。 */
function macOSMinimum(bytes) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf) throw new Error('Node 不是受支持的 64 位 Mach-O');
  let minimum = 12 << 16, offset = 32;
  for (let index = 0; index < bytes.readUInt32LE(16); index++) {
    if (offset + 8 > bytes.length) throw new Error('Node Mach-O load command 越界');
    const command = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > bytes.length) throw new Error('Node Mach-O load command 无效');
    if (command === 0x32 && size >= 24) minimum = Math.max(minimum, bytes.readUInt32LE(offset + 12));
    if (command === 0x24 && size >= 16) minimum = Math.max(minimum, bytes.readUInt32LE(offset + 8));
    offset += size;
  }
  return `${minimum >>> 16}.${minimum >>> 8 & 255}.${minimum & 255}`;
}

function signingIdentity(value) {
  return value.signIdentity || value.certificate ? sha256(Buffer.from(value.signIdentity ?? value.certificate.toLowerCase())) : undefined;
}

/** 校验应用与固定业务版本一致后重新打包；产物及渠道一起替换，失败保留旧内容，不上传或修改版本号。 */
async function build(value) {
  if (!fs.existsSync(releaseRecord)) throw new Error('缺少通用业务构建记录，请先执行 pnpm build，或转交已完成的 .keiko-release/ 固定输入');
  const record = readJson(releaseRecord);
  if (record?.version !== value.appVersion) {
    throw new Error(`桌面应用版本 ${value.appVersion} 与固定业务构建版本 ${record?.version ?? '未知'} 不一致；请先执行 pnpm build，不能把旧服务打包为新版应用`);
  }
  await verifyBusinessInputs(record);
  if (value.target.startsWith('win32-')) await checkWindowsDesktopSdk();
  const identity = hostIdentity();
  const destination = path.join(repo, 'release', keikoDistributionDirectory(value.appVersion, value.target));
  await ensureServiceInput(record, value.target);
  fs.mkdirSync(releaseRoot, { recursive: true });
  const work = fs.mkdtempSync(path.join(releaseRoot, '.desktop-'));
  try {
    const sourceRoot = path.join(work, 'source');
    fs.mkdirSync(path.join(sourceRoot, 'scripts/release'), { recursive: true });
    fs.cpSync(path.join(repo, 'apps/desktop'), path.join(sourceRoot, 'apps/desktop'), { recursive: true,
      filter: (file) => !excludedSourceNames.has(path.basename(file)) });
    fs.copyFileSync(fileURLToPath(import.meta.url), path.join(sourceRoot, 'scripts/release/desktop.mjs'));
    if (hostIdentity(sourceRoot) !== identity) throw new Error('复制期间桌面源码发生变化，请稳定源码后重试');
    const result = value.target.startsWith('darwin-') ? await buildMac(value, record, work, identity, sourceRoot) : await buildWindows(value, record, work, identity, sourceRoot);
    const manifest = { ...result.manifest, kind: 'desktop', appVersion: value.appVersion, hostSourceSha256: identity, hostRuntime: result.hostRuntime,
      ...(result.hostFilesSha256 ? { hostFilesSha256: result.hostFilesSha256 } : {}),
      artifacts: result.artifacts, signing: { status: value.signIdentity || value.certificate ? 'signed' : 'unsigned',
        ...(signingIdentity(value) ? { identitySha256: signingIdentity(value), certificateSha256: result.certificateSha256 } : {}) } };
    delete manifest.releaseNotes; // 服务说明不能冒充独立应用说明。
    if (!isKeikoDistributionManifest(manifest)) throw new Error('桌面发行清单格式或产物范围无效');
    const outputs = stageDistributionExport(manifest, result.output, value.channel, path.join(work, 'export'));
    // 同版本产物与渠道一起替换，任一提交失败时恢复本批旧内容。
    checkInterrupted();
    commitDistributionOutputs(outputs);
    console.log(`桌面产物已生成：${destination}；${manifest.signing.status}；未上传或发布。`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:desktop', async () => { const value = options(process.argv.slice(2)); await withReleaseLock(async () => build(value)); });
}

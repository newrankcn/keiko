import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KEIKO_DISTRIBUTION_TARGETS,
  isKeikoDistributionChannel,
  isKeikoDistributionVersion,
  isKeikoDistributionVersionManifest,
  keikoDistributionDirectory,
  resolveGitHubReleasesAsset,
} from '../../packages/protocol/src/gateway/distribution.ts';
import { repo, releaseRoot, readJson, readReleaseVersion, releaseTag, assertPowerShellInstallerBytes, main, timed } from './common.mjs';
import { jsonBytes, sha256 } from './dependency-snapshot.mjs';

const USAGE = '用法：pnpm release:export:github [--version <完整版本>] [--release-dir <dir>] [--output-dir <dir>] [--merge-channels-dir <dir>]';

/**
 * 解析命令行参数；缺省版本直接读取根 package.json 并校验六个业务包一致。
 * @param {string[]} args 命令行参数
 */
function parseArgs(args) {
  const options = {
    version: undefined,
    releaseDir: path.join(repo, 'release'),
    outputDir: path.join(releaseRoot, 'github-release'),
    mergeChannelsDir: undefined,
  };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(USAGE);
    if (flag === '--version') options.version = value;
    else if (flag === '--release-dir') options.releaseDir = path.resolve(value);
    else if (flag === '--output-dir') options.outputDir = path.resolve(value);
    else if (flag === '--merge-channels-dir') options.mergeChannelsDir = path.resolve(value);
    else throw new Error(USAGE);
  }
  options.version ??= readReleaseVersion();
  if (!isKeikoDistributionVersion(options.version)) {
    throw new Error(`发行版本号无效：${options.version}`);
  }
  return options;
}

/**
 * 预读取已有的 GitHub `channels` Release 扁平渠道文件，避免发布新渠道或单产品时覆盖其他产品指针。
 * @param {string | undefined} directory 已有渠道 JSON 目录
 * @returns {Map<string, Record<string, unknown>>} 键为 `<target>/<channel>`
 */
function loadExistingChannels(directory) {
  const existing = new Map();
  if (!directory || !fs.existsSync(directory)) return existing;
  for (const name of fs.readdirSync(directory).sort()) {
    if (!name.startsWith('channel-') || !name.endsWith('.json')) continue;
    const file = path.join(directory, name);
    if (!fs.lstatSync(file).isFile()) continue;
    const pointer = readJson(file);
    if (!isKeikoDistributionChannel(pointer)) {
      throw new Error(`待合并的已有渠道元数据无效：${file}`);
    }
    const expected = resolveGitHubReleasesAsset(`${pointer.target}/channels/${pointer.channel}.json`).assetName;
    if (name !== expected) {
      throw new Error(`待合并渠道文件名与内容不匹配：${name}（期望 ${expected}）`);
    }
    existing.set(`${pointer.target}/${pointer.channel}`, pointer);
  }
  return existing;
}

/**
 * 将本地 `release/` 嵌套目录整理为可直接上传至 GitHub Releases 的扁平资产集合（不联网、不上传）。
 * 保持 `manifest.json` 字节与 SHA-256 不变，仅按协议映射重命名扁平资产文件。
 * @param {{
 *   version: string,
 *   releaseDir: string,
 *   outputDir: string,
 *   mergeChannelsDir?: string,
 *   installersFallbackDir?: string,
 * }} options 导出参数
 */
export function exportGitHubReleaseAssets(options) {
  const {
    version,
    releaseDir,
    outputDir,
    mergeChannelsDir,
    installersFallbackDir = path.join(repo, 'scripts/distribution'),
  } = options;
  if (!isKeikoDistributionVersion(version)) {
    throw new Error(`发行版本号无效：${version}`);
  }
  const tag = `v${version}`;
  const rawTag = releaseTag(version);
  const channel = rawTag === 'latest' ? 'stable' : rawTag;

  const versionOut = path.join(outputDir, 'version');
  const channelsOut = path.join(outputDir, 'channels');
  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(versionOut, { recursive: true });
  fs.mkdirSync(channelsOut, { recursive: true });

  const targets = [];
  const versionAssets = [];
  const seenVersionAssets = new Set();

  const copyVersionAsset = (relative, sourceFile) => {
    const mapped = resolveGitHubReleasesAsset(relative);
    if (mapped.tag !== tag) {
      throw new Error(`版本资产标签不匹配：${relative} → ${mapped.tag}（期望 ${tag}）`);
    }
    if (seenVersionAssets.has(mapped.assetName)) {
      throw new Error(`GitHub Release 版本资产名冲突：${mapped.assetName}`);
    }
    seenVersionAssets.add(mapped.assetName);
    const destination = path.join(versionOut, mapped.assetName);
    fs.copyFileSync(sourceFile, destination);
    versionAssets.push({ relative, assetName: mapped.assetName, file: destination });
  };

  for (const target of KEIKO_DISTRIBUTION_TARGETS) {
    const relativeDir = keikoDistributionDirectory(version, target);
    const targetDir = path.join(releaseDir, relativeDir);
    const manifestFile = path.join(targetDir, 'manifest.json');
    if (!fs.existsSync(manifestFile)) continue;

    const manifestBytes = fs.readFileSync(manifestFile);
    const index = JSON.parse(manifestBytes.toString('utf8'));
    if (!isKeikoDistributionVersionManifest(index) || index.target !== target || index.version !== version) {
      throw new Error(`平台版本清单无效或版本不匹配：${manifestFile}`);
    }

    // 核验清单声明的全部服务产物存在且大小与摘要完全匹配后再复制。
    for (const artifact of index.service?.artifacts ?? []) {
      const filename = path.posix.basename(artifact.path);
      const file = path.join(targetDir, filename);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size !== artifact.size || sha256(fs.readFileSync(file)) !== artifact.sha256) {
        throw new Error(`发行产物大小或摘要与清单不符：${artifact.path}`);
      }
      copyVersionAsset(artifact.path, file);
    }

    copyVersionAsset(`${relativeDir}/manifest.json`, manifestFile);
    targets.push(target);
  }

  if (targets.length === 0) {
    throw new Error(`在 ${releaseDir} 下未找到版本 ${version} 的任何平台产物，请先执行 pnpm release:service 或 pnpm release:desktop`);
  }

  // 为所有扁平版本资产生成单份统一 SHA256SUMS，使用实际 GitHub Release 资产名，便于直接 sha256sum -c 校验。
  const unifiedSums = [...versionAssets]
    .sort((a, b) => a.assetName.localeCompare(b.assetName))
    .map(({ assetName, file }) => `${sha256(fs.readFileSync(file))}  ${assetName}\n`)
    .join('');
  const unifiedSumsFile = path.join(versionOut, 'SHA256SUMS');
  fs.writeFileSync(unifiedSumsFile, unifiedSums, 'utf8');
  versionAssets.push({ relative: 'SHA256SUMS', assetName: 'SHA256SUMS', file: unifiedSumsFile });

  // 合并已有远程 channels 指针与本次本地导出的渠道指针。
  const mergedChannels = loadExistingChannels(mergeChannelsDir);
  for (const target of KEIKO_DISTRIBUTION_TARGETS) {
    const localChannelsDir = path.join(releaseDir, target, 'channels');
    if (!fs.existsSync(localChannelsDir)) continue;
    for (const name of fs.readdirSync(localChannelsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(localChannelsDir, name);
      if (!fs.lstatSync(file).isFile()) continue;
      const localPointer = readJson(file);
      if (!isKeikoDistributionChannel(localPointer) || localPointer.target !== target || name !== `${localPointer.channel}.json`) {
        throw new Error(`本地渠道元数据无效：${file}`);
      }
      const key = `${target}/${localPointer.channel}`;
      const previous = mergedChannels.get(key);
      const merged = previous
        ? {
            schemaVersion: 2,
            channel: localPointer.channel,
            target,
            ...(previous.service ? { service: previous.service } : {}),
            ...(previous.desktop ? { desktop: previous.desktop } : {}),
            ...(localPointer.service ? { service: localPointer.service } : {}),
            ...(localPointer.desktop ? { desktop: localPointer.desktop } : {}),
          }
        : localPointer;
      if (!isKeikoDistributionChannel(merged)) {
        throw new Error(`合并后的渠道元数据无效：${key}`);
      }
      mergedChannels.set(key, merged);
    }
  }

  const channelAssets = [];
  for (const key of [...mergedChannels.keys()].sort()) {
    const pointer = mergedChannels.get(key);
    const relative = `${pointer.target}/channels/${pointer.channel}.json`;
    const mapped = resolveGitHubReleasesAsset(relative);
    const destination = path.join(channelsOut, mapped.assetName);
    fs.writeFileSync(destination, jsonBytes(pointer));
    channelAssets.push({ relative, assetName: mapped.assetName, file: destination });
  }

  // 随 channels Release 一起导出最新通用安装脚本。
  for (const installer of ['install.sh', 'install.ps1']) {
    const candidate = path.join(releaseDir, installer);
    const fallback = path.join(installersFallbackDir, installer);
    const source = fs.existsSync(candidate) ? candidate : fallback;
    if (!fs.existsSync(source)) {
      throw new Error(`缺少通用安装脚本：${installer}`);
    }
    if (installer.endsWith('.ps1')) {
      assertPowerShellInstallerBytes(fs.readFileSync(source), source);
    }
    const mapped = resolveGitHubReleasesAsset(installer);
    const destination = path.join(channelsOut, mapped.assetName);
    fs.copyFileSync(source, destination);
    channelAssets.push({ relative: installer, assetName: mapped.assetName, file: destination });
  }

  const summary = {
    version,
    tag,
    channel,
    prerelease: channel !== 'stable',
    targets,
    versionAssets: versionAssets.map(({ relative, assetName }) => ({ relative, assetName })),
    channelAssets: channelAssets.map(({ relative, assetName }) => ({ relative, assetName })),
  };
  fs.writeFileSync(path.join(outputDir, 'summary.json'), jsonBytes(summary));
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:export:github', () => timed('GitHub Releases 扁平资产整理', async () => {
    const options = parseArgs(process.argv.slice(2));
    const summary = exportGitHubReleaseAssets(options);
    console.log(
      `已整理 GitHub Releases 资产：${summary.tag}（${summary.targets.length} 个平台，${summary.versionAssets.length} 个版本资产，${summary.channelAssets.length} 个渠道资产）→ ${options.outputDir}；尚未上传。`,
    );
  }));
}

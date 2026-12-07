import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KEIKO_DISTRIBUTION_TARGETS,
  isKeikoDistributionChannel,
  isKeikoDistributionVersion,
  isKeikoDistributionVersionManifest,
  keikoDistributionDirectory,
} from '../../packages/protocol/src/gateway/distribution.ts';
import { repo, releaseRoot, readJson, readReleaseVersion, releaseTag, assertPowerShellInstallerBytes, main, timed } from './common.mjs';
import { jsonBytes, sha256 } from './dependency-snapshot.mjs';

const USAGE = '用法：pnpm release:stage:oss [--version <完整版本>] [--release-dir <dir>] [--output-dir <dir>] [--merge-channels-dir <dir>]';

/**
 * 解析命令行参数；缺省版本直接读取根 package.json 并校验六个业务包一致。
 * @param {string[]} args 命令行参数
 */
function parseArgs(args) {
  const options = {
    version: undefined,
    releaseDir: path.join(repo, 'release'),
    outputDir: path.join(releaseRoot, 'oss-release'),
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
 * 预读取已有的远端 OSS 嵌套渠道文件（`<dir>/<target>/channels/<channel>.json`），
 * 避免单平台或单产品发版时覆盖其他平台/产品指针。
 * @param {string | undefined} directory 已有 OSS 渠道根目录
 * @returns {Map<string, Record<string, unknown>>} 键为 `<target>/<channel>`
 */
function loadExistingOssChannels(directory) {
  const existing = new Map();
  if (!directory || !fs.existsSync(directory)) return existing;
  for (const target of KEIKO_DISTRIBUTION_TARGETS) {
    const channelsDir = path.join(directory, target, 'channels');
    if (!fs.existsSync(channelsDir)) continue;
    for (const name of fs.readdirSync(channelsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(channelsDir, name);
      if (!fs.lstatSync(file).isFile()) continue;
      const pointer = readJson(file);
      if (!isKeikoDistributionChannel(pointer) || pointer.target !== target || name !== `${pointer.channel}.json`) {
        throw new Error(`待合并的已有 OSS 渠道元数据无效：${file}`);
      }
      existing.set(`${target}/${pointer.channel}`, pointer);
    }
  }
  return existing;
}

/**
 * 将本地 `release/` 整理为可直接按两阶段上传至阿里云 OSS 的目录树（不联网、不上传）：
 * - `immutable/<target>/<version>/*`：经清单校验后的不可变版本产物、`manifest.json` 与 `SHA256SUMS`；
 * - `channels/<target>/channels/<channel>.json`：与远端已有 OSS 渠道合并后的渠道指针；
 * - `channels/install.sh` 与 `channels/install.ps1`：默认发行源已设为 `newrankcn` 的国内镜像安装脚本，
 *   支持国内环境全程零 GitHub 访问，并仍可通过 `--source github` / `-Source github` 切换。
 * @param {{
 *   version: string,
 *   releaseDir: string,
 *   outputDir: string,
 *   mergeChannelsDir?: string,
 *   installersFallbackDir?: string,
 * }} options 整理参数
 */
export function stageOssReleaseAssets(options) {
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
  const rawTag = releaseTag(version);
  const channel = rawTag === 'latest' ? 'stable' : rawTag;

  const immutableOut = path.join(outputDir, 'immutable');
  const channelsOut = path.join(outputDir, 'channels');
  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(immutableOut, { recursive: true });
  fs.mkdirSync(channelsOut, { recursive: true });

  const targets = [];
  const immutableFiles = [];
  const seenImmutable = new Set();

  const copyImmutableFile = (relative, sourceFile) => {
    if (seenImmutable.has(relative)) {
      throw new Error(`OSS 不可变版本对象路径冲突：${relative}`);
    }
    seenImmutable.add(relative);
    const destination = path.join(immutableOut, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(sourceFile, destination);
    immutableFiles.push(relative);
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

    // 核验清单声明的全部产物存在且大小与摘要完全匹配后再复制。
    for (const product of ['service', 'desktop']) {
      for (const artifact of index[product]?.artifacts ?? []) {
        const filename = path.posix.basename(artifact.path);
        const file = path.join(targetDir, filename);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size !== artifact.size || sha256(fs.readFileSync(file)) !== artifact.sha256) {
          throw new Error(`发行产物大小或摘要与清单不符：${artifact.path}`);
        }
        copyImmutableFile(artifact.path, file);
      }
    }

    copyImmutableFile(`${relativeDir}/manifest.json`, manifestFile);
    const sumsFile = path.join(targetDir, 'SHA256SUMS');
    if (fs.existsSync(sumsFile)) {
      copyImmutableFile(`${relativeDir}/SHA256SUMS`, sumsFile);
    }
    targets.push(target);
  }

  if (targets.length === 0) {
    throw new Error(`在 ${releaseDir} 下未找到版本 ${version} 的任何平台产物，请先执行 pnpm release:service 或 pnpm release:desktop`);
  }

  // 合并已有远端 OSS 渠道指针与本次本地导出的渠道指针。
  const mergedChannels = loadExistingOssChannels(mergeChannelsDir);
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
        throw new Error(`合并后的 OSS 渠道元数据无效：${key}`);
      }
      mergedChannels.set(key, merged);
    }
  }

  const channelFiles = [];
  for (const key of [...mergedChannels.keys()].sort()) {
    const pointer = mergedChannels.get(key);
    const relative = `${pointer.target}/channels/${pointer.channel}.json`;
    const destination = path.join(channelsOut, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, jsonBytes(pointer));
    channelFiles.push(relative);
  }

  // 随 channels 目录导出默认指向 newrankcn 镜像的通用安装脚本，并随 no-cache 策略同步至 OSS 根。
  const installerRewrites = [
    {
      name: 'install.sh',
      from: 'keiko_default_source=github',
      to: 'keiko_default_source=newrankcn',
      mode: 0o755,
    },
    {
      name: 'install.ps1',
      from: "$script:KeikoDefaultSource = 'github'",
      to: "$script:KeikoDefaultSource = 'newrankcn'",
      mode: 0o644,
    },
  ];
  for (const { name, from, to, mode } of installerRewrites) {
    const candidate = path.join(releaseDir, name);
    const fallback = path.join(installersFallbackDir, name);
    const source = fs.existsSync(candidate) ? candidate : fallback;
    if (!fs.existsSync(source)) {
      throw new Error(`缺少通用安装脚本：${name}`);
    }
    const rawBytes = fs.readFileSync(source);
    if (name.endsWith('.ps1')) {
      assertPowerShellInstallerBytes(rawBytes, source);
    }
    const content = rawBytes.toString('utf8');
    const occurrences = content.split(from).length - 1;
    if (occurrences !== 1) {
      throw new Error(`安装脚本 ${name} 缺少唯一默认源声明（${from}），无法生成 OSS 镜像版脚本`);
    }
    const outputBytes = Buffer.from(content.replace(from, to), 'utf8');
    if (name.endsWith('.ps1')) {
      assertPowerShellInstallerBytes(outputBytes, name);
    }
    const destination = path.join(channelsOut, name);
    fs.writeFileSync(destination, outputBytes, { mode });
    channelFiles.push(name);
  }

  const summary = {
    version,
    channel,
    targets,
    immutableFiles,
    channelFiles,
  };
  fs.writeFileSync(path.join(outputDir, 'summary.json'), jsonBytes(summary));
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:stage:oss', () => timed('阿里云 OSS 发布资产整理', async () => {
    const options = parseArgs(process.argv.slice(2));
    const summary = stageOssReleaseAssets(options);
    console.log(
      `已整理阿里云 OSS 发布资产：v${summary.version}（${summary.targets.length} 个平台，${summary.immutableFiles.length} 个不可变文件，${summary.channelFiles.length} 个渠道与安装脚本文件）→ ${options.outputDir}；尚未上传。`,
    );
  }));
}

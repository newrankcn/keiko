import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KEIKO_DESKTOP_APP_ID,
  KEIKO_DESKTOP_UPDATE_MANIFEST_MAX,
  KEIKO_DESKTOP_UPDATE_TARGETS,
  isKeikoDesktopUpdateManifest,
  keikoDesktopUpdateArtifactName,
  keikoDesktopUpdateManifestName,
  readKeikoDesktopUpdatePublicKey,
  verifyKeikoDesktopUpdateManifest,
} from '../../packages/protocol/src/desktop-update.ts';
import { compareKeikoVersions } from '../../packages/protocol/src/gateway/semver.ts';
import { main, readJson, releaseRoot, releaseTag, repo, run } from './common.mjs';

// 记录只在构建任务与发布任务间交接，不上传为公开资产。
export const DESKTOP_UPDATE_BUILD_RECORD = 'desktop-update-artifact.json';
const flatDir = path.join(releaseRoot, 'desktop-flat');
const manifestDir = path.join(releaseRoot, 'desktop-channel');

/** 流式计算桌面归档摘要，不一次读入完整安装包。 */
export async function desktopFileDigest(file) {
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

function readPublicKey() {
  const pem = process.env.KEIKO_DESKTOP_UPDATE_PUBLIC_KEY?.trim();
  return pem ? readKeikoDesktopUpdatePublicKey(pem) : null;
}

function makeChannel(version) {
  const tag = releaseTag(version);
  if (tag === 'latest') return 'stable';
  if (tag === 'alpha' || tag === 'beta') return tag;
  throw new Error(`桌面独立更新不支持渠道 ${tag}。`);
}

/** 核验构建任务交付的公钥指纹与两平台实际产物，仅在发布步骤使用私钥。 */
async function signDesktopUpdate(version) {
  const publicKey = readPublicKey();
  const pem = process.env.KEIKO_DESKTOP_UPDATE_PRIVATE_KEY?.trim();
  if (!publicKey && !pem) return;
  if (!publicKey || !pem) throw new Error('桌面更新公钥与私钥必须同时配置。');
  const privateKey = createPrivateKey(pem);
  const publicDer = publicKey.export({ type: 'spki', format: 'der' });
  if (privateKey.asymmetricKeyType !== 'ed25519' ||
      !publicDer.equals(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))) {
    throw new Error('桌面更新私钥与构建公钥不匹配。');
  }
  const keySha256 = createHash('sha256').update(publicDer).digest('hex');
  const channel = makeChannel(version);
  const artifacts = {};
  for (const target of KEIKO_DESKTOP_UPDATE_TARGETS) {
    const record = readJson(path.join(repo, 'release', 'desktop', version, target, DESKTOP_UPDATE_BUILD_RECORD));
    if (record.version !== version || record.channel !== channel || record.target !== target || record.keySha256 !== keySha256) {
      throw new Error(`桌面更新构建记录与本次发版不符：${target}`);
    }
    artifacts[target] = record.artifact;
  }
  const manifest = { schemaVersion: 1, appId: KEIKO_DESKTOP_APP_ID, version, channel, artifacts };
  if (!isKeikoDesktopUpdateManifest(manifest)) throw new Error('桌面更新构建记录无效。');
  for (const asset of Object.values(artifacts)) await assertLocalAsset(path.join(flatDir, asset.file), asset);
  const payload = Buffer.from(JSON.stringify(manifest));
  const envelope = Buffer.from(`${JSON.stringify({
    payload: payload.toString('base64'),
    signature: sign(null, payload, privateKey).toString('base64'),
  })}\n`);
  verifyKeikoDesktopUpdateManifest(envelope, publicKey);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, keikoDesktopUpdateManifestName(channel)), envelope, { flag: 'wx' });
}

async function assertLocalAsset(file, asset) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size !== asset.size || await desktopFileDigest(file) !== asset.sha256) {
    throw new Error(`桌面更新文件无法通过大小或摘要核验：${asset.file}`);
  }
}

async function immutableAssets(version) {
  const result = [];
  for (const target of KEIKO_DESKTOP_UPDATE_TARGETS) {
    const file = keikoDesktopUpdateArtifactName(version, target);
    const local = path.join(flatDir, file);
    // 即使关闭了独立签名也不能覆盖此前可能已被更新清单引用的同版本 EXE。
    if (fs.existsSync(local)) result.push({ file, size: fs.statSync(local).size, sha256: await desktopFileDigest(local) });
  }
  return result;
}

async function githubAssetIndex(tag) {
  const endpoint = `repos/${process.env.GITHUB_REPOSITORY}/releases`;
  const { stdout } = await run('gh', ['api', `${endpoint}/tags/${tag}`], { capture: true });
  const { id } = JSON.parse(stdout);
  const pages = await run('gh', ['api', '--paginate', '--slurp', `${endpoint}/${id}/assets?per_page=100`], { capture: true });
  return new Map(JSON.parse(pages.stdout).flat().map((asset) => [asset.name, asset]));
}

function assertGitHubAsset(remote, asset) {
  if (!remote || remote.state !== 'uploaded' || remote.size !== asset.size || remote.digest !== `sha256:${asset.sha256}`) {
    throw new Error(`GitHub 上的版本更新产物缺失或摘要不同，不覆盖已发布内容：${asset.file}`);
  }
}

/** 旧版本发版重跑时只复用同字节资产；候选文件不用 --clobber。 */
async function githubDesktopAssets(version, upload) {
  const immutable = await immutableAssets(version);
  const files = fs.existsSync(flatDir) ? fs.readdirSync(flatDir) : [];
  if (!files.length) return;
  const tag = `v${version}`;
  const remote = await githubAssetIndex(tag);
  const missing = [];
  for (const asset of immutable) {
    if (remote.has(asset.file)) assertGitHubAsset(remote.get(asset.file), asset);
    else missing.push(path.join(flatDir, asset.file));
  }
  if (!upload) return;
  if (missing.length) await run('gh', ['release', 'upload', tag, ...missing]);
  const legacy = files.filter((name) => !immutable.some((item) => item.file === name));
  if (legacy.length) await run('gh', ['release', 'upload', tag, ...legacy.map((name) => path.join(flatDir, name)), '--clobber']);
}

function stagedManifest(version) {
  const channel = makeChannel(version);
  const name = keikoDesktopUpdateManifestName(channel);
  const local = path.join(manifestDir, name);
  if (!fs.existsSync(local)) return null;
  const key = readPublicKey();
  if (!key) throw new Error('发布桌面更新清单需要构建公钥。');
  const bytes = fs.readFileSync(local);
  const manifest = verifyKeikoDesktopUpdateManifest(bytes, key);
  if (manifest.version !== version || manifest.channel !== channel) throw new Error('待发布桌面清单与当前版本不符。');
  return { name, local, bytes, manifest, key };
}

function shouldAdvance(previous, staged) {
  const old = verifyKeikoDesktopUpdateManifest(previous, staged.key);
  if (old.channel !== staged.manifest.channel) throw new Error('远端桌面更新清单通道错误。');
  const order = compareKeikoVersions(staged.manifest.version, old.version);
  if (order < 0) console.log(`保留较新的桌面通道 ${old.channel}：${old.version}`);
  if (order === 0 && !previous.equals(staged.bytes)) throw new Error('不覆盖同版本的桌面更新清单。');
  return order > 0;
}

/** 仅在 GitHub 版本附件全部校验后推进现有 channels Release 中的独立指针。 */
async function publishGitHubChannel(version) {
  const staged = stagedManifest(version);
  if (!staged) return;
  const channelAssets = await githubAssetIndex('channels');
  const old = channelAssets.get(staged.name);
  if (old) {
    if (old.size > KEIKO_DESKTOP_UPDATE_MANIFEST_MAX) throw new Error('GitHub 桌面更新清单过大。');
    const { stdout } = await run('gh', ['api', '-H', 'Accept: application/octet-stream',
      `repos/${process.env.GITHUB_REPOSITORY}/releases/assets/${old.id}`], { capture: true });
    if (!shouldAdvance(Buffer.from(stdout), staged)) return;
  }
  const assets = await githubAssetIndex(`v${version}`);
  for (const asset of Object.values(staged.manifest.artifacts)) assertGitHubAsset(assets.get(asset.file), asset);
  await run('gh', ['release', 'upload', 'channels', staged.local, '--clobber']);
}

const ossTimeouts = ['--connect-timeout', '30', '--read-timeout', '120', '--retry-times', '15'];

function ossDesktopObject(segment, name) {
  return `oss://${process.env.OSS_BUCKET}/keiko/desktop/${segment}/${name}`;
}

async function ossObjectLength(object) {
  const result = await run('ossutil', ['stat', object, ...ossTimeouts], { capture: true, allowFailure: true });
  if (result.status !== 0) {
    if (/(?:NoSuchKey|(?:StatusCode:|HTTP(?:\/[\d.]+)?)\s+404)\b/i.test(`${result.stdout}\n${result.stderr}`)) return null;
    throw new Error(`无法确认 OSS 对象状态：${object}`);
  }
  const size = /^Content-Length\s*:\s*(\d+)\s*$/im.exec(result.stdout);
  if (!size) throw new Error(`OSS 对象缺少 Content-Length：${object}`);
  return Number(size[1]);
}

async function withOssDownload(object, operation) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-oss-update-'));
  const local = path.join(temp, 'object');
  try {
    await run('ossutil', ['cp', '-f', object, local, ...ossTimeouts, '--checkpoint-dir', path.join(temp, 'checkpoint')]);
    return await operation(local);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

/** 版本对象只允许首次写入；从 OSS 源站回读确认实际摘要，不能仅凭响应元数据推进通道。 */
async function ossDesktopAssets(version) {
  for (const asset of await immutableAssets(version)) {
    const object = ossDesktopObject(version, asset.file);
    let size = await ossObjectLength(object);
    if (size === null) {
      const checkpoints = path.join(releaseRoot, 'oss-checkpoint', 'desktop-update');
      fs.mkdirSync(checkpoints, { recursive: true });
      await run('ossutil', ['cp', '-f', path.join(flatDir, asset.file), object, '--acl', 'public-read',
        '--cache-control', 'public, max-age=31536000, immutable', '--bigfile-threshold', '10485760',
        '--part-size', '4194304', '--parallel', '6', '--checkpoint-dir', checkpoints, ...ossTimeouts]);
      size = await ossObjectLength(object);
    }
    if (size !== asset.size) throw new Error(`OSS 桌面更新文件缺失或大小不同，不覆盖已发布内容：${asset.file}`);
    await withOssDownload(object, (file) => assertLocalAsset(file, asset));
  }
}

/** OSS 仅在版本产物验证成功后调用；与 GitHub 共用原样签名清单。 */
async function publishOssChannel(version) {
  const staged = stagedManifest(version);
  if (!staged) return;
  const object = ossDesktopObject(staged.manifest.channel, staged.name);
  const size = await ossObjectLength(object);
  if (size !== null) {
    if (size > KEIKO_DESKTOP_UPDATE_MANIFEST_MAX) throw new Error('OSS 桌面更新清单过大。');
    if (!await withOssDownload(object, (file) => shouldAdvance(fs.readFileSync(file), staged))) return;
  }
  await run('ossutil', ['cp', '-f', staged.local, object, '--acl', 'public-read', '--cache-control', 'no-cache', ...ossTimeouts]);
}

if (import.meta.main) {
  await main('desktop-updates', async () => {
    const [action, version] = process.argv.slice(2);
    if (action === 'preflight') {
      if (Boolean(readPublicKey()) !== (process.env.HAS_DESKTOP_UPDATE_PRIVATE_KEY === 'true')) {
        throw new Error('应同时配置 KEIKO_DESKTOP_UPDATE_PUBLIC_KEY 和 KEIKO_DESKTOP_UPDATE_PRIVATE_KEY，或同时不配置。');
      }
      return;
    }
    releaseTag(version);
    switch (action) {
      case 'sign': return signDesktopUpdate(version);
      case 'github-check': return githubDesktopAssets(version, false);
      case 'github-upload': return githubDesktopAssets(version, true);
      case 'github-channel': return publishGitHubChannel(version);
      case 'oss-assets': return ossDesktopAssets(version);
      case 'oss-channel': return publishOssChannel(version);
      default: throw new Error(`未知桌面更新发布命令：${action}`);
    }
  });
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareKeikoVersions } from '../../packages/protocol/src/gateway/semver.ts';
import { main, releaseRoot, run } from './common.mjs';
import { desktopFileDigest, ossObjectLength } from './desktop-updates.mjs';

const version = '0.3.12';
const bucket = process.env.OSS_BUCKET;
const installers = [`Keiko-${version}-win32-x64-setup.exe`, `Keiko-${version}-darwin-arm64.dmg`];
const pointers = ['latest.yml', 'latest-mac.yml'];
const staged = path.join(releaseRoot, 'desktop-flat');
const transferOptions = ['-f', '--bigfile-threshold', '10485760', '--part-size', '4194304', '--parallel', '6',
  '--connect-timeout', '30', '--read-timeout', '120', '--retry-times', '15'];

function objectAt(prefix, name) {
  const key = `keiko/desktop/${prefix}/${name}`;
  return { bucket, key, uri: `oss://${bucket}/${key}` };
}

/** 缓存策略与原发版一致；安装包和版本化 YAML 均只补缺失对象。 */
async function upload(asset, object, cache, temp, onlyIfMissing) {
  await run('ossutil', ['cp', asset.file, object.uri, ...transferOptions, '--acl', 'public-read',
    '--cache-control', cache, '--checkpoint-dir', path.join(temp, 'upload'), ...(onlyIfMissing ? ['--ignore-existing'] : [])]);
}

async function download(object, temp) {
  const file = path.join(temp, 'object');
  fs.rmSync(file, { force: true });
  await run('ossutil', ['cp', object.uri, file, ...transferOptions, '--checkpoint-dir', path.join(temp, 'download')]);
  return file;
}

async function verifyRemote(object, asset, file) {
  if (fs.statSync(file).size !== asset.size || await desktopFileDigest(file) !== asset.sha256) {
    throw new Error(`OSS 对象与 GitHub 原件不一致：${object.key}`);
  }
  console.log(`已验回读 SHA-256：${object.key}`);
}

/** 已有对象不覆盖；首次写入和复用均需回读核对原件。 */
async function ensureObject(object, asset, cache, temp) {
  const size = await ossObjectLength(object);
  if (size === null) {
    console.log(`补传缺失对象：${object.key}`);
    await upload(asset, object, cache, temp, true);
  } else if (size !== asset.size) {
    throw new Error(`OSS 对象大小与原件不符，不覆盖：${object.key}`);
  }
  await verifyRemote(object, asset, await download(object, temp));
}

/** 两个平台的当前渠道都确认可推进后才上传渠道内容；同版本指针也不覆盖。 */
async function syncStable(assets, temp) {
  const pending = [];
  for (const name of pointers) {
    const object = objectAt('stable', name);
    const size = await ossObjectLength(object);
    const asset = assets.get(name);
    if (size !== null) {
      if (size < 1 || size > 16 * 1024) throw new Error(`OSS 更新 YAML 大小异常：${object.key}`);
      const file = await download(object, temp);
      const match = /^version:[ \t]*([^\s]+)[ \t]*\r?$/gm;
      const versions = [...fs.readFileSync(file, 'utf8').matchAll(match)];
      if (versions.length !== 1) throw new Error(`无法识别 OSS 更新 YAML 的版本：${object.key}`);
      const previous = versions[0][1];
      const order = compareKeikoVersions(previous, version);
      if (order > 0) {
        console.log(`保留更高版本的 stable 渠道：${previous}`);
        return;
      }
      if (order === 0) {
        await verifyRemote(object, asset, file);
        continue;
      }
    }
    pending.push([object, asset]);
  }
  for (const name of installers) await ensureObject(objectAt('stable', name), assets.get(name), 'no-cache', temp);
  for (const [object, asset] of pending) {
    await upload(asset, object, 'no-cache', temp, false);
    await verifyRemote(object, asset, await download(object, temp));
  }
}

await main('oss-backfill-v0.3.12', async () => {
  if (!bucket) throw new Error('未配置 OSS_BUCKET。');
  const assets = new Map();
  for (const name of [...installers, ...pointers]) {
    const file = path.join(staged, name);
    assets.set(name, { file, size: fs.statSync(file).size, sha256: await desktopFileDigest(file) });
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-oss-backfill-'));
  try {
    for (const [name, asset] of assets) {
      await ensureObject(objectAt(version, name), asset, 'public, max-age=31536000, immutable', temp);
    }
    if (process.env.ADVANCE_STABLE === 'true') await syncStable(assets, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

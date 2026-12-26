import fs from 'node:fs';
import path from 'node:path';
import { keikoDistributionDirectory, isKeikoDistributionManifest, isKeikoDistributionVersionManifest,
  isKeikoDistributionChannel } from '../../packages/protocol/src/gateway/distribution.ts';
import { repo, readJson } from './common.mjs';
import { jsonBytes, sha256 } from './dependency-snapshot.mjs';

/**
 * 在发行锁内暂存单个平台的产品；合并另一产品、统一清单及摘要，并刷新所有引用该清单的本地渠道。
 * 返回待提交路径，调用方须一起原子替换；损坏的现有元数据或保留产物会阻止覆盖。
 */
export function stageDistributionExport(manifest, artifactsRoot, channel, staging) {
  if (!isKeikoDistributionManifest(manifest) || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(channel)) {
    throw new Error('待导出的发行产品或渠道无效');
  }
  const { kind, target } = manifest;
  const version = manifest.serviceVersion;
  const relative = keikoDistributionDirectory(version, target);
  const destination = path.join(repo, 'release', relative);
  const previous = readOptionalJson(path.join(destination, 'manifest.json'));
  if (previous && (!isKeikoDistributionVersionManifest(previous) || previous.target !== target || previous.version !== version)) {
    throw new Error(`已有平台版本清单无效：${relative}`);
  }
  const index = { schemaVersion: 2, target, version, service: manifest };
  if (!isKeikoDistributionVersionManifest(index)) throw new Error('合并后的平台版本清单无效或产物文件名冲突');
  const source = path.join(staging, relative);
  fs.mkdirSync(source, { recursive: true });
  const sums = new Map();
  for (const artifact of index.service.artifacts) {
    const name = path.posix.basename(artifact.path);
    const file = path.join(artifactsRoot, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== artifact.size || sha256(fs.readFileSync(file)) !== artifact.sha256) {
      throw new Error(`发行包大小、摘要或文件类型不符：${artifact.path}`);
    }
    fs.copyFileSync(file, path.join(source, name));
    sums.set(name, artifact.sha256);
  }
  const bytes = jsonBytes(index), digest = sha256(bytes);
  fs.writeFileSync(path.join(source, 'manifest.json'), bytes);
  fs.writeFileSync(path.join(source, 'SHA256SUMS'), [...sums].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, hash]) => `${hash}  ${name}\n`).join('') + `${digest}  manifest.json\n`);
  const manifestPath = `${relative}/manifest.json`;
  const serviceEntry = { serviceVersion: index.service.serviceVersion, manifest: { path: manifestPath, sha256: digest } };
  const channelsRoot = path.join(repo, 'release', target, 'channels');
  const channels = new Map();
  if (fs.existsSync(channelsRoot)) for (const name of fs.readdirSync(channelsRoot).sort()) {
    if (!name.endsWith('.json')) continue;
    const pointer = readOptionalJson(path.join(channelsRoot, name));
    if (!isKeikoDistributionChannel(pointer) || pointer.target !== target || name !== `${pointer.channel}.json`) {
      throw new Error(`已有平台渠道无效：${target}/channels/${name}`);
    }
    channels.set(pointer.channel, pointer);
  }
  const pointer = channels.get(channel) ?? { schemaVersion: 2, target, channel, service: serviceEntry };
  pointer[kind] = serviceEntry;
  channels.set(channel, pointer);
  const outputs = [{ source, destination }];
  for (const [name, value] of channels) {
    if (value.service?.manifest.path === manifestPath) value.service = serviceEntry;
    if (!isKeikoDistributionChannel(value)) throw new Error(`合并后的平台渠道无效：${target}/${name}`);
    const file = path.join(staging, target, 'channels', `${name}.json`);
    const current = path.join(channelsRoot, `${name}.json`);
    const content = jsonBytes(value);
    if (fs.existsSync(current) && fs.readFileSync(current).equals(content)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { flag: 'wx' });
    outputs.push({ source: file, destination: current });
  }
  return outputs;
}

/** 仅不存在表示尚未导出；JSON 损坏和非普通文件不能当作空内容覆盖。 */
function readOptionalJson(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error(`发行元数据必须为普通文件：${file}`);
    const value = readJson(file);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`发行元数据无效：${file}`);
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

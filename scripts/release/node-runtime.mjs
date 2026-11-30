import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run } from './common.mjs';
import { downloadArchive } from '../native/download.mjs';
import { sha256 } from './dependency-snapshot.mjs';

export const NODE_VERSION = '24.21.0';
// 固定官方归档身份，业务构建与目标装配不执行所下载的异平台 Node。
export const NODE_TARGETS = {
  'darwin-arm64': ['tar.gz', 'bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057'],
  'darwin-x64': ['tar.gz', '1462cb3b3046b815cf8ea436d3da450ec1a9f11dac7e5a46b0ada5305d7e8097'],
  'linux-arm64': ['tar.xz', '6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2'],
  'linux-x64': ['tar.xz', 'fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6'],
  'win32-arm64': ['zip', '8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921'],
  'win32-x64': ['zip', '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541'],
};
const cache = process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/keiko/node-archives')
  : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'keiko/cache/node-archives')
  : path.join(os.homedir(), '.cache/keiko/node-archives');

/** 校验官方完整归档后仅提取目标 Node 与许可；缓存不可代替摘要校验，不修改系统运行时。 */
export async function loadNodeRuntime(target, work, timeoutMs) {
  const [platform, arch] = target.split('-');
  const [extension, archiveSha256] = NODE_TARGETS[target] ?? [];
  if (!extension) throw new Error(`不支持的 Node 目标：${target}`);
  const stem = `node-v${NODE_VERSION}-${platform === 'win32' ? 'win' : platform}-${arch}`;
  const filename = `${stem}.${extension}`;
  const cached = path.join(cache, filename);
  let bytes;
  try { bytes = fs.readFileSync(cached); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (bytes && sha256(bytes) !== archiveSha256) bytes = undefined;
  if (!bytes) {
    bytes = await downloadArchive(`https://nodejs.org/dist/v${NODE_VERSION}/${filename}`, timeoutMs, `Node ${target}`);
    if (sha256(bytes) !== archiveSha256) throw new Error(`Node 官方归档摘要不符：${target}`);
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    const temporary = `${cached}.${crypto.randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, cached); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  const archive = path.join(work, filename);
  fs.writeFileSync(archive, bytes);
  const members = [`${stem}/${platform === 'win32' ? 'node.exe' : 'bin/node'}`, `${stem}/LICENSE`];
  if (extension === 'zip' && process.platform === 'linux') await run('unzip', ['-q', archive, ...members, '-d', work]);
  else await run('tar', ['-xf', archive, '-C', work, ...members]);
  const root = path.join(work, stem);
  return { node: path.join(root, platform === 'win32' ? 'node.exe' : 'bin/node'), license: path.join(root, 'LICENSE'),
    version: NODE_VERSION, archiveSha256 };
}

/** 只读核对 ELF、Mach-O 或 PE 的平台和架构；拒绝把宿主原生模块装入另一目标。 */
export function assertTargetBinary(file, target) {
  const bytes = fs.readFileSync(file);
  const [platform, arch] = target.split('-');
  let valid = false;
  if (platform === 'linux' && bytes.length >= 20 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    valid = bytes[4] === 2 && bytes[5] === 1 && bytes.readUInt16LE(18) === (arch === 'x64' ? 62 : 183);
  } else if (platform === 'darwin' && bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfeedfacf) {
    valid = bytes.readUInt32LE(4) === (arch === 'x64' ? 0x01000007 : 0x0100000c);
  } else if (platform === 'win32' && bytes.length >= 64 && bytes.toString('ascii', 0, 2) === 'MZ') {
    const offset = bytes.readUInt32LE(0x3c);
    valid = offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x00004550 &&
      bytes.readUInt16LE(offset + 4) === (arch === 'x64' ? 0x8664 : 0xaa64);
  }
  if (!valid) throw new Error(`目标二进制平台或架构不符（${target}）：${file}`);
}

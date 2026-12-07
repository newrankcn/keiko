import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run, checkInterrupted } from '../release/common.mjs';
import { downloadArchive } from './download.mjs';
import { KEIKO_RIPGREP_VERSION, KEIKO_RIPGREP_TARGETS } from '../../packages/protocol/src/gateway/runtime-resources.ts';

export const RIPGREP_VERSION = KEIKO_RIPGREP_VERSION;
const targets = KEIKO_RIPGREP_TARGETS;
export const RIPGREP_TARGETS = targets;
const licenses = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'];
const archiveCache = process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/keiko/ripgrep-archives')
  : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'keiko/cache/ripgrep-archives')
  : path.join(os.homedir(), '.cache/keiko/ripgrep-archives');

/** 获取固定版本的目标 rg 与许可，供打包和 CI 使用；缓存逐次校验，不执行异平台程序。 */
export async function loadRipgrep(target, work, timeoutMs) {
  checkInterrupted();
  const config = targets[target];
  if (!config) throw new Error(`Unsupported ripgrep target: ${target}`);
  const [triple, extension, checksum] = config;
  const stem = `ripgrep-${RIPGREP_VERSION}-${triple}`;
  const archiveName = `${stem}.${extension}`;
  const cachedArchive = path.join(archiveCache, archiveName);
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  let bytes;
  try { bytes = fs.readFileSync(cachedArchive); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (bytes && sha256(bytes) !== checksum) {
    console.warn(`Ripgrep archive cache checksum does not match; downloading again: ${cachedArchive}`);
    bytes = undefined;
  }
  if (!bytes) {
    const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${archiveName}`;
    bytes = await downloadArchive(url, timeoutMs, `Ripgrep for ${target}`);
    if (sha256(bytes) !== checksum) throw new Error(`Official ripgrep archive checksum does not match: ${target}`);
    fs.mkdirSync(archiveCache, { recursive: true, mode: 0o700 });
    const temporary = `${cachedArchive}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, cachedArchive);
    } finally { fs.rmSync(temporary, { force: true }); }
  } else {
    console.log(`Using cached ripgrep archive: ${cachedArchive}`);
  }
  const archive = path.join(work, archiveName);
  fs.writeFileSync(archive, bytes);
  const binary = target.startsWith('win32-') ? 'rg.exe' : 'rg';
  const members = [binary, ...licenses].map((file) => `${stem}/${file}`);
  if (extension === 'zip' && process.platform === 'linux') {
    await run('unzip', ['-q', archive, ...members, '-d', work]);
  } else {
    await run('tar', ['-xf', archive, '-C', work, ...members]);
  }
  const root = path.join(work, stem);
  for (const file of [binary, ...licenses]) {
    const stat = fs.lstatSync(path.join(root, file));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid ripgrep resource: ${file}`);
  }
  return { root, binary, version: RIPGREP_VERSION, archiveSha256: checksum };
}

/** 将目标二进制与完整许可写入应用资源，随后由原生清单统一签名、记录摘要和归档。 */
export function copyRipgrep(resource, app) {
  const destination = path.join(app, 'native-tools/ripgrep');
  fs.mkdirSync(destination, { recursive: true });
  for (const file of [resource.binary, ...licenses]) {
    fs.copyFileSync(path.join(resource.root, file), path.join(destination, file));
    fs.chmodSync(path.join(destination, file), file === resource.binary ? 0o755 : 0o644);
  }
}

/** 发布检查要求固定版本的 rg 与许可全部进入清单；旧产物必须重新打包。 */
export function checkRipgrepManifest(manifest) {
  if (manifest.ripgrepVersion !== RIPGREP_VERSION) throw new Error('原生产物缺少当前内置 ripgrep，需要重新打包');
  const binary = manifest.platform === 'win32' ? 'rg.exe' : 'rg';
  for (const file of [binary, ...licenses]) {
    const entry = manifest.files.find((item) => item.path === `${manifest.appRoot}/native-tools/ripgrep/${file}`);
    if (!entry || entry.mode !== (file === binary ? 0o755 : 0o644)) {
      throw new Error(`原生产物缺少内置 ripgrep 资源或权限不正确：${file}`);
    }
  }
}

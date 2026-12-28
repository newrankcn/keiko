import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { isKeikoDistributionPath } from '../../packages/protocol/src/gateway/distribution.ts';
import { run } from './common.mjs';
import { sha256 } from './dependency-snapshot.mjs';

/** 提交同一文件系统内已暂存的文件或目录，允许覆盖本地产物；替换失败时恢复本批旧内容。 */
export function commitDistributionOutputs(outputs) {
  const backups = [];
  try {
    for (const { source, destination } of outputs) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const backup = fs.existsSync(destination) ? `${destination}.previous-${crypto.randomUUID()}` : null;
      if (backup) fs.renameSync(destination, backup);
      const entry = { destination, backup, installed: false };
      backups.push(entry);
      fs.renameSync(source, destination);
      entry.installed = true;
    }
  } catch (error) {
    for (const { destination, backup, installed } of backups.reverse()) {
      if (installed) fs.rmSync(destination, { recursive: true, force: true });
      if (backup) fs.renameSync(backup, destination);
    }
    throw error;
  }
  for (const { backup } of backups) if (backup) fs.rmSync(backup, { recursive: true, force: true });
}

/** 排序枚举普通文件并拒绝链接、特殊文件和目标文件名冲突；结果可直接写入包内完整性描述。 */
export function distributionFiles(root) {
  const files = [];
  const seen = new Set();
  function visit(relative) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const member = relative ? `${relative}/${name}` : name;
      if (!isKeikoDistributionPath(member) || seen.has(member.toLowerCase())) throw new Error(`不安全或重复的发行路径：${member}`);
      seen.add(member.toLowerCase());
      const file = path.join(root, member);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(member);
      else if (stat.isFile()) files.push({ path: member, size: stat.size, sha256: sha256(fs.readFileSync(file)),
        mode: stat.mode & 0o111 ? 0o755 : 0o644 });
      else throw new Error(`发行产物不接受链接或特殊文件：${member}`);
    }
  }
  visit('');
  return files;
}

/** 规范化归档元数据，保留内容与可执行位；不把本机文件属主、时间或扩展属性带入最终包。 */
export async function createTarArchive(directory, destination, options = {}) {
  const compress = options.compress !== false;
  const files = distributionFiles(directory);
  for (const file of files) { fs.chmodSync(path.join(directory, file.path), file.mode); fs.utimesSync(path.join(directory, file.path), 0, 0); }
  const listing = `${destination}.files`;
  // NUL 文件清单同时禁止 tar 把以短横线开头的资源名当作选项解释。
  fs.writeFileSync(listing, files.map((file) => file.path).join('\0') + '\0');
  try {
    // macOS 与 Windows 系统 tar 均为 bsdtar；AppleDouble 开关只在 macOS 使用。
    const metadata = process.platform === 'linux'
      ? ['--owner=0', '--group=0']
      : [...(process.platform === 'darwin' ? ['--disable-copyfile'] : []),
        '--no-xattrs', '--no-acls', '--no-fflags', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
    await run('tar', [...metadata, compress ? '-czf' : '-cf', destination, '-C', directory, '--no-recursion', '--null', '-T', listing], {
      env: { COPYFILE_DISABLE: '1' },
    });
  } finally { fs.rmSync(listing, { force: true }); }
}

/** 写入确定性的完整 ZIP，不依赖 zip/PowerShell；只支持非 ZIP64 包，超出上限明确失败。 */
export function createZipArchive(directory, destination) {
  const files = distributionFiles(directory);
  if (files.length > 65_535) throw new Error('完整服务 ZIP 超出文件数量限制');
  const descriptor = fs.openSync(destination, 'wx');
  const central = [];
  let offset = 0;
  const write = (bytes) => {
    let written = 0;
    while (written < bytes.length) written += fs.writeSync(descriptor, bytes, written, bytes.length - written);
    offset += bytes.length;
    if (offset > 0xffff_ffff) throw new Error('完整服务 ZIP 超出 4 GiB，暂不支持 ZIP64');
  };
  try {
    for (const file of files) {
      const name = Buffer.from(file.path);
      const content = fs.readFileSync(path.join(directory, file.path));
      const compressed = deflateRawSync(content);
      const checksum = crc32(content);
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
      header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12); header.writeUInt32LE(checksum, 14);
      header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(content.length, 22); header.writeUInt16LE(name.length, 26);
      const directoryHeader = Buffer.alloc(46);
      directoryHeader.writeUInt32LE(0x02014b50); directoryHeader.writeUInt16LE(0x0314, 4);
      header.copy(directoryHeader, 6, 4, 30); directoryHeader.writeUInt32LE(((0o100000 | file.mode) * 65536) >>> 0, 38);
      directoryHeader.writeUInt32LE(offset, 42);
      central.push(directoryHeader, name);
      write(header); write(name); write(compressed);
    }
    const centralOffset = offset;
    for (const bytes of central) write(bytes);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(offset - centralOffset, 12); end.writeUInt32LE(centralOffset, 16);
    write(end);
  } finally { fs.closeSync(descriptor); }
}

/** 解压私有冻结输入前先检查路径、重复项和条目类型，拒绝符号链接与目录逃逸。 */
export async function extractTarArchive(archive, destination) {
  const { stdout } = await run('tar', ['-tf', archive], { capture: true });
  const seen = new Set();
  for (const member of stdout.split(/\r?\n/).filter(Boolean)) {
    const normalized = member.replace(/^\.\//, '').replace(/\/$/, '');
    if (normalized === '' || normalized === '.') continue;
    if (!isKeikoDistributionPath(normalized) || seen.has(normalized.toLowerCase())) throw new Error(`归档路径无效或重复：${member}`);
    seen.add(normalized.toLowerCase());
  }
  const { stdout: types } = await run('tar', ['-tvf', archive], { capture: true });
  if (types.split(/\r?\n/).filter(Boolean).some((line) => !['-', 'd'].includes(line[0]))) throw new Error('归档包含链接或特殊文件');
  fs.mkdirSync(destination, { recursive: true });
  await run('tar', ['-xf', archive, '-C', destination]);
}

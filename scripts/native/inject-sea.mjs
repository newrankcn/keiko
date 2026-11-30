import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inject } = require('postject');
const noteNames = new Map([[0, '.note'], [0x100, '.note.100']]);
const missingNoteName = /^warning: Can't find string offset for section name '(\.note(?:\.100)?)'$/;

/**
 * 向临时运行时副本 executable 注入宿主生成的 blob；每个独立目标进程内仅串行调用。
 * Linux 补齐 postject alpha.6 遗漏的节名，修复失败抛错并保留原始诊断，成功才收起对应警告。
 */
export async function injectSea(executable, blob, platform) {
  const options = {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  };
  if (platform !== 'linux') {
    await inject(executable, 'NODE_SEA_BLOB', blob, options);
    return;
  }

  // LIEF 的 WASM 将诊断绑定到 console.warn；独立目标进程内只暂存能修复的两种节名警告。
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => {
    const match = args.length === 1 && typeof args[0] === 'string' && args[0].match(missingNoteName);
    if (match) warnings.push({ args, name: match[1] });
    else originalWarn.apply(console, args);
  };
  try {
    await inject(executable, 'NODE_SEA_BLOB', blob, options);
    if (warnings.length) {
      repairNoteNames(executable, warnings);
      console.log(`Repaired Linux ELF note section names (${warnings.length} sections)`);
    }
  } catch (error) {
    for (const { args } of warnings) originalWarn.apply(console, args);
    throw error;
  } finally {
    console.warn = originalWarn;
  }
}

/** 仅补齐 64 位小端 ELF 的未命名 note；节名表追加到文件末尾，不移动加载段、代码或 SEA 数据。 */
function repairNoteNames(executable, warnings) {
  const bytes = fs.readFileSync(executable);
  const invalid = (reason) => { throw new Error(`Cannot repair ELF note section names: ${reason}`); };
  const checkRange = (offset, size) => {
    if (offset < 0 || size < 0 || offset > bytes.length || size > bytes.length - offset) {
      invalid('section data is outside the executable');
    }
  };
  const readOffset = (offset) => {
    const value = bytes.readBigUInt64LE(offset);
    if (value > BigInt(bytes.length)) invalid('section offset or size is outside the executable');
    return Number(value);
  };

  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 ||
    bytes[4] !== 2 || bytes[5] !== 1 || bytes[6] !== 1 ||
    ![62, 183].includes(bytes.readUInt16LE(18))) {
    invalid('expected an x64 or arm64 ELF64 little-endian executable');
  }
  const tableOffset = readOffset(40);
  const entrySize = bytes.readUInt16LE(58);
  const sectionCount = bytes.readUInt16LE(60);
  const stringsIndex = bytes.readUInt16LE(62);
  if (tableOffset < 64 || entrySize !== 64 || sectionCount === 0 ||
    sectionCount >= 0xff00 || stringsIndex === 0 || stringsIndex >= sectionCount) {
    invalid('unsupported section header table');
  }
  checkRange(tableOffset, entrySize * sectionCount);
  const stringsHeader = tableOffset + entrySize * stringsIndex;
  if (bytes.readUInt32LE(stringsHeader + 4) !== 3 || bytes.readBigUInt64LE(stringsHeader + 8) !== 0n) {
    invalid('expected a non-loaded section name string table');
  }
  const stringsOffset = readOffset(stringsHeader + 24);
  const stringsSize = readOffset(stringsHeader + 32);
  checkRange(stringsOffset, stringsSize);
  const strings = bytes.subarray(stringsOffset, stringsOffset + stringsSize);
  if (strings.length === 0 || strings[0] !== 0 || strings.at(-1) !== 0) invalid('invalid section name string table');

  const remaining = new Map();
  for (const { name } of warnings) remaining.set(name, (remaining.get(name) ?? 0) + 1);
  const repairs = [];
  for (let index = 1; index < sectionCount; index++) {
    const header = tableOffset + entrySize * index;
    if (bytes.readUInt32LE(header) !== 0 || bytes.readUInt32LE(header + 4) !== 7) continue;
    const noteOffset = readOffset(header + 24);
    const noteSize = readOffset(header + 32);
    checkRange(noteOffset, noteSize);
    if (noteSize < 12) invalid('note section has no complete note header');
    const name = noteNames.get(bytes.readUInt32LE(noteOffset + 8));
    if (!name || !remaining.get(name)) invalid('unnamed note does not match the captured warnings');
    remaining.set(name, remaining.get(name) - 1);
    repairs.push({ header, name });
  }
  if ([...remaining.values()].some((count) => count !== 0)) invalid('warning and unnamed note counts differ');

  // 保留旧字符串及所有 sh_name 偏移；新增名称仅由已核对的未命名 note 引用。
  const additions = [];
  const offsets = new Map();
  let size = strings.length;
  for (const { name } of repairs) {
    if (offsets.has(name)) continue;
    const addition = Buffer.from(`${name}\0`);
    offsets.set(name, size);
    size += addition.length;
    additions.push(addition);
  }
  if (size > 0xffffffff) invalid('section name offsets exceed ELF limits');
  const repaired = Buffer.concat([bytes, strings, ...additions]);
  repaired.writeBigUInt64LE(BigInt(bytes.length), stringsHeader + 24);
  repaired.writeBigUInt64LE(BigInt(size), stringsHeader + 32);
  for (const { header, name } of repairs) repaired.writeUInt32LE(offsets.get(name), header);
  fs.writeFileSync(executable, repaired);
}

import fs from 'node:fs';
import path from 'node:path';
import { packages, releaseRoot, readJson, archiveName, releaseTag, archiveHashes, checkArchive } from './common.mjs';
import { assertReleaseNotes, releaseNotesDigest } from './notes.mjs';
import { sha256, jsonBytes } from './dependency-snapshot.mjs';

/** 新构建记录只接受六个业务包与固定生产输入；旧十二包格式不能冒充新分发。 */
export function assertBusinessRecord(record, registry = record?.registry) {
  const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (record?.schemaVersion !== 5 || record.tag !== releaseTag(record.version) || record.registry !== registry ||
    !digest(record.source?.sha256) || !digest(record.businessSha256) || !digest(record.runtimeSha256) || !digest(record.assemblySha256) ||
    !['workspace', 'tag'].includes(record.source?.type) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.source.commit ?? '') ||
    !Array.isArray(record.packages) || record.packages.length !== packages.length ||
    packages.some((pkg, index) => record.packages[index]?.name !== pkg.name ||
      record.packages[index]?.file !== `packages/${archiveName(pkg.name, record.version)}` || !digest(record.packages[index]?.sha256)) ||
    record.production?.snapshot?.file !== 'production/dependency-snapshot.json' ||
    record.production?.input?.file !== 'production/input.tar.gz' ||
    !digest(record.production.snapshot.sha256) || !digest(record.production.input.sha256)) {
    throw new Error('需要格式 5 的六包业务构建记录，请重新执行 pnpm build');
  }
  if (record.source.type === 'workspace') {
    if (typeof record.source.dirty !== 'boolean' || record.releaseNotes !== null || record.releaseNotesSha256 !== null) throw new Error('工作区来源或发布说明无效');
  } else {
    if (record.source.tag !== `v${record.version}` || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.source.object ?? '')) throw new Error('标签来源无效');
    assertReleaseNotes(record.releaseNotes, record.version, record.tag);
    if (releaseNotesDigest(record.releaseNotes) !== record.releaseNotesSha256) throw new Error('发布说明摘要不符');
  }
  if (businessDigest(record.packages) !== record.businessSha256) throw new Error('业务包集合身份不符');
}

/** 业务集合身份不含构建时间或本机路径，同一发行的服务与桌面包使用相同摘要。 */
export function businessDigest(archives) { return sha256(jsonBytes(archives.map(({ name, sha256 }) => ({ name, sha256 })))); }

/** 构建端装配前核对所有固定输入，不能混用当前工作区或另一版本的依赖快照。 */
export async function verifyBusinessInputs(record) {
  assertBusinessRecord(record);
  for (const pkg of packages) {
    const entry = record.packages.find((item) => item.name === pkg.name);
    const file = path.join(releaseRoot, entry.file);
    const actual = await archiveHashes(file);
    if (Object.keys(actual).some((key) => actual[key] !== entry[key])) throw new Error(`业务归档摘要不符：${pkg.name}`);
    await checkArchive(file, pkg, record.version, record.registry, record.releaseNotes);
  }
  for (const entry of Object.values(record.production)) {
    if (sha256(fs.readFileSync(path.join(releaseRoot, entry.file))) !== entry.sha256) throw new Error(`生产输入摘要不符：${entry.file}`);
  }
  const snapshot = readJson(path.join(releaseRoot, record.production.snapshot.file));
  if (snapshot.serviceVersion !== record.version || snapshot.sourceSha256 !== record.source.sha256 ||
    snapshot.registry !== record.registry || businessDigest(snapshot.businessPackages) !== record.businessSha256) throw new Error('生产快照与业务构建身份不一致');
  return snapshot;
}

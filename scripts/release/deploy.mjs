import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertBusinessRecord } from './record.mjs';
import { assertReleaseNotes, releaseNotesDigest } from './notes.mjs';
// 直接读取契约源码，使已有构建可使用修复后的校验续发，无需重新生成归档或 dist。
import { parseRegistryKeikoRelease } from '../../packages/protocol/src/gateway/release.ts';
import {
  releaseRoot, releaseRecord, npmPackages, readJson, readReleaseVersion, projectRegistry,
  runPnpm, checkToolchain, checkScopedRegistry, archiveHashes, checkArchive, withReleaseLock, main,
  mapConcurrent, timed, reportArchiveSizes,
} from './common.mjs';

let queryCount = 0;

/** 按代码版本核对并发布固定构建中的开发包；版本或摘要冲突时中止，失败可按相同归档续发。 */
async function deploy() {
  if (process.argv.length !== 2) throw new Error('用法：pnpm run deploy；仅发布 npm 开发包，代码版本须与最近一次完整构建一致');
  await checkToolchain();
  await withReleaseLock(async () => {
    if (!fs.existsSync(releaseRecord)) throw new Error('没有完整发布构建记录，请先执行 pnpm build');
    const record = readJson(releaseRecord);
    const registry = await projectRegistry();
    assertBusinessRecord(record, registry);
    const version = readReleaseVersion();
    if (record.version !== version) throw new Error(`构建版本 ${record.version} 与代码版本 ${version} 不一致，请先执行 pnpm build 重新构建`);
    const archives = npmPackages.map((pkg) => record.packages.find((archive) => archive.name === pkg.name));
    await timed('开发包归档核对', async () => {
      for (const pkg of npmPackages) {
        const archive = archives.find((entry) => entry.name === pkg.name);
        const file = path.join(releaseRoot, archive.file);
        const hashes = await archiveHashes(file);
        if (Object.keys(hashes).some((key) => archive[key] !== hashes[key])) throw new Error(`归档摘要不符：${file}`);
        await checkArchive(file, pkg, record.version, registry, record.releaseNotes);
      }
    });
    const attemptId = crypto.randomUUID();
    const log = (event, detail = {}) => fs.appendFileSync(path.join(releaseRoot, 'deployments.jsonl'), JSON.stringify({
      at: new Date().toISOString(), attemptId, version: record.version, tag: record.tag, registry,
      source: record.source, event, ...detail,
    }) + '\n', { mode: 0o600 });
    let phase = 'authentication';
    log('started');
    try {
      await checkScopedRegistry(registry);
      await runPnpm(['whoami', '--registry', registry]);
      console.log(`发布 ${archives.length} 个开发包，版本 ${record.version}，渠道 ${record.tag}，registry ${registry}（跳过 Git 检查）`);
      reportArchiveSizes(archives, path.join(releaseRoot, 'packages'));
      const existing = new Map();
      // 上传前核对全部已有版本，避免发现后段内容冲突时前段已被发布。
      phase = 'preflight';
      await timed('上传前版本核对', () => mapConcurrent(archives, 4, async (archive) => {
        const info = await query(archive, record, true);
        if (info) checkRemote(info, archive, record);
        existing.set(archive.name, info);
      }));
      const pending = archives.filter((archive) => !existing.get(archive.name));
      const uploadBytes = pending.reduce((total, archive) => total + fs.statSync(path.join(releaseRoot, archive.file)).size, 0);
      console.log(`本次待上传：${pending.length} 个包，归档合计 ${(uploadBytes / 1024 ** 2).toFixed(2)} MiB`);
      // 开发依赖按原有依赖顺序发布，Gateway 开发包最后发布；不进入原生安装包阶段。
      for (const stage of [
        { label: '运行时开发包', archives: archives.slice(0, -1), concurrency: 1 },
        { label: 'Gateway 开发包', archives: archives.slice(-1), concurrency: 1 },
      ]) {
        phase = stage.label;
        await timed(`${stage.label}上传`, () => mapConcurrent(stage.archives, stage.concurrency, async (archive) => {
          const info = existing.get(archive.name);
          if (info) console.log(`跳过已发布的相同归档：${archive.name}@${record.version}`);
          else {
            await timed(`上传 ${archive.name}`, () => runPnpm([
              'publish', path.join(releaseRoot, archive.file), '--tag', record.tag, '--registry', registry, '--no-git-checks',
            ]));
          }
          log(info ? 'existing' : 'uploaded', { package: archive.name });
        }));
        // 上传后仅在阶段边界核对一次；完成之前不进入下一阶段。
        await timed(`${stage.label}校验`, () => verify(stage.archives, record, true));
        log('verified', { packages: stage.archives.map((archive) => archive.name) });
      }
      phase = 'final-verification';
      await timed('最终全量校验', () => verify(archives, record));
      log('completed');
      console.log(`包信息查询：${queryCount} 次`);
      console.log(`开发包发布完成：${archives.length} 个包，版本 ${record.version}，渠道 ${record.tag}`);
    } catch (error) {
      // 记录阶段与结果，不把 npm 原始诊断、认证正文或签名 URL 写入发布台账。
      log('failed', { phase });
      throw error;
    }
  });
}

/** 兼容 pnpm 的 JSON 与文本错误；仅明确的包/版本不存在允许续发，其他失败向上抛出。 */
async function query(archive, record, allowMissing = false) {
  queryCount++;
  const spec = `${archive.name}@${record.version}`;
  const result = await runPnpm(['view', spec, '--json', '--registry', record.registry], { capture: true, allowFailure: true });
  if (result.status !== 0) {
    const output = `${result.stdout}\n${result.stderr}`;
    let code;
    for (const stream of [result.stdout, result.stderr]) {
      try { code ??= JSON.parse(stream)?.error?.code; }
      catch { /* 非 JSON 输出继续按 pnpm 文本错误码解析。 */ }
    }
    code ??= /^\s*\[(ERR_PNPM_[A-Z0-9_]+)\]/m.exec(output)?.[1];
    if (allowMissing && ['ERR_PNPM_FETCH_404', 'ERR_PNPM_PACKAGE_NOT_FOUND'].includes(code)) return null;
    throw new Error(`registry 查询失败：${spec}\n${output.trim()}`);
  }
  return JSON.parse(result.stdout);
}

/** 优先核对 registry 的可用 SRI，兼容仅暴露 SHA-1 的私有仓库；无可核对摘要时拒绝续发。 */
function checkRemote(info, archive, record) {
  const version = record.version;
  if (info?.name !== archive.name || info.version !== version || !info.dist) {
    throw new Error(`registry 返回的包名称、版本或摘要缺失：${archive.name}@${version}`);
  }
  if (archive.name === 'keiko' && record.releaseNotes !== null) {
    const notes = parseRegistryKeikoRelease(info.keikoRelease);
    if (!notes) throw new Error('registry 中的主包发布说明缺失或格式无效');
    assertReleaseNotes(notes, version, record.tag);
    if (releaseNotesDigest(notes) !== record.releaseNotesSha256) {
      throw new Error('registry 中的主包发布说明与构建快照不一致');
    }
  }
  const supported = {
    sha512: archive.integrity,
    sha256: `sha256-${Buffer.from(archive.sha256, 'hex').toString('base64')}`,
    sha1: `sha1-${Buffer.from(archive.sha1, 'hex').toString('base64')}`,
  };
  const tokens = typeof info.dist.integrity === 'string' ? info.dist.integrity.split(/\s+/).map((token) => token.split('?')[0]) : [];
  const algorithm = Object.keys(supported).find((name) => tokens.some((token) => token.startsWith(`${name}-`)));
  const hasShasum = typeof info.dist.shasum === 'string' && /^[a-f0-9]{40}$/i.test(info.dist.shasum);
  if ((!algorithm && !hasShasum) || (algorithm && !tokens.includes(supported[algorithm])) ||
    (hasShasum && info.dist.shasum.toLowerCase() !== archive.sha1)) {
    throw new Error(`已发布版本的摘要缺失或内容冲突：${archive.name}@${version}；不可覆盖，请核对或改用新版本构建`);
  }
}

/** 并发核对阶段内容；仅阶段检查可修复渠道并重查，最终检查发现变化直接中止。 */
async function verify(archives, record, repairTag = false) {
  await mapConcurrent(archives, 4, async (archive) => {
    let info = await query(archive, record);
    checkRemote(info, archive, record);
    if (repairTag && info['dist-tags']?.[record.tag] !== record.version) {
      await runPnpm(['dist-tag', 'add', `${archive.name}@${record.version}`, record.tag, '--registry', record.registry]);
      info = await query(archive, record);
      checkRemote(info, archive, record);
    }
    if (info['dist-tags']?.[record.tag] !== record.version) throw new Error(`渠道未指向目标版本：${archive.name}@${record.tag}`);
  });
}

await main('deploy', () => timed('发布总计', deploy));

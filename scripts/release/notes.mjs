import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Node >= 24.18 原生擦除类型，发布预检直接读取契约源码，不依赖旧 dist 或先行构建。
import { isKeikoRelease } from '../../packages/protocol/src/gateway/release.ts';
import { compareKeikoVersions } from '../../packages/protocol/src/gateway/semver.ts';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const sections = new Map([
  ['新增功能', 'added'], ['新增', 'added'], ['Added', 'added'],
  ['改进', 'changed'], ['Changed', 'changed'],
  ['问题修复', 'fixed'], ['修复', 'fixed'], ['Fixed', 'fixed'],
  ['重要变更', 'breaking'], ['升级注意事项', 'breaking'], ['Breaking Changes', 'breaking'],
  ['已知问题', 'known_issue'], ['Known Issues', 'known_issue'],
]);

/** 只读精确附注标签，固定对象及提交；标签只锚定最终快照，不限制发布包含的 commit 数量。 */
export function readTaggedRelease(version, tag) {
  const name = `v${version}`;
  const object = git(['rev-parse', '--verify', `refs/tags/${name}`]).trim();
  if (git(['cat-file', '-t', object]).trim() !== 'tag') throw new Error(`${name} 必须是带发布说明的附注标签，请使用 git tag -a`);
  if (Number(git(['cat-file', '-s', object]).trim()) > 256 * 1024) throw new Error('附注标签超过 256 KiB');
  const raw = git(['cat-file', 'tag', object]);
  const boundary = raw.indexOf('\n\n');
  const headers = raw.slice(0, boundary);
  const commit = /^object ([a-f0-9]{40,64})$/m.exec(headers)?.[1];
  if (boundary < 0 || !/^type commit$/m.test(headers) || !commit || !headers.split('\n').includes(`tag ${name}`)) {
    throw new Error('发布标签必须直接指向提交，且标签对象名称必须与版本一致');
  }
  // 签名不属于说明正文；保留原标签对象 ID 供发布快照追溯，不声称已经验证签名。
  const message = raw.slice(boundary + 2).split(/^-----BEGIN (?:PGP|SSH) SIGNATURE-----/m)[0].trim();
  const releaseNotes = parseTagNotes(message, version, tag);
  if (releaseNotes.baseVersion !== null) {
    const base = git(['rev-parse', '--verify', `refs/tags/v${releaseNotes.baseVersion}^{commit}`]).trim();
    git(['merge-base', '--is-ancestor', base, commit]);
  }
  return { releaseNotes, source: { tag: name, object, commit } };
}

/** 将附注中的摘要、可选基线和分类列表转换成快照；未知章节与游离正文明确拒绝，避免静默漏项。 */
function parseTagNotes(message, version, tag) {
  const summary = [];
  const changes = [];
  let baseVersion = null;
  let kind;
  for (const rawLine of message.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const baseline = /^(?:比较基线|Base-Version)\s*[:：]\s*v?(\S+)$/.exec(line);
    if (baseline) {
      if (baseVersion !== null || kind) throw new Error('比较基线只能在摘要中填写一次');
      baseVersion = baseline[1];
      continue;
    }
    const heading = /^#{2,3}\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      kind = sections.get(heading[1]);
      if (!kind) throw new Error(`不支持的发布说明分类：${heading[1]}`);
      continue;
    }
    if (!kind) { summary.push(line); continue; }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    // 变更标识须符合 isKeikoReleaseChange 的 `[a-z0-9-]` 约束，known_issue 的下划线需转成连字符。
    if (bullet) changes.push({ id: `${kind.replaceAll('_', '-')}-${changes.length + 1}`, kind, text: bullet[1] });
    else if (/^\s{2,}\S/.test(rawLine) && changes.at(-1)?.kind === kind) changes.at(-1).text += '\n' + line;
    else throw new Error('分类正文必须使用 - 或 * 列表；续行至少缩进两个空格');
  }
  const release = { schemaVersion: 1, version, channel: tag === 'latest' ? 'stable' : tag,
    baseVersion, summary: summary.join('\n'), changes };
  assertReleaseNotes(release, version, tag);
  return release;
}

/** Git 查询使用 argv 和本地对象，不联网、不创建标签、不改动索引或工作区。 */
function git(args) {
  try { return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { throw new Error(`无法读取发布标签或基线：git ${args.join(' ')}；请确认标签已获取、提交存在且基线属于该提交历史`); }
}

/** 构建、归档与部署共用身份校验；基线允许引用旧日志版本，但必须低于目标版本。 */
export function assertReleaseNotes(release, version, tag) {
  if (!isKeikoRelease(release) || release.version !== version || release.channel !== (tag === 'latest' ? 'stable' : tag)) {
    throw new Error('发布说明格式、版本或通道不匹配');
  }
  compareKeikoVersions(version, version);
  if (release.baseVersion !== null && compareKeikoVersions(release.baseVersion, version) >= 0) {
    throw new Error('发布说明的比较基线必须低于目标版本');
  }
}

/** 固定字段顺序计算说明摘要，避免 registry 调整对象键顺序后被误判为内容变化。 */
export function releaseNotesDigest(release) {
  return crypto.createHash('sha256').update(JSON.stringify([
    release.schemaVersion, release.version, release.channel, release.baseVersion, release.summary,
    release.changes.map(({ id, kind, text }) => [id, kind, text]),
  ])).digest('hex');
}

// 按代码版本预览对应标签，只输出 JSON，不修改清单、构建记录或产物。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { readReleaseVersion, releaseTag } = await import('./common.mjs');
    if (process.argv.length !== 2) throw new Error('用法：pnpm release:notes；版本读取根 package.json');
    const version = readReleaseVersion();
    console.log(JSON.stringify(readTaggedRelease(version, releaseTag(version)), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

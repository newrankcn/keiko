import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readTaggedRelease, releaseNotesDigest } from './notes.mjs';
import { createDependencySnapshot, writeProductionInput, sha256, jsonBytes } from './dependency-snapshot.mjs';
import { createTarArchive } from './archive.mjs';
import { businessDigest, assertBusinessRecord } from './record.mjs';
import { assembleServiceArtifacts, parseServiceTargets, checkServiceToolchain, serviceRuntimeIdentity, serviceAssemblyIdentity } from './service.mjs';
import {
  repo, releaseRoot, releaseRecord, packages, pnpmVersion, readJson, readReleaseVersion, archiveName,
  releaseTag, projectRegistry, run, runPnpm, checkToolchain, checkScopedRegistry,
  archiveHashes, checkArchive, checkInterrupted, withReleaseLock, main,
  mapConcurrent, timed, reportArchiveSizes, stopChildren,
} from './common.mjs';

/** 默认按代码版本打包当前工作区，只有 --from-tag 才启用严格标签构建；不修改版本或锁文件。 */
async function build() {
  const args = process.argv.slice(2);
  const usage = '用法：pnpm build [--from-tag] [--target <平台-架构> | --all]；发布版本读取根 package.json；只编译源码使用 pnpm build:source';
  let fromTag = false;
  const targetArgs = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--from-tag' && !fromTag) fromTag = true;
    else if (args[index] === '--target' && args[index + 1]) targetArgs.push(args[index], args[++index]);
    else if (args[index] === '--all') targetArgs.push(args[index]);
    else throw new Error(usage);
  }
  const targets = targetArgs.length ? parseServiceTargets(targetArgs) : [];
  const version = readReleaseVersion();
  const tag = releaseTag(version);
  const { releaseNotes, source } = fromTag
    ? readTaggedRelease(version, tag)
    : { releaseNotes: null, source: await readWorkspaceSource() };
  if (fromTag) {
    source.type = 'tag';
    await assertTaggedSource(source);
  }
  await checkToolchain();
  if (!['linux', 'darwin', 'win32'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('通用业务发行构建需要 Linux glibc、macOS 或 Windows x64/arm64 宿主');
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) throw new Error('Linux 构建宿主需要 glibc');
  await run('tar', ['--version'], { capture: true });
  if (targets.length) await checkServiceToolchain(targets);
  const registry = await projectRegistry();
  await checkScopedRegistry(registry);
  await withReleaseLock(async () => {
    // 固定输入全部成功前保留旧归档及记录；排他锁禁止同时装配或发布。
    const work = fs.mkdtempSync(path.join(releaseRoot, '.build-'));
    const staging = path.join(work, 'packages');
    const snapshot = path.join(work, 'source');
    const production = path.join(work, 'production');
    try {
      fs.mkdirSync(staging);
      fs.mkdirSync(snapshot);
      console.log(`构建发布版本 ${version}，渠道 ${tag}，registry ${registry}`);
      console.log(fromTag ? `源码来源：${source.tag}` : '源码来源：当前工作区（包含未提交修改，不读取标签发布说明）');
      await timed('源码快照', async () => {
        if (fromTag) {
          const archive = path.join(work, 'source.tar');
          await run('git', ['archive', '--format=tar', `--output=${archive}`, source.commit]);
          await run('tar', ['-xf', archive, '-C', snapshot]);
          fs.rmSync(archive);
        } else await copyWorkspace(snapshot);
        if (await projectRegistry(snapshot) !== registry) throw new Error('源码快照中的有效 registry 与本次构建不一致');
        if (readReleaseVersion(snapshot) !== version) throw new Error('复制期间业务包版本发生变化，请稳定版本后重新构建');
      });
      // 说明仅注入临时副本；工作区构建移除旧说明，避免将其他版本的文案带入归档。
      const manifestFile = path.join(snapshot, 'apps/gateway/package.json');
      const manifest = readJson(manifestFile);
      if (releaseNotes) manifest.keikoRelease = releaseNotes;
      else delete manifest.keikoRelease;
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
      source.sha256 = sourceTreeDigest(snapshot);
      await timed('依赖安装', () => runPnpm(['install', '--frozen-lockfile', '--optimistic-repeat-install=false'], { cwd: snapshot }));
      await timed('通用源码编译', () => runPnpm(['--filter', 'keiko...', '--filter', '@keiko/web...', '-r', 'run', 'build'], { cwd: snapshot }));
      const archives = await timed('npm 归档生成', () => mapConcurrent(packages, 2, (pkg) => timed(`npm 归档 ${pkg.name}`, async () => {
        if (readJson(path.join(snapshot, pkg.directory, 'package.json')).version !== version) {
          throw new Error(`发布包版本未对齐：${pkg.name}`);
        }
        await runPnpm(['--filter', pkg.name, 'pack', '--pack-destination', staging], { cwd: snapshot });
        const filename = archiveName(pkg.name, version);
        const file = path.join(staging, filename);
        await checkArchive(file, pkg, version, registry, releaseNotes);
        return { name: pkg.name, file: `packages/${filename}`, ...await archiveHashes(file) };
      })));
      reportArchiveSizes(archives, staging);
      const graph = createDependencySnapshot(snapshot, version, source.sha256, registry, archives);
      fs.mkdirSync(production);
      fs.writeFileSync(path.join(production, 'dependency-snapshot.json'), jsonBytes(graph.snapshot));
      const input = path.join(work, 'input');
      await writeProductionInput(input, staging, graph, registry);
      await timed('固定生产输入归档', () => createTarArchive(input, path.join(production, 'input.tar.gz')));
      checkInterrupted();
      if (fromTag) {
        const { stdout: currentTag } = await run('git', ['rev-parse', '--verify', `refs/tags/${source.tag}`], { capture: true });
        if (currentTag.trim() !== source.object) throw new Error('构建期间发布标签已变化，请核对后重新构建');
      }
      const record = {
        schemaVersion: 5, version, tag, registry, createdAt: new Date().toISOString(),
        source, releaseNotes, releaseNotesSha256: releaseNotes ? releaseNotesDigest(releaseNotes) : null,
        nodeVersion: process.versions.node, pnpmVersion, packages: archives, businessSha256: businessDigest(archives),
        runtimeSha256: serviceRuntimeIdentity(),
        assemblySha256: serviceAssemblyIdentity(snapshot),
        production: {
          snapshot: { file: 'production/dependency-snapshot.json', sha256: sha256(jsonBytes(graph.snapshot)) },
          input: { file: 'production/input.tar.gz', sha256: sha256(fs.readFileSync(path.join(production, 'input.tar.gz'))) },
        }, services: [],
      };
      assertBusinessRecord(record);
      if (fs.existsSync(releaseRecord)) {
        const previous = readJson(releaseRecord);
        if (previous.schemaVersion === 5 && previous.version === version) {
          assertBusinessRecord(previous);
          // 仅复用相同输入的服务目标；同版本重建改变输入时由后续装配重新生成。
          if (versionIdentity(previous).equals(versionIdentity(record))) record.services = previous.services ?? [];
        }
      }
      commitRelease(staging, production, record);
      console.log(`通用业务构建完成：${archives.length} 个 npm 归档及固定依赖快照，版本 ${version}；未构建桌面应用。`);
      if (targets.length) await assembleServiceArtifacts(record, targets);
      else console.log('按需执行 pnpm release:service --target linux-x64 装配服务包；pnpm run deploy 独立发布六个 npm 业务包。');
    } finally {
      await stopChildren();
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
}

/** 工作区来源仅记录参考提交与是否存在本地修改，不要求提交代码或创建标签。 */
async function readWorkspaceSource() {
  const { stdout: head } = await run('git', ['rev-parse', '--verify', 'HEAD'], { capture: true });
  const { stdout: status } = await run('git', ['status', '--porcelain', '--untracked-files=normal'], { capture: true });
  return { type: 'workspace', commit: head.trim(), dirty: Boolean(status.trim()) };
}

/** 按 Git 文件清单复制当前内容，包含未忽略的新文件与修改，跳过已删除文件且不复用工作区产物。 */
async function copyWorkspace(snapshot) {
  const { stdout } = await run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { capture: true });
  for (const name of new Set(stdout.split('\0').filter(Boolean))) {
    checkInterrupted();
    const source = path.join(repo, name);
    try { fs.lstatSync(source); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const destination = path.join(snapshot, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { verbatimSymlinks: true });
  }
}

/** 标签模式保留干净工作区和 HEAD 对齐约束，不创建提交、重写版本或推送标签。 */
async function assertTaggedSource(source) {
  const { stdout: head } = await run('git', ['rev-parse', '--verify', 'HEAD'], { capture: true });
  if (head.trim() !== source.commit) throw new Error(`请先切换到 ${source.tag} 对应提交再构建，避免脚本与源码来自不同版本`);
  const { stdout: status } = await run('git', ['status', '--porcelain', '--untracked-files=normal'], { capture: true });
  if (status.trim()) throw new Error('发布构建要求工作区干净；请先确认并提交代码、版本与锁文件，再创建附注标签');
}

/** 全部归档成功后替换输出并原子提交记录；目录替换失败恢复旧归档，始终不发布 npm。 */
function commitRelease(staging, production, record) {
  const replacements = [[staging, path.join(releaseRoot, 'packages')], [production, path.join(releaseRoot, 'production')]];
  const backups = [];
  const temporary = path.join(releaseRoot, `.record-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    try {
      for (const [source, destination] of replacements) {
        const backup = fs.existsSync(destination) ? `${destination}.previous-${crypto.randomUUID()}` : null;
        if (backup) fs.renameSync(destination, backup);
        const entry = { destination, backup, installed: false };
        backups.push(entry);
        fs.renameSync(source, destination);
        entry.installed = true;
      }
      fs.renameSync(temporary, releaseRecord);
    } catch (error) {
      for (const { destination, backup, installed } of backups.reverse()) {
        if (installed) fs.rmSync(destination, { recursive: true, force: true });
        if (backup) fs.renameSync(backup, destination);
      }
      throw error;
    }
    for (const { backup } of backups) if (backup) fs.rmSync(backup, { recursive: true, force: true });
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** 对实际源码快照排序取摘要，工作区来源不再仅依赖参考 commit 与 dirty 标记。 */
function sourceTreeDigest(root) {
  const digest = crypto.createHash('sha256');
  function visit(relative) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const member = relative ? `${relative}/${name}` : name;
      const file = path.join(root, member);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(member);
      else digest.update(jsonBytes([member, stat.isSymbolicLink() ? 'link' : stat.mode & 0o111 ? 'executable' : 'file',
        stat.isSymbolicLink() ? fs.readlinkSync(file) : sha256(fs.readFileSync(file))]));
    }
  }
  visit('');
  return digest.digest('hex');
}

/** 比较构建输入以决定是否沿用已完成目标，不限制同版本重新构建。 */
function versionIdentity(record) {
  return jsonBytes({ version: record.version, sourceSha256: record.source.sha256, businessSha256: record.businessSha256,
    dependencySnapshotSha256: record.production.snapshot.sha256, runtimeSha256: record.runtimeSha256,
    assemblySha256: record.assemblySha256 });
}

await main('build', () => timed('构建总计', build));

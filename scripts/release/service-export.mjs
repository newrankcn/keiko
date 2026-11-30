import fs from 'node:fs';
import path from 'node:path';
import { KEIKO_DISTRIBUTION_TARGETS, keikoDistributionDirectory, isKeikoDistributionManifest } from '../../packages/protocol/src/gateway/distribution.ts';
import { repo, releaseRoot, checkInterrupted } from './common.mjs';
import { assertBusinessRecord } from './record.mjs';
import { sha256 } from './dependency-snapshot.mjs';
import { commitDistributionOutputs } from './archive.mjs';
import { exportDistributionInstallers } from './installers.mjs';
import { stageDistributionExport } from './distribution-export.mjs';

/** 本地交付根直接映射 OSS 下载根，目录内只保留可分发的最终文件。 */
export const ossRoot = path.join(repo, 'release');

/** 从固定记录整理 <目标>/<版本> 和共用渠道；保留同版本桌面产物，不构建或联网。 */
export async function exportServiceArtifacts(record) {
  assertBusinessRecord(record);
  if (!Array.isArray(record.services) || !record.services.length) throw new Error('该业务构建尚未装配服务包，请先执行 pnpm release:service --target <平台-架构>');
  const targets = new Set();
  for (const service of record.services) {
    if (!KEIKO_DISTRIBUTION_TARGETS.includes(service.target) || targets.has(service.target) ||
      service.directory !== `bundles/${record.version}/${service.target}`) throw new Error('构建记录的完整服务包范围或路径无效');
    targets.add(service.target);
    verifyService(record, service);
  }
  fs.mkdirSync(releaseRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(releaseRoot, '.export-'));
  try {
    const outputs = [];
    for (const service of record.services) {
      checkInterrupted();
      const channel = record.tag === 'latest' ? 'stable' : record.tag;
      const directory = path.join(releaseRoot, service.directory);
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
      outputs.push(...stageDistributionExport(manifest, directory, channel, staging));
    }
    checkInterrupted();
    commitDistributionOutputs(outputs);
    exportDistributionInstallers();
    console.log(`服务交付目录及新格式通用安装脚本已整理：${ossRoot}/<目标>/${record.version}；尚未上传。旧 registry 安装脚本不参与导出。`);
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

/** 版本清单、摘要清单与完整包互相绑定，不导出组件、依赖散包或冻结输入。 */
function verifyService(record, service) {
  const directory = path.join(releaseRoot, service.directory);
  const bytes = fs.readFileSync(path.join(directory, 'manifest.json'));
  const manifest = JSON.parse(bytes.toString());
  const filename = `keiko-${record.version}-${service.target}.${service.target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
  const relative = `${keikoDistributionDirectory(record.version, service.target)}/${filename}`;
  const artifact = manifest.artifacts?.[0];
  if (sha256(bytes) !== service.manifestSha256 || !isKeikoDistributionManifest(manifest) || manifest.kind !== 'service' ||
    manifest.serviceVersion !== record.version || manifest.target !== service.target ||
    manifest.sourceSha256 !== record.source.sha256 || manifest.businessSha256 !== record.businessSha256 ||
    manifest.dependencySnapshotSha256 !== record.production.snapshot.sha256 || manifest.artifacts?.length !== 1 ||
    artifact?.path !== relative || artifact.path !== service.artifact?.path || artifact.sha256 !== service.artifact.sha256 ||
    artifact.size !== service.artifact.size || !Array.isArray(artifact.purpose) || artifact.purpose.join(',') !== 'install,update' ||
    manifest.signing?.status !== 'unsigned' || typeof manifest.licenses !== 'string' || !manifest.licenses.trim()) {
    throw new Error(`完整服务版本清单与记录不符：${service.target}`);
  }
  const archive = fs.readFileSync(path.join(directory, filename));
  if (sha256(archive) !== artifact.sha256 || archive.length !== artifact.size) throw new Error(`完整服务包摘要或大小不符：${service.target}`);
  const sums = `${artifact.sha256}  ${filename}\n${service.manifestSha256}  manifest.json\n`;
  if (fs.readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8') !== sums ||
    fs.readdirSync(directory).sort().join('\n') !== [filename, 'manifest.json', 'SHA256SUMS'].sort().join('\n')) throw new Error(`服务交付目录包含无效清单或额外文件：${service.target}`);
}

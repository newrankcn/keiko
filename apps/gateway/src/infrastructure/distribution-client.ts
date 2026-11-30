import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import {
  DEFAULT_KEIKO_DISTRIBUTION_SOURCE, keikoDistributionDirectory, isKeikoDistributionChannel,
  isKeikoDistributionManifest, isKeikoDistributionVersionManifest, isKeikoDistributionVersion, isKeikoRelease,
} from '@keiko/protocol/gateway'
import type { KeikoDistributionTarget, KeikoSelectedDistribution, KeikoServiceBundleManifest, KeikoDistributionArtifact } from '@keiko/protocol/gateway'
import { directRegistry, distributionResponse, normalizeDirectChannel } from './registry-download.js'
import { verifyServiceBundleDirectory } from './service-bundle.js'
import { updateError } from './update-error.js'
import { assertResourceCommandsSettled, executeResourceCommand } from './resource-command.js'
import { distributionZipInventory, extractDistributionTarGz, verifyExtractedZip } from './distribution-archive.js'

/** 默认完整包发行源（GitHub Releases）；兼容任意同构静态 HTTPS 镜像根。 */
export const DEFAULT_DISTRIBUTION_SOURCE = DEFAULT_KEIKO_DISTRIBUTION_SOURCE
const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex')

/**
 * 新 OSS 清单的只读发现。渠道只解析一次，后续返回固定清单路径、摘要和完整包身份。
 * 服务和桌面共用目标目录的渠道与版本清单，只选取所请求的产品条目。
 * 显式完整版本直接读取对应清单，不依赖 npm registry 或旧 registry/ 元数据。
 */
export async function selectDistribution(source: string, kind: 'service' | 'desktop', target: KeikoDistributionTarget,
  options: { channel?: string; version?: string; signal?: AbortSignal } = {}): Promise<KeikoSelectedDistribution> {
  source = directRegistry(source)
  const channel = normalizeDirectChannel(options.channel ?? 'stable')
  let manifestPath: string
  let expectedDigest: string | undefined
  let selectedVersion: string
  let selectedServiceVersion: string | undefined
  if (options.version !== undefined) {
    if (!isKeikoDistributionVersion(options.version)) throw updateError('KEIKO_UPDATE_INVALID_VERSION', '需要完整发行版本。')
    selectedVersion = options.version
    manifestPath = `${keikoDistributionDirectory(selectedVersion, target)}/manifest.json`
  } else {
    const channelPath = `${target}/channels/${channel}.json`
    const bytes = await readObject(source, channelPath, options.signal)
    const pointer: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isKeikoDistributionChannel(pointer) || pointer.target !== target || pointer.channel !== channel || !pointer[kind]) {
      throw updateError('KEIKO_UPDATE_INVALID_RESULT', '发行渠道格式、产品或目标不匹配。')
    }
    const entry = pointer[kind]!
    selectedVersion = kind === 'desktop' ? entry.appVersion! : entry.serviceVersion
    selectedServiceVersion = entry.serviceVersion
    manifestPath = entry.manifest.path
    expectedDigest = entry.manifest.sha256
  }
  const bytes = await readObject(source, manifestPath, options.signal)
  const manifestDigest = sha256(bytes)
  if (expectedDigest && manifestDigest !== expectedDigest) throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '发行清单与已查看的渠道摘要不一致。')
  const index: unknown = JSON.parse(bytes.toString('utf8'))
  if (!isKeikoDistributionVersionManifest(index) || index.target !== target || index.version !== selectedVersion) {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', '平台版本清单格式、版本或目标不匹配。')
  }
  const manifest = index[kind]
  if (!manifest || manifest.kind !== kind || manifest.target !== target ||
    (kind === 'desktop' ? manifest.appVersion : manifest.serviceVersion) !== selectedVersion ||
    selectedServiceVersion !== undefined && manifest.serviceVersion !== selectedServiceVersion ||
    manifest.releaseNotes !== undefined && !isKeikoRelease(manifest.releaseNotes)) {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', '发行清单格式、版本、目标或控制协议不兼容。')
  }
  return { source, channel, manifest, manifestPath, manifestSha256: manifestDigest }
}

/** 固定候选必须与自身命名空间一致；协调器恢复和页面确认都调用同一校验，不执行任意下载 URL。 */
export function assertSelectedDistribution(candidate: KeikoSelectedDistribution): void {
  if (!candidate || !isKeikoDistributionManifest(candidate.manifest) || directRegistry(candidate.source) !== candidate.source ||
    normalizeDirectChannel(candidate.channel) !== candidate.channel || !/^[a-f0-9]{64}$/.test(candidate.manifestSha256) ||
    candidate.manifestPath !== `${keikoDistributionDirectory(candidate.manifest.kind === 'desktop'
      ? candidate.manifest.appVersion! : candidate.manifest.serviceVersion, candidate.manifest.target)}/manifest.json`) {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', '已固定的发行候选身份无效。')
  }
}

/** 下载完整包前重新取得同一不可变清单，改变身份时中止；不重新解析渠道或改装另一版本。 */
export async function confirmSelectedDistribution(candidate: KeikoSelectedDistribution, signal?: AbortSignal): Promise<void> {
  assertSelectedDistribution(candidate)
  const bytes = await readObject(candidate.source, candidate.manifestPath, signal)
  const index: unknown = JSON.parse(bytes.toString('utf8'))
  if (sha256(bytes) !== candidate.manifestSha256 || !isKeikoDistributionVersionManifest(index) ||
    JSON.stringify(index[candidate.manifest.kind]) !== JSON.stringify(candidate.manifest)) {
    throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '已查看的发行清单发生变化，请重新检查更新。')
  }
}

/** 下载已固定候选的一份完整产物；仅使用清单对象路径，流式核对大小和摘要，不重新解析渠道。 */
export async function downloadDistributionArtifact(candidate: KeikoSelectedDistribution, purpose: 'install' | 'update', destination: string,
  signal?: AbortSignal): Promise<KeikoDistributionArtifact> {
  await confirmSelectedDistribution(candidate, signal)
  const artifact = candidate.manifest.artifacts.find((item) => item.purpose.includes(purpose))
  if (!artifact) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '发行没有对应用途的完整包。')
  const response = await distributionResponse(candidate.source, artifact.path, signal, { stream: true })
  if (!response.body) throw updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', '完整包响应为空。')
  const hash = crypto.createHash('sha256')
  let size = 0
  let lastPercent = -1
  let lastReportAt = Date.now()
  let descriptor: number
  try { descriptor = fs.openSync(destination, 'wx', 0o600) }
  catch (error) { await response.body.cancel().catch(() => undefined); throw error }
  const output = fs.createWriteStream(destination, { fd: descriptor, autoClose: true })
  const stallController = new AbortController()
  const stallTimer = setTimeout(() => {
    stallController.abort(updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', '完整包下载长时间无数据进展，已超时中止。'))
  }, 30_000).unref()
  const combinedSignal = signal ? AbortSignal.any([signal, stallController.signal]) : stallController.signal
  try {
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (chunk.length) stallTimer.refresh()
        size += chunk.length
        if (size > artifact.size) { callback(updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '完整包超过清单声明的大小。')); return }
        hash.update(chunk)
        const now = Date.now()
        const percent = Math.floor((size * 100) / artifact.size)
        if (percent >= lastPercent + 10 || now - lastReportAt >= 5000 || size === artifact.size) {
          lastPercent = percent
          lastReportAt = now
          console.error(`Keiko: 正在下载完整包 ${percent}% (${(size / 1048576).toFixed(1)}/${(artifact.size / 1048576).toFixed(1)} MiB)`)
        }
        callback(null, chunk)
      },
    }), output, { signal: combinedSignal })
    if (size !== artifact.size || hash.digest('hex') !== artifact.sha256) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '完整包大小或 SHA-256 与清单不符。')
    return artifact
  } catch (error) {
    fs.rmSync(destination, { force: true })
    signal?.throwIfAborted()
    stallController.signal.throwIfAborted()
    throw error
  } finally { clearTimeout(stallTimer) }
}

/**
 * 在指定程序根下下载并准备一个完整服务候选；成功返回目录和清理器，绝不打开业务库。
 * 下载流已完成单原始归档 SHA-256 核验，解压阶段不再重复计算外层哈希或重复扫描归档。
 */
export async function prepareServiceDistribution(candidate: KeikoSelectedDistribution, stagingParent: string,
  purpose: 'install' | 'update', signal?: AbortSignal): Promise<{ root: string; bundle: KeikoServiceBundleManifest; dispose(): void }> {
  assertSelectedDistribution(candidate)
  if (candidate.manifest.kind !== 'service' || candidate.manifest.target !== `${process.platform}-${process.arch}`) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '候选不是当前平台的完整服务包。')
  }
  fs.mkdirSync(stagingParent, { recursive: true, mode: 0o700 })
  const temporary = fs.mkdtempSync(path.join(stagingParent, '.service-candidate-'))
  const dispose = () => { assertResourceCommandsSettled(); fs.rmSync(temporary, { recursive: true, force: true }) }
  try {
    const archive = path.join(temporary, process.platform === 'win32' ? 'service.zip' : 'service.tar.gz')
    await downloadDistributionArtifact(candidate, purpose, archive, signal)
    const root = path.join(temporary, 'payload')
    const bundle = await extractDownloadedServiceDistribution(archive, root, candidate, signal)
    return { root, bundle, dispose }
  } catch (error) { dispose(); throw error }
}

/** 仅接收当前操作在私有目录下载并核对摘要的归档，外部路径无法跳过下载校验。 */
async function extractDownloadedServiceDistribution(archive: string, destination: string, candidate: KeikoSelectedDistribution,
  signal?: AbortSignal): Promise<KeikoServiceBundleManifest> {
  fs.mkdirSync(destination, { mode: 0o700 })
  const entries = process.platform === 'win32' ? distributionZipInventory(archive)
    : await extractDistributionTarGz(archive, destination, signal)
  if (!entries.has('keiko-service.json')) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '完整包没有包内描述。')
  if (process.platform === 'win32') {
    await executeResourceCommand('tar.exe', ['-xpf', archive, '-C', destination, '--no-same-owner'], { signal, timeout: 120_000 })
    verifyExtractedZip(destination, entries)
  }
  signal?.throwIfAborted()
  const bundle = verifyServiceBundleDirectory(destination, candidate.manifest)
  if (entries.size !== bundle.files.length + 1 || bundle.files.some((file) => {
    const entry = entries.get(file.path)
    return !entry || entry.size !== file.size || entry.mode !== file.mode
  })) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '归档文件集合、大小或权限与包内描述不一致。')
  return bundle
}

/** JSON 响应限 16 MiB，传输层限时覆盖重定向和正文；不在诊断中输出认证或签名下载地址。 */
async function readObject(source: string, relative: string, signal?: AbortSignal): Promise<Buffer> {
  const response = await distributionResponse(source, relative, signal)
  if (!response.body) throw updateError('KEIKO_UPDATE_INVALID_RESULT', '发行元数据为空。')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return Buffer.concat(chunks)
      size += value.byteLength
      if (size > 16 * 1024 * 1024) throw updateError('KEIKO_UPDATE_INVALID_RESULT', '发行元数据超过大小限制。')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}
